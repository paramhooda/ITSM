import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { createTicket, changeStatus, resolveTicket, getTicket } from '../src/modules/tickets/service';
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
