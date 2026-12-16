import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { createTicket, changeStatus, resolveTicket, getTicket, updateTicket } from '../src/modules/tickets/service';
import * as pm from '../src/modules/pm/service';
import { toolByName } from '../src/modules/ai/tools';
import { buildApp } from '../src/core/app';
import { hashPassword } from '../src/lib/crypto';
import { ValidationError } from '../src/core/errors';
import { withSetting, relaxCreationRules, relaxStateRules } from './_settings';
import { listTickets, countTickets } from '../src/modules/tickets/list';
import { addComment, timeline } from '../src/modules/tickets/activity';
import { requestApproval } from '../src/modules/tickets/approvals';
import { slaSummary, calendarOf } from '../src/modules/sla/engine';
import { listQuery } from '../src/modules/ai/helpers';
import { addWorkingMinutes } from '../src/lib/calendar';

/**
 * DB-backed tests for the ticket + SLA engine. Requires the dev environment
 * (DATABASE_URL etc.) with migrations and the default seed applied.
 */
const suffix = Math.random().toString(36).slice(2, 8);
const ids = { customerId: '', siteId: '', serviceId: '', contractId: '', managerId: '', p1: '', p4: '', pendingCustomer: '', inProgress: '', networkRoot: '', firewall: '', firewallDown: '', firewallOther: '', m365Root: '', defaultPolicy: '', gold24x7: '' };
let admin: Principal;
let manager: Principal;
const createdTicketIds: string[] = [];

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}

const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `test-${suffix}` }, fn);
const asManager = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(manager, { requestId: `test-${suffix}` }, fn);

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    ids.p1 = await optionId(tx, 'ticket_priority', 'p1');
    ids.p4 = await optionId(tx, 'ticket_priority', 'p4');
    ids.pendingCustomer = await optionId(tx, 'ticket_status', 'pending_customer');
    ids.inProgress = await optionId(tx, 'ticket_status', 'in_progress');
    ids.networkRoot = await optionId(tx, 'ticket_service_area', 'network');
    ids.firewall = await optionId(tx, 'ticket_category', 'network__firewall_incident');
    ids.firewallDown = await optionId(tx, 'ticket_subcategory', 'inc_0072');
    const [fwOther] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.parentId, ids.firewall), sql`${schema.configOptions.metadata} @> '{"other": true}'::jsonb`)).limit(1);
    ids.firewallOther = fwOther!.id;
    ids.m365Root = await optionId(tx, 'ticket_service_area', 'microsoft_365');
    const [policy] = await tx.select({ id: schema.slaPolicies.id, key: schema.slaPolicies.key }).from(schema.slaPolicies).where(eq(schema.slaPolicies.isDefault, true)).limit(1);
    if (!policy) throw new Error('default SLA policy missing (seed not applied?)');
    expect(policy.key).toBe('standard_9x5');
    ids.defaultPolicy = policy.id;
    const [gold] = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.key, 'gold_24x7')).limit(1);
    if (!gold) throw new Error('gold_24x7 policy missing (seed not applied?)');
    ids.gold24x7 = gold.id;
    const [customer] = await tx.insert(schema.customers).values({ code: `TST${suffix.toUpperCase()}`, name: `Test Customer ${suffix}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customerId = customer.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.siteId = site.id;
    const [service] = await tx.insert(schema.services).values({ key: `svc_${suffix}`, name: `Service ${suffix}`, domain: 'noc' }).returning();
    ids.serviceId = service.id;
    const today = new Date();
    const d = (offsetDays: number) => new Date(today.getTime() + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const [contract] = await tx.insert(schema.contracts).values({ customerId: customer.id, number: `TST-${suffix}`, name: `Contract ${suffix}`, status: 'active', startDate: d(-10), endDate: d(355), slaPolicyId: policy?.id ?? null }).returning();
    ids.contractId = contract.id;
    // A staff approver for the record's Decide gate: a service manager (an unscoped role with tickets:read).
    const [mgr] = await tx.insert(schema.users).values({ email: `tst.manager.${suffix}@example.test`, name: 'Sana Manager', userType: 'msp', status: 'active' }).returning();
    const [mgrRole] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'service_manager')).limit(1);
    if (!mgrRole) throw new Error('service_manager role missing (seed not applied?)');
    await tx.insert(schema.userRoles).values({ userId: mgr!.id, roleId: mgrRole.id });
    ids.managerId = mgr!.id;
    await tx.insert(schema.contractServices).values({ contractId: contract.id, customerId: customer.id, serviceId: service.id });
    await tx.insert(schema.scopeItems).values({ contractId: contract.id, customerId: customer.id, serviceId: service.id, name: 'All network devices', classification: 'in_scope' });
    const p = await loadPrincipal(adminUser.id);
    if (!p) throw new Error('could not load admin principal');
    admin = p;
  });
  // The manager's row is committed only once the transaction above ends: load the principal after it.
  invalidatePrincipal(ids.managerId);
  manager = (await loadPrincipal(ids.managerId))!;
  if (!manager) throw new Error('could not load the manager principal');
});

afterAll(async () => {
  await withSystem(async (tx) => {
    if (createdTicketIds.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, createdTicketIds));
    if (ids.managerId) await tx.delete(schema.users).where(eq(schema.users.id, ids.managerId));
    if (ids.customerId) await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customerId));
    if (ids.serviceId) await tx.delete(schema.services).where(eq(schema.services.id, ids.serviceId));
  });
  await closeDb();
});

describe('tickets + SLA engine', () => {
  let ticketId = '';
  // This block builds bare tickets to test the SLA engine; the creation rules are relaxed for it alone and tested below, the per-state rules too (state-rules.test.ts tests them).
  let restoreCreationRules: () => Promise<void> = async () => undefined;
  let restoreStateRules: () => Promise<void> = async () => undefined;
  beforeAll(async () => {
    restoreCreationRules = await relaxCreationRules();
    restoreStateRules = await relaxStateRules();
  });
  afterAll(async () => {
    await restoreStateRules();
    await restoreCreationRules();
  });

  it('creates a P1 incident on the default policy (Standard 9x5): clocks in working minutes of the business calendar, P1 included', async () => {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `Core switch down (9x5) ${suffix}`, description: 'Outage', priorityId: ids.p1, categoryId: ids.firewall, subcategoryId: ids.firewallDown }));
    createdTicketIds.push(t.id);
    expect(t.number).toMatch(/^INC-\d{6}$/);
    expect(t.scopeStatus).toBe('in_scope');
    expect(t.contractId).toBe(ids.contractId);
    expect(t.scopeContractId).toBe(ids.contractId);

    const slas = await withSystem((tx) => slaSummary(tx, t.id));
    expect(slas.map((s) => s.metric).sort()).toEqual(['acknowledgement', 'resolution', 'response', 'restoration']);
    const rows = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, t.id)));
    const cal = calendarOf(rows.find((r) => r.metric === 'response')!);
    expect(cal.is24x7).toBe(false);
    expect(cal.hours.mon).toEqual([['09:00', '18:00']]);
    const response = slas.find((s) => s.metric === 'response')!;
    expect(response.state).toBe('running');
    expect(response.calendarTime).toBe(false);
    expect(response.policyId).toBe(ids.defaultPolicy);
    // Standard 9x5 P1: acknowledged in 30, responded in 60, restored in 240 and resolved in 480 working minutes of the business calendar.
    expect(response.targetMinutes).toBe(60);
    expect(response.dueAt.getTime()).toBe(addWorkingMinutes(t.createdAt, 60, cal).getTime());
    expect(slas.find((s) => s.metric === 'acknowledgement')!.targetMinutes).toBe(30);
    const restoration = slas.find((s) => s.metric === 'restoration')!;
    expect(restoration.targetMinutes).toBe(240);
    expect(restoration.calendarTime).toBe(false);
    expect(restoration.dueAt.getTime()).toBe(addWorkingMinutes(t.createdAt, 240, cal).getTime());
    expect(slas.find((s) => s.metric === 'resolution')!.targetMinutes).toBe(480);
    // ticket.due_at mirrors the earliest open resolution/restoration clock
    expect(t.dueAt?.getTime()).toBe(restoration.dueAt.getTime());
  });

  it('creates a P1 incident on Gold 24x7 (contract policy): exact calendar minutes, in-scope classification and the detail path', async () => {
    // The chained cases below (pause, comment, resolve) credit a wall-clock pause, so they run on a calendar-time policy.
    await withSystem((tx) => tx.update(schema.contracts).set({ slaPolicyId: ids.gold24x7 }).where(eq(schema.contracts.id, ids.contractId)));
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `Core switch down ${suffix}`, description: 'Outage', priorityId: ids.p1, categoryId: ids.firewall, subcategoryId: ids.firewallDown }));
    createdTicketIds.push(t.id);
    ticketId = t.id;
    expect(t.number).toMatch(/^INC-\d{6}$/);
    expect(t.scopeStatus).toBe('in_scope');
    expect(t.contractId).toBe(ids.contractId);

    const slas = await withSystem((tx) => slaSummary(tx, t.id));
    expect(slas.map((s) => s.metric).sort()).toEqual(['acknowledgement', 'resolution', 'response', 'restoration']);
    const response = slas.find((s) => s.metric === 'response')!;
    expect(response.state).toBe('running');
    expect(response.calendarTime).toBe(true);
    expect(response.policyId).toBe(ids.gold24x7);
    // Gold 24x7 P1: acknowledged in 10, responded in 15, restored in 120 and resolved in 240 minutes round the clock, warn at 60 % on resolution.
    expect(slas.find((s) => s.metric === 'acknowledgement')!.dueAt.getTime() - t.createdAt.getTime()).toBe(10 * 60_000);
    expect(response.dueAt.getTime() - t.createdAt.getTime()).toBe(15 * 60_000);
    const restoration = slas.find((s) => s.metric === 'restoration')!;
    expect(restoration.dueAt.getTime() - t.createdAt.getTime()).toBe(120 * 60_000);
    const resolution = slas.find((s) => s.metric === 'resolution')!;
    expect(resolution.dueAt.getTime() - t.createdAt.getTime()).toBe(240 * 60_000);
    expect(resolution.warnPct).toBe(60);
    // ticket.due_at mirrors the earliest open resolution/restoration clock
    expect(t.dueAt?.getTime()).toBe(restoration.dueAt.getTime());

    const detail = await asAdmin((ctx) => getTicket(ctx, t.id));
    expect(detail.status?.key).toBe('new');
    expect(detail.priority?.key).toBe('p1');
    // The classification reads as its path, with the root rolled up from the category's parent.
    expect(detail.pathLabel).toBe('Network › Firewall Incident › Firewall Down');
    expect(detail.root).toEqual({ id: ids.networkRoot, label: 'Network' });
    expect(detail.domain).toBe('noc');
    // Staff read how many on-call pages the ticket has (none yet), so the record's On-call group mounts only when there is one; the approval rows carry what the record prints.
    expect(detail.pageCount).toBe(0);
    expect(Array.isArray(detail.approvals)).toBe(true);
  });

  it('lists by classification at any level: a root id matches every catalog under it, with the path on every row', async () => {
    const byRoot = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, categoryId: ids.networkRoot, pageSize: 50 })));
    expect(byRoot.items.map((i) => i.id)).toContain(ticketId);
    const row = byRoot.items.find((i) => i.id === ticketId)!;
    expect(row).toMatchObject({ rootId: ids.networkRoot, rootLabel: 'Network', categoryLabel: 'Firewall Incident', pathLabel: 'Network › Firewall Incident', subcategoryId: ids.firewallDown });
    const byCategory = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, categoryId: ids.firewall, pageSize: 50 })));
    expect(byCategory.items.map((i) => i.id)).toContain(ticketId);
    const byLeaf = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, categoryId: ids.firewallDown, pageSize: 50 })));
    expect(byLeaf.items.map((i) => i.id)).toContain(ticketId);
    const otherRoot = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, categoryId: ids.m365Root, pageSize: 50 })));
    expect(otherRoot.items.map((i) => i.id)).not.toContain(ticketId);
    // Not classified as a catalog's "Other".
    const other = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, other: true, pageSize: 50 })));
    expect(other.items.map((i) => i.id)).not.toContain(ticketId);
  });

  it('the Other filter lists exactly the tickets whose leaf is a catalog\'s Other, with the path, and counts the same', async () => {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `Something odd on the firewall ${suffix}`, description: 'Unclear', priorityId: ids.p4, categoryId: ids.firewall, subcategoryId: ids.firewallOther }));
    createdTicketIds.push(t.id);
    const other = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, other: true, pageSize: 50 })));
    expect(other.items.map((i) => i.id)).toEqual([t.id]);
    expect(other.items[0]).toMatchObject({ pathLabel: 'Network › Firewall Incident', subcategoryId: ids.firewallOther, categoryLabel: 'Firewall Incident' });
    expect(await asAdmin((ctx) => countTickets(ctx, { customerId: ids.customerId, other: true }))).toBe(1);
    // The same leaf through the category filter, and the flag combined with the catalog.
    const combined = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, other: true, categoryId: ids.firewall, pageSize: 50 })));
    expect(combined.items.map((i) => i.id)).toEqual([t.id]);
    const elsewhere = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, other: true, categoryId: ids.m365Root, pageSize: 50 })));
    expect(elsewhere.items).toEqual([]);
  });

  it('ignores an unknown status category such as the Any status chip (statusCategory=any) instead of failing the query', async () => {
    const any = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, statusCategory: 'any', pageSize: 50 })));
    const all = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, pageSize: 50 })));
    expect(any.total).toBe(all.total);
    const mixed = await asAdmin((ctx) => listTickets(ctx, listQuery({ customerId: ids.customerId, statusCategory: 'any,new,typo', pageSize: 50 })));
    expect(mixed.items.every((t) => t.status.category === 'new')).toBe(true);
  });

  it('pauses only the resolution and restoration clocks in a pausing status (response and acknowledgement keep running) and resumes with the paused time added', async () => {
    // The clock rule: a wait outside the provider's control stops the clocks that measure the fix, never the ones that measure the first answer.
    const paused = await asAdmin((ctx) => changeStatus(ctx, ticketId, { statusId: ids.pendingCustomer, pendingReason: 'Please send the serial number of the PSU' }));
    expect(paused.statusId).toBe(ids.pendingCustomer);
    expect(paused.pendingWaitingOn).toBe('customer');
    expect(paused.pendingReason).toBe('Please send the serial number of the PSU');
    const pausable = (metric: string) => metric === 'resolution' || metric === 'restoration';
    const pausedRows = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, ticketId)));
    expect(pausedRows.some((r) => pausable(r.metric))).toBe(true);
    expect(pausedRows.some((r) => !pausable(r.metric))).toBe(true);
    for (const r of pausedRows) {
      if (pausable(r.metric)) {
        expect(r.state, r.metric).toBe('paused');
        expect(r.pausedAt, r.metric).not.toBeNull();
      } else {
        expect(r.state, r.metric).toBe('running');
        expect(r.pausedAt, r.metric).toBeNull();
      }
    }
    const before = new Map(pausedRows.map((r) => [r.metric, r.dueAt.getTime()]));
    // Pretend the ticket sat with the customer for 10 minutes.
    await withSystem((tx) => tx.update(schema.ticketSlas).set({ pausedAt: sql`now() - interval '10 minutes'` }).where(and(eq(schema.ticketSlas.ticketId, ticketId), eq(schema.ticketSlas.state, 'paused'))));

    const resumed = await asAdmin((ctx) => changeStatus(ctx, ticketId, { statusId: ids.inProgress }));
    expect(resumed.statusId).toBe(ids.inProgress);
    expect(resumed.pendingWaitingOn).toBeNull();
    expect(resumed.pendingReason).toBeNull();
    const rows = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, ticketId)));
    for (const r of rows) {
      expect(r.state, r.metric).toBe('running');
      expect(r.pausedAt, r.metric).toBeNull();
      if (pausable(r.metric)) {
        expect(r.pausedMinutes, r.metric).toBe(10);
        expect(r.dueAt.getTime(), r.metric).toBe(before.get(r.metric)! + 10 * 60_000);
      } else {
        expect(r.pausedMinutes, r.metric).toBe(0);
        expect(r.dueAt.getTime(), r.metric).toBe(before.get(r.metric)!);
      }
    }
    const events = await withSystem((tx) => tx.select().from(schema.ticketSlaEvents).where(inArray(schema.ticketSlaEvents.ticketSlaId, rows.map((r) => r.id))));
    expect(events.some((e) => e.eventType === 'paused' && (e.details as { waitingOn?: string }).waitingOn === 'customer')).toBe(true);
    expect(events.some((e) => e.eventType === 'resumed')).toBe(true);
  });

  it('rewrites the wait in place: the same status with the date changed keeps the reason, who put it on hold, whether the customer was told, and posts no second copy of the reason', async () => {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `Printer offline ${suffix}`, description: 'Edit wait', priorityId: ids.p4, categoryId: ids.firewall, subcategoryId: ids.firewallDown }));
    createdTicketIds.push(t.id);
    const entered = await asAdmin((ctx) => changeStatus(ctx, t.id, { statusId: ids.pendingCustomer, pendingReason: 'Please send a photo of the printer panel', tellCustomer: true }));
    expect(entered.pendingReasonVisible).toBe(true);
    const commentsOf = () => withSystem((tx) => tx.select().from(schema.ticketComments).where(eq(schema.ticketComments.ticketId, t.id)));
    const before = await commentsOf();
    expect(before.filter((c) => c.body === 'Please send a photo of the printer panel' && c.kind === 'comment' && !c.isInternal)).toHaveLength(1);
    // Edit wait…: the dialog leaves an unchanged reason out of the body and sends the stored visibility.
    const expectedAt = new Date(Date.now() + 2 * 86_400_000);
    const edited = await asAdmin((ctx) => changeStatus(ctx, t.id, { statusId: ids.pendingCustomer, expectedAt, tellCustomer: true }));
    expect(edited.statusId).toBe(ids.pendingCustomer);
    expect(edited.pendingReason).toBe('Please send a photo of the printer panel');
    expect(edited.pendingReasonVisible).toBe(true);
    expect(edited.pendingSetBy).toBe(entered.pendingSetBy);
    expect(edited.pendingSetAt?.getTime()).toBe(entered.pendingSetAt?.getTime());
    expect(edited.pendingExpectedAt?.getTime()).toBe(expectedAt.getTime());
    expect((await commentsOf()).length).toBe(before.length);
    // The same reason sent again verbatim is not posted twice either; a changed reason is (a reply when the customer is told).
    const same = await asAdmin((ctx) => changeStatus(ctx, t.id, { statusId: ids.pendingCustomer, pendingReason: 'Please send a photo of the printer panel', expectedAt, tellCustomer: true }));
    expect(same.pendingReasonVisible).toBe(true);
    expect((await commentsOf()).length).toBe(before.length);
    await asAdmin((ctx) => changeStatus(ctx, t.id, { statusId: ids.pendingCustomer, pendingReason: 'Please send a photo of the printer panel and its label', expectedAt, tellCustomer: true }));
    const after = await commentsOf();
    expect(after.length).toBe(before.length + 1);
    expect(after.some((c) => c.body === 'Please send a photo of the printer panel and its label' && c.kind === 'comment')).toBe(true);
    // The record reads the block as the customer sees it.
    const detail = await asAdmin((ctx) => getTicket(ctx, t.id));
    expect(detail.pending).toMatchObject({ reason: 'Please send a photo of the printer panel and its label', reasonVisible: true, waitingOn: 'customer' });
  });

  it('ships the approval steps decorated on the record: canDecide for the addressee alone, the approver and the requester embedded', async () => {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `Restart the core switch ${suffix}`, description: 'Needs a manager', priorityId: ids.p4, categoryId: ids.firewall, subcategoryId: ids.firewallDown }));
    createdTicketIds.push(t.id);
    await asAdmin((ctx) => requestApproval(ctx, t.id, { approver: { kind: 'user', ref: ids.managerId }, purpose: 'Approve the out-of-hours restart' }));
    const asRequester = await asAdmin((ctx) => getTicket(ctx, t.id));
    expect(asRequester.approvalStatus).toBe('pending');
    expect(asRequester.status?.key).toBe('awaiting_approval');
    const step = asRequester.approvals.find((a) => a.status === 'pending')!;
    expect(step).toBeDefined();
    expect(step.canDecide).toBe(false);
    expect(step.approverUser).toMatchObject({ id: ids.managerId, name: 'Sana Manager' });
    expect(step.requestedByUser).toMatchObject({ id: admin.id });
    expect(step.purpose).toBe('Approve the out-of-hours restart');
    expect(step.customerParty).toBe(false);
    const asAddressee = await asManager((ctx) => getTicket(ctx, t.id));
    const mine = asAddressee.approvals.find((a) => a.id === step.id)!;
    expect(mine.canDecide).toBe(true);
    expect(mine.approverUser?.id).toBe(ids.managerId);
  });

  it('completes response on the first public engineer comment', async () => {
    await asAdmin((ctx) => addComment(ctx, ticketId, { kind: 'comment', body: 'Looking into it' }));
    const slas = await withSystem((tx) => slaSummary(tx, ticketId));
    expect(slas.find((s) => s.metric === 'response')?.state).toBe('met');
    expect(slas.find((s) => s.metric === 'acknowledgement')?.state).toBe('met');
    expect(slas.find((s) => s.metric === 'resolution')?.state).toBe('running');
    const t = await withSystem(async (tx) => (await tx.select().from(schema.tickets).where(eq(schema.tickets.id, ticketId)))[0]!);
    expect(t.firstResponseAt).not.toBeNull();
  });

  it('resolves the ticket and marks resolution/restoration as met', async () => {
    const t = await asAdmin((ctx) => resolveTicket(ctx, ticketId, { resolutionNotes: 'Replaced PSU' }));
    expect(t.resolvedAt).not.toBeNull();
    expect(t.restoredAt).not.toBeNull();
    const slas = await withSystem((tx) => slaSummary(tx, ticketId));
    expect(slas.find((s) => s.metric === 'resolution')?.state).toBe('met');
    expect(slas.find((s) => s.metric === 'restoration')?.state).toBe('met');
    expect(slas.every((s) => s.completedAt)).toBe(true);
    const detail = await asAdmin((ctx) => getTicket(ctx, ticketId));
    expect(detail.status?.category).toBe('resolved');
    const tl = await asAdmin((ctx) => timeline(ctx, ticketId));
    expect(tl.items.some((i) => i.kind === 'activity' && i.type === 'status' && /Resolved/.test(i.summary ?? ''))).toBe(true);
    expect(tl.items.some((i) => i.kind === 'comment' && i.body === 'Looking into it')).toBe(true);
    const audit = await withSystem((tx) => tx.execute(sql`SELECT action FROM audit_log WHERE entity_type = 'ticket' AND entity_id = ${ticketId}::uuid`));
    const actions = (audit.rows as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('ticket.create');
    expect(actions).toContain('ticket.resolve');
  });

  it('refuses an inactive impact, urgency or priority option on create (requireOption), naming the retired option', async () => {
    const [retired] = await withSystem((tx) => tx.insert(schema.configOptions).values({ type: 'ticket_impact', key: `retired_impact_${suffix}`, label: `Retired impact ${suffix}`, level: 9, sortOrder: 9000, isActive: false }).returning({ id: schema.configOptions.id }));
    try {
      await expect(asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, title: `Retired impact ${suffix}`, impactId: retired!.id }))).rejects.toMatchObject({ statusCode: 422, message: `The impact "Retired impact ${suffix}" is no longer active` });
      // An id of another type is refused as invalid, an unknown id too.
      await expect(asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, title: `Wrong type ${suffix}`, impactId: ids.p1 }))).rejects.toMatchObject({ statusCode: 422, message: /Invalid impact/ });
      await expect(asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, title: `Unknown ${suffix}`, urgencyId: '00000000-0000-4000-8000-000000000321' }))).rejects.toMatchObject({ statusCode: 422, message: /Invalid urgency/ });
    } finally {
      await withSystem((tx) => tx.delete(schema.configOptions).where(eq(schema.configOptions.id, retired!.id)));
    }
  });

  it('measures a P4 ticket on the default policy in business hours: 10 business days (5,400 working minutes), due later than elapsed time', async () => {
    // Back on the platform default (the contract no longer names a policy).
    await withSystem((tx) => tx.update(schema.contracts).set({ slaPolicyId: null }).where(eq(schema.contracts.id, ids.contractId)));
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `Printer slow ${suffix}`, priorityId: ids.p4 }));
    createdTicketIds.push(t.id);
    const slas = await withSystem((tx) => slaSummary(tx, t.id));
    const resolution = slas.find((s) => s.metric === 'resolution')!;
    expect(resolution.policyId).toBe(ids.defaultPolicy);
    expect(resolution.calendarTime).toBe(false);
    expect(resolution.targetMinutes).toBe(5400);
    // 5,400 working minutes span more than 5,400 elapsed minutes (nights, weekends, holidays).
    expect(resolution.dueAt.getTime()).toBeGreaterThan(t.createdAt.getTime() + 5400 * 60_000);
    const response = slas.find((s) => s.metric === 'response')!;
    expect(response.targetMinutes).toBe(540);
    expect(response.dueAt.getTime()).toBeGreaterThanOrEqual(t.createdAt.getTime() + 540 * 60_000);
    // No acknowledgement / restoration targets for P4 on Standard 9x5
    expect(slas.map((s) => s.metric).sort()).toEqual(['resolution', 'response']);
  });
});

// ---------------------------------------------------------------- the creation rules (Administration → Settings → Enforcement)

describe('ticket creation rules', () => {
  const rules = {
    classification: 'enforcement.ticket_classification_required',
    impactUrgency: 'enforcement.ticket_impact_urgency_required',
    requester: 'enforcement.ticket_requester_required',
    description: 'enforcement.ticket_description_required',
    severity: 'enforcement.security_severity_required',
    minChars: 'enforcement.ticket_description_min_chars',
  } as const;
  const local = { contactId: '', generalCategory: '', socService: '', severity: '', severityLabel: '', impactHigh: '', urgencyHigh: '', deskUserId: '', inactiveCustomerId: '', accessRequest: '', p3: '', templateId: '' };
  let desk: Principal;
  const asDesk = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(desk, { requestId: `test-${suffix}` }, fn);
  const asIntegration = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `test-${suffix}`, source: 'integration' }, fn);

  /** A staff incident that satisfies every creation rule; each case removes one thing. */
  const complete = (title: string, extra: Partial<Parameters<typeof createTicket>[1]> = {}): Parameters<typeof createTicket>[1] => ({ type: 'incident', customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, title: `${title} ${suffix}`, description: 'The firewall at the head office dropped every VPN tunnel at 09:12.', categoryId: ids.firewall, subcategoryId: ids.firewallDown, impactId: local.impactHigh, urgencyId: local.urgencyHigh, requesterContactId: local.contactId, ...extra });
  const create = async (input: Parameters<typeof createTicket>[1], as: typeof asAdmin = asAdmin) => {
    const t = await as((ctx) => createTicket(ctx, input));
    createdTicketIds.push(t.id);
    return t;
  };
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as ValidationError & { details: { rule: string; missing: string[]; fields: string[]; allMissing?: string[] } };
    }
    throw new Error('expected a refusal');
  };

  beforeAll(async () => {
    await withSystem(async (tx) => {
      local.impactHigh = await optionId(tx, 'ticket_impact', 'high');
      local.urgencyHigh = await optionId(tx, 'ticket_urgency', 'high');
      local.p3 = await optionId(tx, 'ticket_priority', 'p3');
      const [sev] = await tx.select({ id: schema.configOptions.id, label: schema.configOptions.label }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'security_severity'), eq(schema.configOptions.isActive, true))).limit(1);
      local.severity = sev!.id;
      local.severityLabel = sev!.label;
      // A standard change template classified on the Firewall category with a description of its own (the assistant's raise_standard_change meets the creation rules through it).
      const [tpl] = await tx.insert(schema.changeTemplates).values({ key: `enf_tpl_${suffix}`, name: `Firewall firmware template ${suffix}`, changeType: 'standard', skipApproval: true, categoryId: ids.firewall, titleTemplate: `Firewall firmware ${suffix}`, descriptionTemplate: 'Apply the vendor firmware to the head-office firewall inside the agreed window.', implementationPlan: 'Apply the firmware.', backoutPlan: 'Revert to the previous image.' }).returning();
      local.templateId = tpl.id;
      const [contact] = await tx.insert(schema.contacts).values({ customerId: ids.customerId, name: `Primary Caller ${suffix}`, email: `caller.${suffix}@example.test`, isPrimary: true }).returning();
      local.contactId = contact.id;
      // A general-domain category under the Network root: the service's domain then decides (the SOC service makes it a security ticket).
      const [general] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: `enf_general_${suffix}`, label: `General category ${suffix}`, parentId: ids.networkRoot, domain: 'general', appliesTo: ['incident'], sortOrder: 9000, isActive: true }).returning();
      local.generalCategory = general.id;
      const [soc] = await tx.insert(schema.services).values({ key: `enf_soc_${suffix}`, name: `SOC Service ${suffix}`, domain: 'soc' }).returning();
      local.socService = soc.id;
      const [inactive] = await tx.insert(schema.customers).values({ code: `INA${suffix}`.toUpperCase(), name: `Dormant Customer ${suffix}`, isActive: false }).returning();
      local.inactiveCustomerId = inactive.id;
      const [item] = await tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, 'access_request')).limit(1);
      local.accessRequest = item!.id;
      // A Service Desk Engineer (tenant:all, tickets:create, no customers:manage) with a password for the HTTP case.
      const [deskUser] = await tx.insert(schema.users).values({ email: `desk.${suffix}@example.test`, name: 'Dev Desk', userType: 'msp', status: 'active', passwordHash: await hashPassword('Demo@12345'), passwordChangedAt: new Date() }).returning();
      const [deskRole] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'service_desk')).limit(1);
      await tx.insert(schema.userRoles).values({ userId: deskUser.id, roleId: deskRole!.id });
      local.deskUserId = deskUser.id;
    });
    invalidatePrincipal(local.deskUserId);
    desk = (await loadPrincipal(local.deskUserId))!;
  });

  afterAll(async () => {
    await withSystem(async (tx) => {
      await tx.delete(schema.users).where(eq(schema.users.id, local.deskUserId));
      await tx.delete(schema.changeTemplates).where(eq(schema.changeTemplates.id, local.templateId));
      await tx.delete(schema.customers).where(eq(schema.customers.id, local.inactiveCustomerId));
      await tx.delete(schema.services).where(eq(schema.services.id, local.socService));
      await tx.delete(schema.configOptions).where(eq(schema.configOptions.id, local.generalCategory));
    });
  });

  it('a complete staff incident creates; every creation rule has a refusal with the rule, the missing words and the {what} wording, and a pass once relaxed', async () => {
    const ok = await create(complete('Complete incident'));
    expect(ok.requesterContactId).toBe(local.contactId);
    // 1. Classification: none at all, then the area alone (a root never counts).
    let err = await refusal(create(complete('No classification', { categoryId: null, subcategoryId: null })));
    expect(err.statusCode).toBe(422);
    expect(err.message).toBe('Classify this incident before creating it: classification');
    expect(err.details).toMatchObject({ rule: rules.classification, missing: ['classification'], fields: ['categoryId'] });
    err = await refusal(create(complete('Area only', { categoryId: ids.networkRoot, subcategoryId: null })));
    expect(err.details.rule).toBe(rules.classification);
    await withSetting(rules.classification, 'none', async () => {
      expect((await create(complete('Relaxed classification', { categoryId: null, subcategoryId: null }))).categoryId).toBeNull();
    });
    await withSetting(rules.classification, 'leaf', async () => {
      err = await refusal(create(complete('Leaf wanted', { subcategoryId: null })));
      expect(err.details).toMatchObject({ rule: rules.classification, missing: ['the type or activity'], fields: ['subcategoryId'] });
      // A request's leaf is its catalog item and the request form offers no leaf column, so a staff request without an item stops at the category under `leaf` too.
      const leafRequest = await create({ type: 'request', customerId: ids.customerId, title: `Leaf request ${suffix}`, description: 'Please provision a second monitor for the reception desk.', categoryId: ids.firewall, requesterContactId: local.contactId, priorityId: local.p3 });
      expect(leafRequest.subcategoryId).toBeNull();
      expect((await refusal(create({ type: 'request', customerId: ids.customerId, title: `Leaf request on the area ${suffix}`, description: 'Please provision a second monitor for the reception desk.', categoryId: ids.networkRoot, requesterContactId: local.contactId, priorityId: local.p3 }))).details).toMatchObject({ rule: rules.classification, fields: ['categoryId'] });
    });
    // 2. Impact and urgency: an explicit priority does not stand in on an incident.
    err = await refusal(create(complete('No matrix', { impactId: null, urgencyId: null, priorityId: ids.p1 })));
    expect(err.message).toBe('Give the impact and urgency of this incident');
    expect(err.details).toMatchObject({ rule: rules.impactUrgency, missing: ['impact', 'urgency'] });
    err = await refusal(create(complete('No urgency', { urgencyId: null })));
    expect(err.details).toMatchObject({ rule: rules.impactUrgency, missing: ['urgency'], fields: ['urgencyId'] });
    await withSetting(rules.impactUrgency, 'none', async () => {
      expect((await create(complete('Relaxed matrix', { impactId: null, urgencyId: null, priorityId: ids.p1 }))).priorityId).toBe(ids.p1);
    });
    // 3. Requester.
    err = await refusal(create(complete('No requester', { requesterContactId: null })));
    expect(err.message).toBe('Name the requester of this incident (a contact or a portal user)');
    expect(err.details).toMatchObject({ rule: rules.requester, missing: ['a requester'], fields: ['requesterContactId', 'requesterUserId'] });
    await withSetting(rules.requester, false, async () => {
      expect((await create(complete('Relaxed requester', { requesterContactId: null }))).requesterContactId).toBeNull();
    });
    // 4. Description, and the companion minimum.
    err = await refusal(create(complete('No description', { description: null })));
    expect(err.message).toBe('Describe the issue in this incident');
    expect(err.details).toMatchObject({ rule: rules.description, missing: ['a description'], fields: ['description'] });
    err = await refusal(create(complete('Short description', { description: 'VPN down' })));
    expect(err.details.rule).toBe(rules.description);
    await withSetting(rules.minChars, 3, async () => {
      expect((await create(complete('Minimum lowered', { description: 'VPN down' }))).description).toBe('VPN down');
    });
    await withSetting(rules.description, false, async () => {
      expect((await create(complete('Relaxed description', { description: null }))).description).toBeNull();
    });
    // Several rules failing at once: the first rule's words, then the whole missing line.
    err = await refusal(create(complete('Bare', { categoryId: null, subcategoryId: null, impactId: null, urgencyId: null, requesterContactId: null, description: null })));
    expect(err.message).toBe('Classify this incident before creating it: classification. Missing: classification, impact, urgency, a requester, a description');
    expect(err.details.allMissing).toEqual(['classification', 'impact', 'urgency', 'a requester', 'a description']);
  });

  it('a security-domain ticket needs a severity: a general category on a SOC service derives the domain from the service; the severity satisfies it; relaxed passes', async () => {
    const err = await refusal(create(complete('SOC without severity', { categoryId: local.generalCategory, subcategoryId: null, serviceId: local.socService })));
    expect(err.message).toBe('Give the security severity of this incident');
    expect(err.details).toMatchObject({ rule: rules.severity, missing: ['security severity'], fields: ['securitySeverityId'] });
    const ok = await create(complete('SOC with severity', { categoryId: local.generalCategory, subcategoryId: null, serviceId: local.socService, securitySeverityId: local.severity }));
    expect(ok.domain).toBe('soc');
    // The same category on the general service is not a security ticket.
    expect((await create(complete('General service', { categoryId: local.generalCategory, subcategoryId: null }))).domain).toBe('noc');
    await withSetting(rules.severity, false, async () => {
      expect((await create(complete('SOC relaxed', { categoryId: local.generalCategory, subcategoryId: null, serviceId: local.socService }))).securitySeverityId).toBeNull();
    });
  });

  it('the types: a problem and a change pass without a requester or an impact; a catalog request passes without impact (the item\'s priority) and a staff request with no item does not', async () => {
    const problem = await create({ type: 'problem', customerId: ids.customerId, title: `Recurring VPN drops ${suffix}`, description: 'Three VPN outages in a week on the same firewall.', categoryId: ids.firewall });
    expect(problem.requesterContactId).toBeNull();
    const change = await create({ type: 'change', customerId: ids.customerId, title: `Firewall firmware ${suffix}`, description: 'Upgrade the head-office firewall to the vendor\'s recommended release.', categoryId: ids.firewall });
    expect(change.impactId).toBeNull();
    // A change still needs its classification and description.
    const err = await refusal(create({ type: 'change', customerId: ids.customerId, title: `Bare change ${suffix}`, description: 'Upgrade the head-office firewall to the recommended release.' }));
    expect(err.message).toBe('Classify the change before creating it: classification');
    // Under `all`, a change's explicit priority stands in for the matrix; without one it is refused.
    await withSetting(rules.impactUrgency, 'all', async () => {
      expect((await create({ type: 'change', customerId: ids.customerId, title: `Prioritised change ${suffix}`, description: 'Upgrade the firewall to the recommended release.', categoryId: ids.firewall, priorityId: local.p3 })).priorityId).toBe(local.p3);
      expect((await refusal(create({ type: 'change', customerId: ids.customerId, title: `Unprioritised change ${suffix}`, description: 'Upgrade the firewall to the recommended release.', categoryId: ids.firewall }))).details.rule).toBe(rules.impactUrgency);
    });
    const request = await create({ type: 'request', customerId: ids.customerId, title: `Access to the share ${suffix}`, catalogItemId: local.accessRequest, formData: { system: 'Finance share', accessLevel: 'read', justification: 'New joiner in accounts' }, requesterContactId: local.contactId });
    expect(request.categoryId).not.toBeNull();
    expect(request.priorityId).not.toBeNull();
    expect(request.description).toBeNull();
    // The item does not supply the requester.
    expect((await refusal(create({ type: 'request', customerId: ids.customerId, title: `Access without caller ${suffix}`, catalogItemId: local.accessRequest, formData: { system: 'Finance share', accessLevel: 'read', justification: 'New joiner' } }))).details.rule).toBe(rules.requester);
    // A staff request with no item: the matrix is asked for, and an explicit priority stands in.
    const bare = await refusal(create({ type: 'request', customerId: ids.customerId, title: `Free request ${suffix}`, description: 'Please provision a second monitor for the reception desk.', categoryId: ids.firewall, requesterContactId: local.contactId }));
    expect(bare.message).toBe('Give the impact and urgency of the request');
    expect((await create({ type: 'request', customerId: ids.customerId, title: `Free request with priority ${suffix}`, description: 'Please provision a second monitor for the reception desk.', categoryId: ids.firewall, requesterContactId: local.contactId, priorityId: local.p3 })).priorityId).toBe(local.p3);
  });

  it('an integration-sourced incident passes without classification or requester when it names a priority, and is held to the matrix without one', async () => {
    const t = await create({ type: 'incident', customerId: ids.customerId, title: `PRTG: core switch down ${suffix}`, description: 'Sensor "Ping" on core-sw-01 is down since 09:12 (3 checks).', priorityId: ids.p1 }, asIntegration);
    expect(t.categoryId).toBeNull();
    expect(t.requesterContactId).toBeNull();
    expect((await refusal(create({ type: 'incident', customerId: ids.customerId, title: `PRTG: no priority ${suffix}`, description: 'Sensor "Ping" on core-sw-01 is down since 09:12 (3 checks).' }, asIntegration))).details.rule).toBe(rules.impactUrgency);
  });

  it('a preventive-maintenance occurrence ticket passes the creation rules and names the primary contact as requester', async () => {
    const d = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const program = await asAdmin((ctx) => pm.createProgram(ctx, { name: `PM for rules ${suffix}`, customerId: ids.customerId, siteId: ids.siteId, serviceId: ids.serviceId, frequency: 'monthly', startDate: d(1), leadDays: 14, graceDays: 7, checklist: [{ item: 'Clean filters', required: true }] } as never));
    await withSystem((tx) => pm.generateOccurrences(tx, program));
    const [occ] = await withSystem((tx) => tx.select({ id: schema.pmOccurrences.id }).from(schema.pmOccurrences).where(eq(schema.pmOccurrences.programId, program.id)).limit(1));
    const { ticket } = await asAdmin((ctx) => pm.createOccurrenceTicket(ctx, occ!.id, {}));
    createdTicketIds.push(ticket.id);
    const row = await withSystem((tx) => tx.select({ requesterContactId: schema.tickets.requesterContactId, impactId: schema.tickets.impactId }).from(schema.tickets).where(eq(schema.tickets.id, ticket.id)));
    expect(row[0]!.requesterContactId).toBe(local.contactId);
    expect(row[0]!.impactId).toBeNull();
    await withSystem((tx) => tx.delete(schema.pmPrograms).where(eq(schema.pmPrograms.id, program.id)));
  });

  it('a deactivated customer takes no ticket, on the service and through the assistant, with the reactivate wording', async () => {
    await expect(create(complete('Dormant', { customerId: local.inactiveCustomerId, siteId: null, serviceId: null, requesterContactId: null, requesterUserId: null }))).rejects.toMatchObject({ statusCode: 422, message: `Dormant Customer ${suffix} is deactivated; reactivate it to raise a ticket`, details: { rule: 'customer_inactive' } });
    const tool = toolByName('create_ticket')!;
    await expect(asAdmin((ctx) => tool.run(ctx, { customer: local.inactiveCustomerId, type: 'incident', title: `Dormant via assistant ${suffix}`, description: 'The site is offline since this morning.' }))).rejects.toThrow(/is deactivated; reactivate it/);
  });

  it('the assistant\'s create_ticket takes a requester and previews the missing fields in the registry\'s words', async () => {
    const tool = toolByName('create_ticket')!;
    const preview = await asAdmin((ctx) => tool.preview!(ctx, { customer: ids.customerId, type: 'incident', title: `Assistant incident ${suffix}`, description: 'The office printer is offline since this morning.', impact: 'high', urgency: 'high' }));
    const text = typeof preview === 'string' ? preview : preview.text;
    expect(text).toContain('Missing: classification, a requester');
    const named = await asAdmin((ctx) => tool.preview!(ctx, { customer: ids.customerId, type: 'incident', title: `Assistant incident ${suffix}`, description: 'The office printer is offline since this morning.', impact: 'high', urgency: 'high', category: 'Firewall Incident', requester: `caller.${suffix}@example.test` }));
    expect(typeof named === 'string' ? named : named.text).not.toContain('Missing:');
    await expect(asAdmin((ctx) => tool.run(ctx, { customer: ids.customerId, type: 'incident', title: `Assistant without requester ${suffix}`, description: 'The office printer is offline since this morning.', impact: 'high', urgency: 'high', category: 'Firewall Incident' }))).rejects.toMatchObject({ details: { rule: rules.requester } });
    await expect(asAdmin((ctx) => tool.run(ctx, { customer: ids.customerId, type: 'incident', title: `Assistant unknown requester ${suffix}`, description: 'The office printer is offline since this morning.', impact: 'high', urgency: 'high', category: 'Firewall Incident', requester: 'Nobody Known' }))).rejects.toThrow(/No contact or portal user of the customer matches/);
    const res = (await asAdmin((ctx) => tool.run(ctx, { customer: ids.customerId, type: 'incident', title: `Assistant with requester ${suffix}`, description: 'The office printer is offline since this morning.', impact: 'high', urgency: 'high', category: 'Firewall Incident', requester: `Primary Caller ${suffix}` }))) as { id: string };
    createdTicketIds.push(res.id);
    expect((await withSystem((tx) => tx.select({ requesterContactId: schema.tickets.requesterContactId }).from(schema.tickets).where(eq(schema.tickets.id, res.id))))[0]!.requesterContactId).toBe(local.contactId);
  });

  it('the assistant\'s create_ticket takes a security severity: a SOC incident is previewed as missing it, refused without it and created with it', async () => {
    const tool = toolByName('create_ticket')!;
    const base = { customer: ids.customerId, type: 'incident' as const, title: `Assistant SOC incident ${suffix}`, description: 'Phishing mail delivered to the finance team this morning.', impact: 'high', urgency: 'high', category: `General category ${suffix}`, service: local.socService, requester: `Primary Caller ${suffix}` };
    const preview = await asAdmin((ctx) => tool.preview!(ctx, base));
    expect(typeof preview === 'string' ? preview : preview.text).toContain('Missing: security severity');
    await expect(asAdmin((ctx) => tool.run(ctx, base))).rejects.toMatchObject({ statusCode: 422, details: { rule: rules.severity, fields: ['securitySeverityId'] } });
    const named = await asAdmin((ctx) => tool.preview!(ctx, { ...base, severity: local.severityLabel }));
    expect(typeof named === 'string' ? named : named.text).not.toContain('Missing:');
    expect(typeof named === 'string' ? named : named.text).toContain(`at security severity ${local.severityLabel}`);
    await expect(asAdmin((ctx) => tool.run(ctx, { ...base, severity: 'no-such-severity' }))).rejects.toThrow(/Unknown security severity/);
    const res = (await asAdmin((ctx) => tool.run(ctx, { ...base, severity: local.severityLabel }))) as { id: string };
    createdTicketIds.push(res.id);
    const [row] = await withSystem((tx) => tx.select({ securitySeverityId: schema.tickets.securitySeverityId, domain: schema.tickets.domain }).from(schema.tickets).where(eq(schema.tickets.id, res.id)));
    expect(row).toEqual({ securitySeverityId: local.severity, domain: 'soc' });
  });

  it('the assistant\'s raise_standard_change meets the creation rules through the template (its classification and description), and a template whose category is cleared is refused', async () => {
    const tool = toolByName('raise_standard_change')!;
    const start = new Date(Date.now() + 36 * 3_600_000);
    const input = { template: `enf_tpl_${suffix}`, customer: ids.customerId, scheduledStart: start.toISOString(), scheduledEnd: new Date(start.getTime() + 3_600_000).toISOString() };
    const raised = (await asAdmin((ctx) => tool.run(ctx, input))) as { id: string; approvalStatus: string };
    createdTicketIds.push(raised.id);
    expect(raised.approvalStatus).toBe('not_required');
    const [row] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, description: schema.tickets.description, requesterContactId: schema.tickets.requesterContactId }).from(schema.tickets).where(eq(schema.tickets.id, raised.id)));
    expect(row).toEqual({ categoryId: ids.firewall, description: 'Apply the vendor firmware to the head-office firewall inside the agreed window.', requesterContactId: null });
    // The template no longer classifies: the same refusal a bare change meets, through the tool.
    await withSystem((tx) => tx.update(schema.changeTemplates).set({ categoryId: null }).where(eq(schema.changeTemplates.id, local.templateId)));
    try {
      await expect(asAdmin((ctx) => tool.run(ctx, { ...input, title: `Unclassified template change ${suffix}` }))).rejects.toMatchObject({ statusCode: 422, message: 'Classify the change before creating it: classification', details: { rule: rules.classification } });
      // A description of the caller's own does not stand in for the classification; a short one is refused by the description rule once the classification is given on the template again.
      await withSystem((tx) => tx.update(schema.changeTemplates).set({ categoryId: ids.firewall, descriptionTemplate: 'Short' }).where(eq(schema.changeTemplates.id, local.templateId)));
      await expect(asAdmin((ctx) => tool.run(ctx, { ...input, title: `Terse template change ${suffix}` }))).rejects.toMatchObject({ statusCode: 422, details: { rule: rules.description } });
    } finally {
      await withSystem((tx) => tx.update(schema.changeTemplates).set({ categoryId: ids.firewall, descriptionTemplate: 'Apply the vendor firmware to the head-office firewall inside the agreed window.' }).where(eq(schema.changeTemplates.id, local.templateId)));
    }
  });

  it('updateTicket cannot clear a required field while its rule is on, may replace the area by a category, may resend an unchanged form, and may leave an empty field empty', async () => {
    const t = await create(complete('Edit rules'));
    const clearing = (patch: Record<string, unknown>) => refusal(asAdmin((ctx) => updateTicket(ctx, t.id, patch as never)));
    expect((await clearing({ categoryId: null })).details).toMatchObject({ rule: rules.classification, missing: ['classification'] });
    expect((await clearing({ impactId: null })).details).toMatchObject({ rule: rules.impactUrgency, missing: ['impact'] });
    expect((await clearing({ requesterContactId: null })).details).toMatchObject({ rule: rules.requester, missing: ['a requester'] });
    expect((await clearing({ description: '' })).details).toMatchObject({ rule: rules.description, missing: ['a description'] });
    expect((await clearing({ description: null })).message).toMatch(/keeps a description: the rule "A description" is on/);
    // A whole-form patch that resends what is there passes; so does moving the requester from the contact to a portal user, or clearing one of the two when the other stays.
    const same = await asAdmin((ctx) => updateTicket(ctx, t.id, { categoryId: ids.firewall, subcategoryId: ids.firewallDown, impactId: local.impactHigh, urgencyId: local.urgencyHigh, requesterContactId: local.contactId, description: t.description, title: t.title }));
    expect(same.categoryId).toBe(ids.firewall);
    await withSetting(rules.requester, false, async () => {
      expect((await asAdmin((ctx) => updateTicket(ctx, t.id, { requesterContactId: null }))).requesterContactId).toBeNull();
    });
    // A root replaced by a category passes; an empty field stays empty without a refusal (an integration's ticket keeps its gaps until someone fills them).
    const rooted = await withSetting(rules.classification, 'none', () => create(complete('Rooted', { categoryId: ids.networkRoot, subcategoryId: null })));
    expect((await asAdmin((ctx) => updateTicket(ctx, rooted.id, { categoryId: ids.firewall }))).categoryId).toBe(ids.firewall);
    const alert = await create({ type: 'incident', customerId: ids.customerId, title: `Alert without classification ${suffix}`, description: 'Sensor "Ping" on core-sw-01 is down since 09:12 (3 checks).', priorityId: ids.p1 }, asIntegration);
    expect((await asAdmin((ctx) => updateTicket(ctx, alert.id, { categoryId: null, requesterContactId: null, title: `Alert retitled ${suffix}` }))).title).toBe(`Alert retitled ${suffix}`);
  });

  it('a Service Desk Engineer may add a contact for a customer they see (POST /customers/:id/contacts) and may not edit it', async () => {
    const app = await buildApp();
    try {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `desk.${suffix}@example.test`, password: 'Demo@12345' } });
      expect(login.statusCode).toBe(200);
      const headers = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };
      const created = await app.inject({ method: 'POST', url: `/api/customers/${ids.customerId}/contacts`, headers, payload: { name: `Phone Caller ${suffix}`, phone: '+91 98 0000 1234' } });
      expect(created.statusCode, created.body).toBe(200);
      const contact = created.json() as { id: string; name: string };
      expect(contact.name).toBe(`Phone Caller ${suffix}`);
      // A plain contact only: the primary contact, the escalation chain and deactivation are customer-management decisions, refused with 403 and the customer's primary untouched.
      for (const payload of [{ isPrimary: true }, { isEscalation: true }, { escalationLevel: 2 }, { isActive: false }]) {
        const fenced = await app.inject({ method: 'POST', url: `/api/customers/${ids.customerId}/contacts`, headers, payload: { name: `Fenced Caller ${suffix}`, phone: '+91 98 0000 1235', ...payload } });
        expect(fenced.statusCode, JSON.stringify(payload)).toBe(403);
        expect(fenced.json().message).toMatch(/customers:manage/);
      }
      const primaries = await withSystem((tx) => tx.select({ id: schema.contacts.id }).from(schema.contacts).where(and(eq(schema.contacts.customerId, ids.customerId), eq(schema.contacts.isPrimary, true))));
      expect(primaries.map((p) => p.id)).toEqual([local.contactId]);
      expect(await withSystem(async (tx) => (await tx.select({ id: schema.contacts.id }).from(schema.contacts).where(and(eq(schema.contacts.customerId, ids.customerId), eq(schema.contacts.name, `Fenced Caller ${suffix}`)))).length)).toBe(0);
      const edited = await app.inject({ method: 'PATCH', url: `/api/contacts/${contact.id}`, headers, payload: { name: 'Renamed' } });
      expect(edited.statusCode).toBe(403);
      const removed = await app.inject({ method: 'DELETE', url: `/api/contacts/${contact.id}`, headers });
      expect(removed.statusCode).toBe(403);
      // The new contact is a valid requester at once.
      const t = await create(complete('Caller as requester', { requesterContactId: contact.id }), asDesk);
      expect(t.requesterContactId).toBe(contact.id);
    } finally {
      await app.close();
    }
  });
});
