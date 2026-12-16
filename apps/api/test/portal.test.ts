/**
 * Customer portal integration tests (DB-backed). Run with the dev environment sourced:
 *   npx vitest run test/portal.test.ts
 *
 * Two customers (A, B) with their own portal users; everything is exercised
 * through the portal service layer under the customer principals so tenant
 * isolation, permission limits and data shaping are verified end to end.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '@/db/client';
import { runAs, type Ctx } from '@/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '@/core/principal';
import { config } from '@/config';
import { assignTicket, createTicket, changeStatus, resolveTicket } from '@/modules/tickets/service';
import { addComment } from '@/modules/tickets/activity';
import * as portal from '@/modules/portal/service';
import { portalTicketStatsQuery } from '@/modules/portal/schemas';
import { pendingForPortal } from '@/modules/surveys/portal';
import { ValidationError } from '@/core/errors';
import { hashPassword } from '@/lib/crypto';
import { buildApp } from '@/core/app';
import { REQUEST_ITEMS } from '@/seed/catalog';
import { PORTAL_LOOKUP_OPTION_TYPES, PORTAL_LOOKUP_SETTING_PREFIXES, shippedEnforcementRules } from '@itsm/shared';
import { lookups, updateSettings } from '@/modules/config/service';
import { getTicket } from '@/modules/tickets/service';
import { toolByName } from '@/modules/ai/tools';
import { withSetting } from './_settings';

const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
const ids = {
  customerA: '',
  customerB: '',
  siteA: '',
  siteB: '',
  service: '',
  contract: '',
  catalogPlain: '',
  contactA: '',
  contactB: '',
  catalogApproval: '',
  userA: '',
  userB: '',
  ticketA: '',
  ticketB: '',
  approvalTicket: '',
  visitA: '',
  visitB: '',
  sourcePortal: '',
  adminUser: '',
  // The issue form's fixtures: the Network root and two of its categories, the impact and urgency words, a foreign service, two routing rules and a temporary request-only root.
  networkRoot: '',
  hostingRoot: '',
  vpnCategory: '',
  ispCategory: '',
  impactHigh: '',
  impactLow: '',
  urgencyHigh: '',
  urgencyLow: '',
  foreignService: '',
  rootTeam: '',
  categoryTeam: '',
  ruleRoot: '',
  ruleCategory: '',
  tmpRoot: '',
  tmpRequestCategory: '',
  tmpIncidentCategory: '',
};
let admin: Principal;
let portalA: Principal;
let portalB: Principal;
const createdTickets: string[] = [];

const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `portal-test-${suffix}` }, fn);
const asA = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portalA, { requestId: `portal-test-${suffix}` }, fn);
const asB = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portalB, { requestId: `portal-test-${suffix}` }, fn);

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}

async function roleId(tx: Tx, key: string) {
  const [row] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, key)).limit(1);
  if (!row) throw new Error(`role ${key} missing (seed not applied?)`);
  return row.id;
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** A live pending survey on a ticket (replacing whatever the resolution hook issued), so "to rate" has something to count. */
async function pendingSurveyOn(tx: Tx, ticketId: string) {
  const [t] = await tx.select({ customerId: schema.tickets.customerId, type: schema.tickets.type }).from(schema.tickets).where(eq(schema.tickets.id, ticketId));
  await tx.delete(schema.ticketSurveys).where(eq(schema.ticketSurveys.ticketId, ticketId));
  await tx.insert(schema.ticketSurveys).values({ ticketId, customerId: t!.customerId, ticketType: t!.type, trigger: 'resolved', question: 'How did we do?', tokenHash: `portal-${suffix}-${ticketId}`, tokenPrefix: 'portal', tokenEnc: 'x', status: 'pending', expiresAt: new Date(Date.now() + 7 * 86_400_000) });
}

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    ids.sourcePortal = await optionId(tx, 'ticket_source', 'portal');
    const [policy] = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.isDefault, true)).limit(1);
    const [workflow] = await tx.select({ id: schema.approvalWorkflows.id }).from(schema.approvalWorkflows).where(eq(schema.approvalWorkflows.name, 'Customer approval')).limit(1);
    if (!workflow) throw new Error('"Customer approval" workflow missing (seed not applied?)');

    const [a] = await tx.insert(schema.customers).values({ code: `PA${suffix}`.toUpperCase(), name: `Portal Customer A ${suffix}`, accountManagerId: adminUser.id }).returning();
    const [b] = await tx.insert(schema.customers).values({ code: `PB${suffix}`.toUpperCase(), name: `Portal Customer B ${suffix}` }).returning();
    ids.customerA = a.id;
    ids.customerB = b.id;
    const [siteA] = await tx.insert(schema.sites).values({ customerId: a.id, code: 'HQ', name: 'A Head Office', isPrimary: true }).returning();
    const [siteB] = await tx.insert(schema.sites).values({ customerId: b.id, code: 'HQ', name: 'B Head Office', isPrimary: true }).returning();
    ids.siteA = siteA.id;
    ids.siteB = siteB.id;
    // A contact per customer: the requester of the staff-raised fixtures (a portal user as requester would count as "raised by me" in the list vocabulary cases).
    const [contactA] = await tx.insert(schema.contacts).values({ customerId: a.id, name: `A Caller ${suffix}`, isPrimary: true }).returning();
    const [contactB] = await tx.insert(schema.contacts).values({ customerId: b.id, name: `B Caller ${suffix}`, isPrimary: true }).returning();
    ids.contactA = contactA.id;
    ids.contactB = contactB.id;
    const [service] = await tx.insert(schema.services).values({ key: `portal_svc_${suffix}`, name: `Portal Service ${suffix}`, domain: 'noc' }).returning();
    ids.service = service.id;
    const [contract] = await tx.insert(schema.contracts).values({ customerId: a.id, number: `PCT-${suffix}`, name: `Portal AMC ${suffix}`, status: 'active', startDate: day(-30), endDate: day(335), slaPolicyId: policy?.id ?? null, escalationMatrix: [{ level: 1, name: 'Service Desk', afterMinutes: 60 }] }).returning();
    ids.contract = contract.id;
    await tx.insert(schema.contractServices).values({ contractId: contract.id, customerId: a.id, serviceId: service.id });
    await tx.insert(schema.contractEntitlements).values({ contractId: contract.id, customerId: a.id, name: 'Site visits', quantity: '4', unit: 'visits', period: 'quarterly' });
    // The classification the issue form slices by: the Network root covered, its Internet / ISP catalog excluded (the demo's shape).
    ids.networkRoot = await optionId(tx, 'ticket_service_area', 'network');
    ids.hostingRoot = await optionId(tx, 'ticket_service_area', 'managed_hosting');
    ids.vpnCategory = await optionId(tx, 'ticket_category', 'network__vpn_incident');
    ids.ispCategory = await optionId(tx, 'ticket_category', 'network__internet_isp_incident');
    ids.impactHigh = await optionId(tx, 'ticket_impact', 'high');
    ids.impactLow = await optionId(tx, 'ticket_impact', 'low');
    ids.urgencyHigh = await optionId(tx, 'ticket_urgency', 'high');
    ids.urgencyLow = await optionId(tx, 'ticket_urgency', 'low');
    await tx.insert(schema.scopeItems).values([
      { contractId: contract.id, customerId: a.id, serviceId: service.id, name: 'Core network', classification: 'in_scope' },
      { contractId: contract.id, customerId: a.id, name: 'End-user laptops', classification: 'out_of_scope' },
      { contractId: contract.id, customerId: a.id, name: `Network incidents ${suffix}`, classification: 'in_scope', ticketCategoryId: ids.networkRoot },
      { contractId: contract.id, customerId: a.id, name: `Third-party ISP escalation ${suffix}`, classification: 'out_of_scope', ticketCategoryId: ids.ispCategory },
    ]);
    const [foreign] = await tx.insert(schema.services).values({ key: `portal_foreign_${suffix}`, name: `Foreign Service ${suffix}`, domain: 'noc' }).returning();
    ids.foreignService = foreign.id;
    // Two routing rules ahead of the seeded ones, fenced to customer A: one written on the Network root, one on its VPN catalog.
    const teams = await tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams).where(and(eq(schema.teams.isActive, true), inArray(schema.teams.key, ['network', 'service_desk'])));
    ids.rootTeam = teams.find((t) => t.key === 'network')!.id;
    ids.categoryTeam = teams.find((t) => t.key === 'service_desk')!.id;
    const [ruleCategory] = await tx.insert(schema.assignmentRules).values({ name: `Portal VPN rule ${suffix}`, conditions: { customerIds: [a.id], categoryIds: [ids.vpnCategory] }, teamId: ids.categoryTeam, strategy: 'team', sortOrder: -2000, isActive: true }).returning();
    const [ruleRoot] = await tx.insert(schema.assignmentRules).values({ name: `Portal Network rule ${suffix}`, conditions: { customerIds: [a.id], categoryIds: [ids.networkRoot] }, teamId: ids.rootTeam, strategy: 'team', sortOrder: -1000, isActive: true }).returning();
    ids.ruleCategory = ruleCategory.id;
    ids.ruleRoot = ruleRoot.id;
    // A root shared with the request mains whose only category applies to requests: never on the issue form until an incident category exists under it.
    const [tmpRoot] = await tx.insert(schema.configOptions).values({ type: 'ticket_service_area', key: `ux2_root_${suffix}`, label: `Requests Only Root ${suffix}`, domain: 'general', appliesTo: [], sortOrder: 9000, isActive: true }).returning();
    const [tmpReq] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: `ux2_req_${suffix}`, label: `Request sub ${suffix}`, parentId: tmpRoot.id, domain: 'general', appliesTo: ['request'], sortOrder: 10, isActive: true }).returning();
    ids.tmpRoot = tmpRoot.id;
    ids.tmpRequestCategory = tmpReq.id;
    const [plain] = await tx.insert(schema.catalogItems).values({ key: `portal_item_${suffix}`, name: `Portal request ${suffix}`, formSchema: [{ key: 'who', label: 'Who', type: 'text', required: true }], portalVisible: true, serviceId: service.id, ticketCategoryId: ids.vpnCategory, defaultPriorityId: await optionId(tx, 'ticket_priority', 'p3') }).returning();
    // The items carry a ticket category and a default priority, as every loaded item does (they satisfy the staff creation rules for a request raised on them).
    const p3 = await optionId(tx, 'ticket_priority', 'p3');
    const [withApproval] = await tx.insert(schema.catalogItems).values({ key: `portal_appr_${suffix}`, name: `Approved request ${suffix}`, formSchema: [], portalVisible: true, approvalWorkflowId: workflow.id, ticketCategoryId: ids.vpnCategory, defaultPriorityId: p3 }).returning();
    ids.catalogPlain = plain.id;
    ids.catalogApproval = withApproval.id;

    // Portal users: customer_admin for A, customer_user for B (roles scoped to their customer).
    const [userA] = await tx.insert(schema.users).values({ email: `portal.a.${suffix}@example.test`, name: 'Alice Admin', userType: 'customer', customerId: a.id, status: 'active', passwordHash: await hashPassword('Demo@12345') }).returning();
    const [userB] = await tx.insert(schema.users).values({ email: `portal.b.${suffix}@example.test`, name: 'Bob User', userType: 'customer', customerId: b.id, status: 'active' }).returning();
    ids.userA = userA.id;
    ids.userB = userB.id;
    await tx.insert(schema.userRoles).values([
      { userId: userA.id, roleId: await roleId(tx, 'customer_admin'), customerId: a.id },
      { userId: userB.id, roleId: await roleId(tx, 'customer_user'), customerId: b.id },
    ]);

    // Maintenance rows for both customers.
    const [visitA] = await tx.insert(schema.fieldVisits).values({ number: `PFV-${suffix}-A`, customerId: a.id, siteId: siteA.id, title: 'A quarterly check', status: 'completed', engineerId: adminUser.id, scheduledStart: new Date(Date.now() - 2 * 86_400_000), actualEnd: new Date(Date.now() - 2 * 86_400_000), workSummary: 'All good' }).returning();
    const [visitB] = await tx.insert(schema.fieldVisits).values({ number: `PFV-${suffix}-B`, customerId: b.id, siteId: siteB.id, title: 'B visit', status: 'scheduled', scheduledStart: new Date(Date.now() + 3 * 86_400_000) }).returning();
    ids.visitA = visitA.id;
    ids.visitB = visitB.id;
    const [programA] = await tx.insert(schema.pmPrograms).values({ customerId: a.id, siteId: siteA.id, contractId: contract.id, name: 'A switch PM', frequency: 'quarterly', startDate: day(-30) }).returning();
    const [programB] = await tx.insert(schema.pmPrograms).values({ customerId: b.id, siteId: siteB.id, name: 'B switch PM', frequency: 'quarterly', startDate: day(-30) }).returning();
    await tx.insert(schema.pmOccurrences).values([
      { programId: programA.id, customerId: a.id, plannedDate: day(15), status: 'planned' },
      { programId: programB.id, customerId: b.id, plannedDate: day(15), status: 'planned' },
    ]);

    ids.adminUser = adminUser.id;
  });
  // Principals are resolved outside the seeding transaction (loadPrincipal reads through the shared pool).
  invalidatePrincipal();
  admin = (await loadPrincipal(ids.adminUser))!;
  portalA = (await loadPrincipal(ids.userA))!;
  portalB = (await loadPrincipal(ids.userB))!;
  expect(portalA.userType).toBe('customer');
  expect(portalA.customerScope).toEqual([ids.customerA]);

  // Tickets for both customers raised by the MSP, plus a request awaiting customer approval.
  await asAdmin(async (ctx) => {
    const ta = await createTicket(ctx, { type: 'incident', customerId: ids.customerA, siteId: ids.siteA, serviceId: ids.service, title: `A incident ${suffix}`, description: 'A only: the VPN at the head office is down', categoryId: ids.vpnCategory, impactId: ids.impactHigh, urgencyId: ids.urgencyHigh, requesterContactId: ids.contactA });
    const tb = await createTicket(ctx, { type: 'incident', customerId: ids.customerB, siteId: ids.siteB, title: `B incident ${suffix}`, description: 'B only: the VPN at the head office is down', categoryId: ids.vpnCategory, impactId: ids.impactHigh, urgencyId: ids.urgencyHigh, requesterContactId: ids.contactB });
    const appr = await createTicket(ctx, { type: 'request', customerId: ids.customerA, title: `A request needing approval ${suffix}`, catalogItemId: ids.catalogApproval, formData: { details: 'Approval needed for the test request' }, requesterContactId: ids.contactA });
    ids.ticketA = ta.id;
    ids.ticketB = tb.id;
    ids.approvalTicket = appr.id;
    createdTickets.push(ta.id, tb.id, appr.id);
  });
});

afterAll(async () => {
  await withSystem(async (tx) => {
    const ticketIds = [...new Set(createdTickets)];
    if (ticketIds.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, ticketIds));
    await tx.delete(schema.tickets).where(inArray(schema.tickets.customerId, [ids.customerA, ids.customerB].filter(Boolean)));
    if (ids.catalogPlain || ids.catalogApproval) await tx.delete(schema.catalogItems).where(inArray(schema.catalogItems.id, [ids.catalogPlain, ids.catalogApproval].filter(Boolean)));
    if (ids.customerA || ids.customerB) await tx.delete(schema.customers).where(inArray(schema.customers.id, [ids.customerA, ids.customerB].filter(Boolean)));
    if (ids.service) await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
    if (ids.foreignService) await tx.delete(schema.services).where(eq(schema.services.id, ids.foreignService));
    const rules = [ids.ruleRoot, ids.ruleCategory].filter(Boolean);
    if (rules.length) await tx.delete(schema.assignmentRules).where(inArray(schema.assignmentRules.id, rules));
    const tmp = [ids.tmpIncidentCategory, ids.tmpRequestCategory, ids.tmpRoot].filter(Boolean);
    if (tmp.length) await tx.delete(schema.configOptions).where(inArray(schema.configOptions.id, tmp));
  });
  await closeDb();
});

describe('customer portal', () => {
  it('describes the customer, service team and permissions for the portal user', async () => {
    const me = await asA((ctx) => portal.me(ctx));
    expect(me.customer.id).toBe(ids.customerA);
    expect(me.sites.map((s) => s.id)).toEqual([ids.siteA]);
    expect(me.serviceTeam.accountManager?.name).toBe(admin.name);
    expect(me.permissions).toContain('portal:manage_users');
    expect(me.counts.open).toBeGreaterThanOrEqual(2);
    expect(me.preview).toBe(false);
    const meB = await asB((ctx) => portal.me(ctx));
    expect(meB.customer.id).toBe(ids.customerB);
    // Customer users see their asset inventory too; only administration stays with customer_admin.
    expect(meB.permissions).toContain('portal:assets');
    expect(meB.permissions).not.toContain('portal:manage_users');
  });

  it('lists only the customer\'s own tickets and ignores a foreign customerId', async () => {
    const res = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, status: 'all', customerId: ids.customerB }));
    const numbersA = res.items.map((t) => t.id);
    expect(numbersA).toContain(ids.ticketA);
    expect(numbersA).not.toContain(ids.ticketB);
    expect(res.counts.all).toBe(res.total);
    // Customer-safe rows: no e-mails, no internal fields.
    const row = res.items.find((t) => t.id === ids.ticketA)!;
    expect(row.siteName).toBe('A Head Office');
    expect(Object.keys(row)).not.toContain('customFields');
    expect(Object.keys(row)).not.toContain('tags');
    const resB = await asB((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, status: 'all' }));
    expect(resB.items.map((t) => t.id)).toEqual([ids.ticketB]);
  });

  it('refuses access to another customer\'s ticket', async () => {
    await expect(asA((ctx) => portal.getPortalTicket(ctx, ids.ticketB))).rejects.toThrow(/not found|permission|access/i);
    await expect(asB((ctx) => portal.getPortalTicket(ctx, ids.ticketA))).rejects.toThrow(/not found|permission|access/i);
  });

  it('creates a ticket as the requester with the portal source and in-scope classification', async () => {
    const t = await asA((ctx) => portal.createPortalTicket(ctx, { type: 'incident', title: `Portal raised ${suffix}`, description: 'from the portal, since this morning', siteId: ids.siteA, serviceId: ids.service, categoryId: ids.vpnCategory, impactId: ids.impactLow, urgencyId: ids.urgencyLow }));
    createdTickets.push(t.id);
    expect(t.requester?.id).toBe(ids.userA);
    expect(t.isMine).toBe(true);
    expect(t.scope.status).toBe('in_scope');
    expect(t.scope.label).toMatch(/Covered by contract/);
    expect(t.actions.comment).toBe(true);
    const [row] = await withSystem((tx) => tx.select({ sourceId: schema.tickets.sourceId, requesterUserId: schema.tickets.requesterUserId, customerId: schema.tickets.customerId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
    expect(row.sourceId).toBe(ids.sourcePortal);
    expect(row.requesterUserId).toBe(ids.userA);
    expect(row.customerId).toBe(ids.customerA);

    // Catalog request with its form.
    const r = await asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `Portal request ${suffix}`, catalogItemId: ids.catalogPlain, formData: { who: 'Alice' } }));
    createdTickets.push(r.id);
    expect(r.type).toBe('request');
    expect(r.form).toEqual([{ key: 'who', label: 'Who', type: 'text', value: 'Alice' }]);
    await expect(asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `Bad request ${suffix}`, catalogItemId: ids.catalogPlain, formData: {} }))).rejects.toThrow(/Required form fields/);
  });

  it('adds a public comment and never exposes internal notes', async () => {
    const c = await asA((ctx) => portal.commentOnTicket(ctx, ids.ticketA, 'Any update?'));
    const [row] = await withSystem((tx) => tx.select().from(schema.ticketComments).where(eq(schema.ticketComments.id, c.id)));
    expect(row.isInternal).toBe(false);
    expect(row.kind).toBe('comment');
    expect(row.authorId).toBe(ids.userA);
    await withSystem((tx) => tx.insert(schema.ticketComments).values({ ticketId: ids.ticketA, customerId: ids.customerA, authorName: 'Engineer', kind: 'work_note', isInternal: true, body: 'INTERNAL work note' }));
    const detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.timeline.some((i) => i.kind === 'comment' && i.body === 'Any update?')).toBe(true);
    expect(detail.timeline.some((i) => i.isInternal || /INTERNAL/.test(i.body ?? ''))).toBe(false);
    expect(detail.timeline.some((i) => i.kind === 'activity' && i.type === 'scope')).toBe(false);
    expect(detail.assignee === null || !('email' in detail.assignee)).toBe(true);
  });

  it('a customer reply on a ticket awaiting the customer sends it back to the service desk and resumes the SLA', async () => {
    const pendingId = await withSystem((tx) => optionId(tx, 'ticket_status', 'pending_customer'));
    // A wait needs a reason; for a customer wait it is posted as a reply the customer reads.
    await expect(asAdmin((ctx) => changeStatus(ctx, ids.ticketA, { statusId: pendingId }))).rejects.toThrow(/reason is required/);
    await asAdmin((ctx) => changeStatus(ctx, ids.ticketA, { statusId: pendingId, pendingReason: 'Please send the serial number of the switch.' }));
    const paused = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, ids.ticketA)));
    expect(paused.length).toBeGreaterThan(0);
    // Only the resolution and restoration clocks stop; the first-answer clocks keep running.
    expect(paused.filter((r) => r.metric === 'resolution' || r.metric === 'restoration').every((r) => r.state === 'paused')).toBe(true);
    expect(paused.filter((r) => r.metric === 'response' || r.metric === 'acknowledgement').every((r) => r.state !== 'paused')).toBe(true);

    // The portal shows it as waiting on the customer.
    const waiting = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, status: 'awaiting' } as Parameters<typeof portal.listPortalTickets>[1]));
    expect(waiting.items.some((t) => t.id === ids.ticketA && t.awaitingCustomer)).toBe(true);
    expect(waiting.counts.awaiting).toBeGreaterThanOrEqual(1);

    // An engineer's own comment does not end the wait; the customer's reply does.
    await asAdmin((ctx) => addComment(ctx, ids.ticketA, { kind: 'comment', body: 'Still waiting for the serial number.' }));
    let detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.status?.key).toBe('pending_customer');
    // The customer reads the wait in their own words, with the reason because it was shown to them, and nothing else.
    expect(detail.pending).toEqual({ waitingOn: 'customer', waitingOnLabel: 'We need something from you', reason: 'Please send the serial number of the switch.', expectedAt: null });

    await asA((ctx) => portal.commentOnTicket(ctx, ids.ticketA, 'The serial number is SN-12345.'));
    detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.status?.key).toBe('in_progress');
    expect(detail.timeline.some((i) => i.kind === 'activity' && /Customer replied/.test(i.summary ?? ''))).toBe(true);
    const resumed = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, ids.ticketA)));
    expect(resumed.every((r) => r.state !== 'paused' && r.pausedAt === null)).toBe(true);
    const after = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, status: 'awaiting' } as Parameters<typeof portal.listPortalTickets>[1]));
    expect(after.items.some((t) => t.id === ids.ticketA)).toBe(false);
    const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action }).from(schema.auditLog).where(and(eq(schema.auditLog.entityId, ids.ticketA), eq(schema.auditLog.action, 'ticket.customer_reply'))));
    expect(audits.length).toBeGreaterThanOrEqual(1);

    // A further customer comment on a ticket that is already in progress changes nothing.
    await asA((ctx) => portal.commentOnTicket(ctx, ids.ticketA, 'Thanks.'));
    detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.status?.key).toBe('in_progress');
    expect(detail.pending).toBeNull();
  });

  it('a supplier wait whose reason stays with the desk reaches the customer without the reason; an internal hold shows the customer no wait', async () => {
    const vendorId = await withSystem((tx) => optionId(tx, 'ticket_status', 'pending_vendor'));
    const holdId = await withSystem((tx) => optionId(tx, 'ticket_status', 'on_hold'));
    const inProgressId = await withSystem((tx) => optionId(tx, 'ticket_status', 'in_progress'));
    const secret = `ISP case 4411, their engineer is late ${suffix}`;
    await asAdmin((ctx) => changeStatus(ctx, ids.ticketA, { statusId: vendorId, pendingReason: secret, tellCustomer: false, pendingReference: 'ISP-4411', expectedAt: new Date('2030-01-15T00:00:00Z') }));
    let detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.status?.key).toBe('pending_vendor');
    expect(detail.pending).toEqual({ waitingOn: 'vendor', waitingOnLabel: 'Waiting on a supplier or third party', reason: null, expectedAt: new Date('2030-01-15T00:00:00Z') });
    expect(Object.keys(detail.pending!).sort()).toEqual(['expectedAt', 'reason', 'waitingOn', 'waitingOnLabel']);
    // The conversation never carries the hidden reason or the reference; the customer row names the wait and the date.
    const text = JSON.stringify(detail.timeline);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('ISP-4411');
    expect(detail.timeline.some((i) => i.kind === 'activity' && i.type === 'pending' && /Waiting on a supplier or third party · expected 15 Jan 2030/.test(i.summary ?? ''))).toBe(true);
    // A customer comment does not end a supplier wait.
    await asA((ctx) => portal.commentOnTicket(ctx, ids.ticketA, 'Any news from the supplier?'));
    detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.status?.key).toBe('pending_vendor');

    // An internal hold: the customer's pending block is null and nothing about the hold reaches the conversation; on the portal list row and the
    // detail the ticket reads as the type's working status (In Progress), while the staff record keeps On Hold.
    await asAdmin((ctx) => changeStatus(ctx, ids.ticketA, { statusId: holdId, pendingReason: 'Waiting for the storage team', waitingOn: 'internal' }));
    detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.pending).toBeNull();
    expect(detail.status?.key).toBe('in_progress');
    expect(detail.status?.label).toBe('In Progress');
    const held = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50 } as Parameters<typeof portal.listPortalTickets>[1]));
    const heldRow = held.items.find((t) => t.id === ids.ticketA)!;
    expect(heldRow.status.key).toBe('in_progress');
    expect([heldRow.awaitingCustomer, heldRow.waitingOn]).toEqual([false, null]);
    // The Waiting on you number counts the rows flagged as waiting on the organisation (the request awaiting its approval), never the held ticket.
    expect(held.counts.awaiting).toBe(held.items.filter((t) => t.awaitingCustomer).length);
    expect(held.items.filter((t) => t.awaitingCustomer).map((t) => t.id)).not.toContain(ids.ticketA);
    // Nothing of the hold leaves: no "internal", no "On Hold" and no reason in the whole portal payload.
    expect(JSON.stringify(detail)).not.toMatch(/On Hold|internal|storage team/);
    const [staffRow] = await withSystem((tx) => tx.select({ statusId: schema.tickets.statusId, pendingWaitingOn: schema.tickets.pendingWaitingOn }).from(schema.tickets).where(eq(schema.tickets.id, ids.ticketA)));
    expect([staffRow.statusId, staffRow.pendingWaitingOn]).toEqual([holdId, 'internal']);
    expect(JSON.stringify(detail.timeline)).not.toContain('storage team');
    expect(detail.timeline.some((i) => i.kind === 'activity' && i.type === 'status' && /On Hold/.test(i.summary ?? ''))).toBe(false);
    await asAdmin((ctx) => changeStatus(ctx, ids.ticketA, { statusId: inProgressId }));
    detail = await asA((ctx) => portal.getPortalTicket(ctx, ids.ticketA));
    expect(detail.status?.key).toBe('in_progress');
  });

  it('lists the pending approval for the customer administrator and approves it', async () => {
    const list = await asA((ctx) => portal.listPortalApprovals(ctx));
    const pending = list.items.find((a) => a.ticket.id === ids.approvalTicket);
    expect(pending).toBeTruthy();
    expect(pending!.status).toBe('pending');
    // The inbox row and the ticket's approvals carry what needs approving, by when and who asked (the catalog item's approval, due by the default).
    expect(pending!.purpose).toBe(`Approval for Approved request ${suffix}`);
    expect(pending!.dueAt).toBeInstanceOf(Date);
    expect(pending!.requestedByName).toBe(admin.name);
    const before = await asA((ctx) => portal.getPortalTicket(ctx, ids.approvalTicket));
    expect(before.approvals.find((a) => a.id === pending!.id)).toMatchObject({ purpose: `Approval for Approved request ${suffix}`, requestedByName: admin.name });
    expect(before.approvals.find((a) => a.id === pending!.id)?.dueAt).toBeInstanceOf(Date);
    expect(before.pending).toMatchObject({ waitingOn: 'customer', waitingOnLabel: 'Your approval is needed', reason: `Approval for Approved request ${suffix}` });
    // The customer_user of B holds no portal:approve.
    await expect(asB((ctx) => portal.listPortalApprovals(ctx))).rejects.toThrow(/portal:approve/);
    const res = await asA((ctx) => portal.decidePortalApproval(ctx, ids.approvalTicket, pending!.id, 'approved', 'Looks fine'));
    expect(res.approvalStatus).toBe('approved');
    expect(res.items.find((a) => a.id === pending!.id)?.status).toBe('approved');
    const after = await asA((ctx) => portal.getPortalTicket(ctx, ids.approvalTicket));
    expect(after.approvalStatus).toBe('approved');
    expect(after.pendingForMe).toEqual([]);
    // The decision note is on the timeline and the ticket is back with the desk; the wait is over.
    expect(after.timeline.some((i) => i.kind === 'activity' && /approved by .*: Looks fine/.test(i.summary ?? ''))).toBe(true);
    expect(after.status?.key).toBe('in_fulfilment');
    expect(after.pending).toBeNull();
  });

  it('returns the services view with the customer\'s contract, scope, SLA targets and entitlements', async () => {
    const view = await asA((ctx) => portal.portalServices(ctx));
    const contract = view.contracts.find((c) => c.id === ids.contract)!;
    expect(contract).toBeTruthy();
    expect(contract.services.map((s) => s.id)).toEqual([ids.service]);
    expect(contract.scopeGroups.flatMap((g) => g.items.map((i) => i.classification)).sort()).toEqual(['in_scope', 'in_scope', 'out_of_scope', 'out_of_scope']);
    expect(contract.slaPolicy?.targets.length).toBeGreaterThan(0);
    expect(contract.escalationMatrix[0]).toMatchObject({ level: 1, name: 'Service Desk' });
    expect(Object.keys(contract)).not.toContain('value');
    expect(view.entitlements.map((e) => e.name)).toEqual(['Site visits']);
    expect(view.entitlements[0].utilization.quantity).toBe(4);
    const viewB = await asB((ctx) => portal.portalServices(ctx));
    expect(viewB.contracts).toEqual([]);
  });

  it('manages portal users within the customer only', async () => {
    const created = await asA((ctx) => portal.createPortalUser(ctx, { email: `invited.${suffix}@example.test`, name: 'Invited User', role: 'customer_user' }));
    expect(created.user.role).toBe('customer_user');
    expect(created.temporaryPassword).toBeTruthy();
    const [row] = await withSystem((tx) => tx.select({ customerId: schema.users.customerId, userType: schema.users.userType }).from(schema.users).where(eq(schema.users.id, created.user.id)));
    expect(row.customerId).toBe(ids.customerA);
    expect(row.userType).toBe('customer');
    const roles = await withSystem((tx) => tx.select({ customerId: schema.userRoles.customerId }).from(schema.userRoles).where(eq(schema.userRoles.userId, created.user.id)));
    expect(roles.map((r) => r.customerId)).toEqual([ids.customerA]);

    await expect(asA((ctx) => portal.createPortalUser(ctx, { email: `msp.${suffix}@example.test`, name: 'Sneaky', role: 'admin' as never }))).rejects.toThrow(/customer_user or customer_admin/);

    const list = await asA((ctx) => portal.listPortalUsers(ctx, { page: 1, pageSize: 50 }));
    const listed = list.items.map((u) => u.id);
    expect(listed).toContain(ids.userA);
    // the WhatsApp state travels with every row (verified number and the chat flag), never the preferences themselves
    for (const u of list.items) {
      expect(typeof u.assistantOn).toBe('boolean');
      expect(u).toHaveProperty('whatsappVerifiedAt');
      expect(u).not.toHaveProperty('preferences');
    }
    expect(listed).toContain(created.user.id);
    expect(listed).not.toContain(ids.userB);
    expect(listed).not.toContain(admin.id);

    const updated = await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_admin', title: 'Lead' }));
    expect(updated.role).toBe('customer_admin');
    expect(updated.title).toBe('Lead');
    expect(updated.canApprove).toBe(true);
    await expect(asA((ctx) => portal.updatePortalUser(ctx, ids.userB, { name: 'Hacked' }))).rejects.toThrow(/not found/i);
    await expect(asA((ctx) => portal.updatePortalUser(ctx, ids.userA, { role: 'customer_user' }))).rejects.toThrow(/own role/);
    const reset = await asA((ctx) => portal.resetPortalUserPassword(ctx, created.user.id));
    expect(reset.temporaryPassword).toBeTruthy();
    await expect(asB((ctx) => portal.listPortalUsers(ctx, { page: 1, pageSize: 50 }))).rejects.toThrow(/portal:manage_users/);
  });

  it('gives and takes the approval right as one full role list, keeps it through a role edit, ignores it on an administrator and fences the write', async () => {
    const rolesOf = (userId: string) => withSystem(async (tx) => (await tx.select({ key: schema.roles.key, customerId: schema.userRoles.customerId }).from(schema.userRoles).innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId)).where(eq(schema.userRoles.userId, userId))).sort((x, y) => x.key.localeCompare(y.key)));
    // Created with the right: the base role and the approver role, both scoped to the organisation; the inbox shows the pending step.
    const created = await asA((ctx) => portal.createPortalUser(ctx, { email: `approver.${suffix}@example.test`, name: 'Carla Approver', role: 'customer_user', canApprove: true }));
    expect(created.user).toMatchObject({ role: 'customer_user', canApprove: true });
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_approver', customerId: ids.customerA }, { key: 'customer_user', customerId: ids.customerA }]);
    const listed = (await asA((ctx) => portal.listPortalUsers(ctx, { page: 1, pageSize: 50 }))).items.find((u) => u.id === created.user.id)!;
    expect(listed.canApprove).toBe(true);
    const approvalTicket = await asAdmin((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customerA, title: `A second request needing approval ${suffix}`, requesterContactId: ids.contactA, catalogItemId: ids.catalogApproval, formData: { details: 'Approval needed for the test request' } }));
    createdTickets.push(approvalTicket.id);
    invalidatePrincipal(created.user.id);
    const approver = (await loadPrincipal(created.user.id))!;
    const meta = { requestId: `portal-test-${suffix}` };
    const asApprover = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(approver, meta, fn);
    const mine = await asApprover((ctx) => portal.getPortalTicket(ctx, approvalTicket.id));
    expect(mine.pendingForMe.length).toBe(1);
    expect(mine.pending?.waitingOnLabel).toBe('Your approval is needed');
    expect((await asApprover((ctx) => portal.listPortalApprovals(ctx))).items.some((a) => a.ticket.id === approvalTicket.id)).toBe(true);

    // A role edit that says nothing about the right keeps it (one full list, never the base role alone).
    const edited = await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { title: 'Senior', role: 'customer_user' }));
    expect(edited).toMatchObject({ title: 'Senior', role: 'customer_user', canApprove: true });
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_approver', customerId: ids.customerA }, { key: 'customer_user', customerId: ids.customerA }]);

    // Toggled off: the one row goes; the step is no longer theirs.
    const off = await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { canApprove: false }));
    expect(off.canApprove).toBe(false);
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_user', customerId: ids.customerA }]);
    invalidatePrincipal(created.user.id);
    const plain = (await loadPrincipal(created.user.id))!;
    await expect(runAs(plain, meta, (ctx) => portal.listPortalApprovals(ctx))).rejects.toThrow(/portal:approve/);
    expect((await runAs(plain, meta, (ctx) => portal.getPortalTicket(ctx, approvalTicket.id))).pendingForMe).toEqual([]);

    // Toggled on again without touching the role; then made an administrator: the right comes from the role and the flag is a no-op either way.
    expect((await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { canApprove: true }))).canApprove).toBe(true);
    const admin2 = await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_admin' }));
    expect(admin2).toMatchObject({ role: 'customer_admin', canApprove: true });
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_admin', customerId: ids.customerA }]);
    expect((await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { canApprove: false }))).canApprove).toBe(true);
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_admin', customerId: ids.customerA }]);
    // Demoted by role alone: the right they held as an administrator is kept as the approver role; demoted with the switch off, it goes; promoted again, one row.
    expect(await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_user' }))).toMatchObject({ role: 'customer_user', canApprove: true });
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_approver', customerId: ids.customerA }, { key: 'customer_user', customerId: ids.customerA }]);
    expect(await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_admin' }))).toMatchObject({ role: 'customer_admin', canApprove: true });
    expect(await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_user', canApprove: false }))).toMatchObject({ role: 'customer_user', canApprove: false });
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_user', customerId: ids.customerA }]);
    expect(await rolesOf((await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_admin' }))).id)).toEqual([{ key: 'customer_admin', customerId: ids.customerA }]);
    // A user without a portal role (staff gave the approver role alone) is not silently given one by a switch.
    const [adminRole] = await withSystem((tx) => tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_admin')).limit(1));
    const [approverRole] = await withSystem((tx) => tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_approver')).limit(1));
    await withSystem((tx) => tx.update(schema.userRoles).set({ roleId: approverRole!.id }).where(eq(schema.userRoles.userId, created.user.id)));
    await expect(asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { canApprove: false }))).rejects.toThrow(/no portal role/);
    expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_approver', customerId: ids.customerA }]);
    expect(await rolesOf((await asA((ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_admin' }))).id)).toEqual([{ key: 'customer_admin', customerId: ids.customerA }]);
    const adminCreated = await asA((ctx) => portal.createPortalUser(ctx, { email: `admin2.${suffix}@example.test`, name: 'Dana Admin', role: 'customer_admin', canApprove: true }));
    expect(await rolesOf(adminCreated.user.id)).toEqual([{ key: 'customer_admin', customerId: ids.customerA }]);

    // Refused on oneself; B's administrator does not find A's user whatever the patch.
    await expect(asA((ctx) => portal.updatePortalUser(ctx, ids.userA, { canApprove: false }))).rejects.toThrow(/own role/);
    invalidatePrincipal(ids.userB);
    await withSystem((tx) => tx.update(schema.userRoles).set({ roleId: adminRole!.id }).where(eq(schema.userRoles.userId, ids.userB)));
    try {
      const adminB = (await loadPrincipal(ids.userB))!;
      expect(adminB.customerPermissions.get(ids.customerB)?.has('portal:manage_users')).toBe(true);
      await expect(runAs(adminB, meta, (ctx) => portal.updatePortalUser(ctx, created.user.id, { canApprove: true }))).rejects.toThrow(/not found/i);
      await expect(runAs(adminB, meta, (ctx) => portal.updatePortalUser(ctx, created.user.id, { role: 'customer_user', canApprove: false }))).rejects.toThrow(/not found/i);
      expect(await rolesOf(created.user.id)).toEqual([{ key: 'customer_admin', customerId: ids.customerA }]);
    } finally {
      const [userRole] = await withSystem((tx) => tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_user')).limit(1));
      await withSystem((tx) => tx.update(schema.userRoles).set({ roleId: userRole!.id }).where(eq(schema.userRoles.userId, ids.userB)));
      invalidatePrincipal(ids.userB);
      // The case's own open request goes: the list-vocabulary cases below count A's tickets.
      await withSystem((tx) => tx.delete(schema.tickets).where(eq(schema.tickets.id, approvalTicket.id)));
    }
  });

  it('shows maintenance rows of the own customer only and lets the customer acknowledge a completed visit', async () => {
    const view = await asA((ctx) => portal.portalMaintenance(ctx, { pastDays: 90, futureDays: 90 }));
    const allVisits = [...view.upcoming.visits, ...view.past.visits];
    expect(allVisits.map((v) => v.id)).toEqual([ids.visitA]);
    expect([...view.upcoming.occurrences, ...view.past.occurrences].map((o) => o.programName)).toEqual(['A switch PM']);
    const done = view.past.visits.find((v) => v.id === ids.visitA)!;
    expect(done.canAcknowledge).toBe(true);
    expect(done.workSummary).toBe('All good');
    const viewB = await asB((ctx) => portal.portalMaintenance(ctx, { pastDays: 90, futureDays: 90 }));
    expect([...viewB.upcoming.visits, ...viewB.past.visits].map((v) => v.id)).toEqual([ids.visitB]);
    // The navigator's visits badge is the length of the upcoming-visits list it opens (one predicate): A's visit is completed, B's is scheduled ahead.
    expect(view.upcoming.visits).toEqual([]);
    expect(viewB.upcoming.visits.map((v) => v.id)).toEqual([ids.visitB]);
    expect((await asA((ctx) => portal.me(ctx))).counts.upcomingVisits).toBe(view.upcoming.visits.length);
    expect((await asB((ctx) => portal.me(ctx))).counts.upcomingVisits).toBe(viewB.upcoming.visits.length);
    expect((await asB((ctx) => portal.me(ctx))).counts.upcomingVisits).toBe(1);
    await expect(asB((ctx) => portal.acknowledgePortalVisit(ctx, ids.visitA, { name: 'Bob' }))).rejects.toThrow(/not found/i);
    const ack = await asA((ctx) => portal.acknowledgePortalVisit(ctx, ids.visitA, { name: 'Alice Admin', title: 'IT Manager', rating: 5 }));
    expect(ack.acknowledged).toBe(true);
    const [row] = await withSystem((tx) => tx.select({ ackName: schema.fieldVisits.customerAckName, rating: schema.fieldVisits.customerRating }).from(schema.fieldVisits).where(eq(schema.fieldVisits.id, ids.visitA)));
    expect(row.ackName).toBe('Alice Admin');
    expect(row.rating).toBe(5);
  });

  it('lets an MSP administrator preview a customer portal read-only but never act in it', async () => {
    const me = await asAdmin((ctx) => portal.me(ctx, ids.customerA));
    expect(me.preview).toBe(true);
    expect(me.customer.id).toBe(ids.customerA);
    await expect(asAdmin((ctx) => portal.me(ctx))).rejects.toThrow(/customerId is required/);
    await expect(asAdmin((ctx) => portal.commentOnTicket(ctx, ids.ticketA, 'nope'))).rejects.toThrow(/only available to customer users/);
  });
});

/**
 * The portal list on the staff vocabulary: the explicit keys and the chip
 * aliases resolve to the same predicates, the stats endpoint's tiles and chips
 * never move each other, scope keys move them, staff-only keys are stripped,
 * and the organisation's "open" and "to rate" numbers are the same in the
 * navigator, on the list and on GET /portal/surveys.
 */
describe('portal ticket list vocabulary', () => {
  let pendingCustomerId = '';
  let resolved = '';
  let reopened = '';
  const stats = (q: Parameters<typeof portal.portalTicketStats>[1]) => asA((ctx) => portal.portalTicketStats(ctx, q));
  const count = (q: Parameters<typeof portal.countPortalTickets>[1]) => asA((ctx) => portal.countPortalTickets(ctx, q));
  const tiles = (x: Awaited<ReturnType<typeof portal.portalTicketStats>>) => ({ open: x.open, awaiting: x.awaiting, breached: x.breached, atRisk: x.atRisk, toRate: x.toRate, resolved: x.resolved, closed: x.closed, all: x.all, byStatusCategory: x.byStatusCategory, byType: x.byType, allTypes: x.allTypes });

  beforeAll(async () => {
    // Customer A so far: the incident (in progress), the approved request, "Portal raised" and "Portal request" (both raised by Alice). Add a resolved
    // ticket with a live survey, a ticket reopened behind the hook with its survey still live, a breached clock and a ticket waiting on the customer.
    await asAdmin(async (ctx) => {
      const r = await createTicket(ctx, { type: 'incident', customerId: ids.customerA, title: `A resolved to rate ${suffix}`, description: 'done: the VPN is back after the firewall restart', categoryId: ids.vpnCategory, impactId: ids.impactHigh, urgencyId: ids.urgencyHigh, requesterContactId: ids.contactA });
      const x = await createTicket(ctx, { type: 'incident', customerId: ids.customerA, title: `A reopened with a live survey ${suffix}`, description: 'not done: the VPN dropped again after the restart', categoryId: ids.vpnCategory, impactId: ids.impactHigh, urgencyId: ids.urgencyHigh, requesterContactId: ids.contactA });
      createdTickets.push(r.id, x.id);
      resolved = r.id;
      reopened = x.id;
      // Resolved as the per-state rules ask: an engineer and a resolution code with the notes.
      const fixed = await optionId(ctx.tx, 'resolution_code', 'fixed');
      for (const id of [r.id, x.id]) await assignTicket(ctx, id, { assigneeId: ctx.user.id });
      await resolveTicket(ctx, r.id, { resolutionCodeId: fixed, resolutionNotes: 'Fixed' });
      await resolveTicket(ctx, x.id, { resolutionCodeId: fixed, resolutionNotes: 'Fixed, or so we thought' });
    });
    await withSystem(async (tx) => {
      pendingCustomerId = await optionId(tx, 'ticket_status', 'pending_customer');
      await pendingSurveyOn(tx, resolved);
      await pendingSurveyOn(tx, reopened);
      await tx.update(schema.tickets).set({ statusId: await optionId(tx, 'ticket_status', 'in_progress') }).where(eq(schema.tickets.id, reopened));
      await tx.execute(sql`UPDATE ticket_slas SET state = 'breached', breached_at = now() WHERE ticket_id = ${ids.ticketA}::uuid AND metric = 'resolution'`);
      const [req] = await tx.select({ id: schema.tickets.id }).from(schema.tickets).where(and(eq(schema.tickets.customerId, ids.customerA), eq(schema.tickets.title, `Portal request ${suffix}`)));
      // The wait is the column (what `changeStatus` writes with the status); the status key alone counts nowhere.
      await tx.update(schema.tickets).set({ statusId: pendingCustomerId, pendingWaitingOn: 'customer', pendingReason: 'Please confirm the delivery address', pendingSetAt: new Date() }).where(eq(schema.tickets.id, req!.id));
    });
  });

  it('accepts the staff keys and the chip aliases, and both resolve to the same list', async () => {
    // Six tickets: five open (one of them waiting on the customer, one breached, one reopened), one resolved with a live survey.
    expect(await count({})).toBe(5);
    expect(await count({ statusCategory: 'any' })).toBe(6);
    expect(await count({ status: 'all' })).toBe(6);
    expect(await count({ status: 'open', statusCategory: 'any' })).toBe(6);
    expect(await count({ statusCategory: 'resolved' })).toBe(1);
    expect(await count({ status: 'resolved' })).toBe(1);
    expect(await count({ statusCategory: 'resolved,closed', csat: 'pending' })).toBe(1);
    expect(await count({ status: 'rate' })).toBe(1);
    expect(await count({ statusId: pendingCustomerId })).toBe(1);
    expect(await count({ status: 'awaiting' })).toBe(1);
    // One word for what waits on the organisation: the chip alias and the key are the same list.
    expect(await count({ waitingOn: 'customer' })).toBe(1);
    expect(await count({ waitingOn: 'customer', statusCategory: 'any' })).toBe(1);
    expect(await count({ slaState: 'breached' })).toBe(1);
    expect(await count({ slaState: 'at_risk,ok' })).toBe(4);
    // A resolved range counts by resolution day whatever the current status (the reopened ticket keeps its resolution time).
    expect(await count({ statusCategory: 'any', resolvedFrom: day(0), resolvedTo: day(0) })).toBe(2);
    expect(await count({ statusCategory: 'any', resolvedFrom: day(-3), resolvedTo: day(-1) })).toBe(0);
    expect(await count({ statusCategory: 'any', createdFrom: day(1) })).toBe(0);
    expect(await count({ siteId: ids.siteA })).toBe(2);
    expect(await count({ serviceId: ids.service })).toBe(3);
    expect(await count({ mine: true })).toBe(2);
    expect(await count({ type: 'request' })).toBe(2);
    expect(await count({ priority: 'p9' })).toBe(0);
    const list = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, statusCategory: 'any' }));
    expect(list.total).toBe(6);
    expect(list.counts.all).toBe(6);
    expect(Object.keys(list.items[0]!)).not.toContain('customerName');
    const toRate = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, status: 'rate' }));
    expect(toRate.items.map((t) => t.id)).toEqual([resolved]);
  });

  it('accepts waitingOn=customer alone: any other party is the desk\'s business and the route refuses it', async () => {
    expect(portalTicketStatsQuery.safeParse({ waitingOn: 'customer' }).success).toBe(true);
    for (const party of ['vendor', 'change', 'agreement', 'internal', 'customer,vendor']) expect(portalTicketStatsQuery.safeParse({ waitingOn: party }).success, party).toBe(false);
    const app = await buildApp();
    try {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `portal.a.${suffix}@example.test`, password: 'Demo@12345' } });
      expect(login.statusCode).toBe(200);
      const headers = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };
      const ok = await app.inject({ method: 'GET', url: '/api/portal/tickets?waitingOn=customer', headers });
      expect(ok.statusCode).toBe(200);
      expect((ok.json() as { total: number; items: { awaitingCustomer: boolean }[] }).total).toBe(1);
      expect((ok.json() as { items: { awaitingCustomer: boolean }[] }).items.every((t) => t.awaitingCustomer)).toBe(true);
      // The route's own schema refuses every other party (the app answers a schema refusal with 400 `validation_error`, as every route does).
      for (const url of ['/api/portal/tickets?waitingOn=vendor', '/api/portal/tickets/stats?waitingOn=vendor', '/api/portal/tickets?waitingOn=internal', '/api/portal/tickets?waitingOn=customer,vendor']) {
        const res = await app.inject({ method: 'GET', url, headers });
        expect(res.statusCode, url).toBe(400);
        expect((res.json() as { error: string }).error, url).toBe('validation_error');
      }
      // The legacy chip alias still answers through the one key.
      const alias = await app.inject({ method: 'GET', url: '/api/portal/tickets?status=awaiting', headers });
      expect((alias.json() as { total: number }).total).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('accepts the SLA outcome keys (the home\'s compliance doors), refuses the window alone, and the rows stay the portal\'s own', async () => {
    // The resolved ticket and the reopened one (reopened behind the engine, its clock still reads met) ended their resolution clocks today; ticket A carries the breached flag.
    expect(await count({ statusCategory: 'any', slaOutcome: 'met', slaEndedFrom: day(0), slaEndedTo: day(0) })).toBe(2);
    expect(await count({ statusCategory: 'any', slaOutcome: 'breached', slaEndedFrom: day(0), slaEndedTo: day(0) })).toBe(1);
    expect(await count({ statusCategory: 'any', slaOutcome: 'met', slaEndedFrom: day(-3), slaEndedTo: day(-1) })).toBe(0);
    // Without `statusCategory=any` the open categories apply: a met clock on a resolved ticket is hidden, the reopened one shows.
    expect(await count({ slaOutcome: 'met', slaEndedFrom: day(0), slaEndedTo: day(0) })).toBe(1);
    await expect(count({ statusCategory: 'any', slaEndedFrom: day(0) })).rejects.toBeInstanceOf(ValidationError);
    await expect(stats({ slaEndedTo: day(0) })).rejects.toBeInstanceOf(ValidationError);
    const s = await stats({ statusCategory: 'any', slaOutcome: 'breached', slaEndedFrom: day(0), slaEndedTo: day(0) });
    expect(s.total).toBe(1);
    expect(s.breached).toBe(1);
    const list = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, statusCategory: 'any', slaOutcome: 'breached', slaEndedFrom: day(0), slaEndedTo: day(0) }));
    expect(list.items.map((t) => t.id)).toEqual([ids.ticketA]);
    expect(Object.keys(list.items[0]!)).not.toContain('customerName');
    expect(portalTicketStatsQuery.parse({ slaOutcome: 'met', slaEndedFrom: day(0), slaEndedTo: day(0) })).toMatchObject({ slaOutcome: 'met' });
    expect(portalTicketStatsQuery.safeParse({ slaOutcome: 'late' }).success).toBe(false);
    // Another organisation reads nothing through the same door.
    expect(await asB((ctx) => portal.countPortalTickets(ctx, { statusCategory: 'any', slaOutcome: 'breached', slaEndedFrom: day(0), slaEndedTo: day(0) }))).toBe(0);
  });

  it('the stats tiles and chips never move each other; the list total follows the condition', async () => {
    const base = await stats({});
    expect(tiles(base)).toEqual({ open: 5, awaiting: 1, breached: 1, atRisk: 0, toRate: 1, resolved: 1, closed: 0, all: 6, byStatusCategory: { open: 3, new: 1, pending: 1, resolved: 1 }, byType: { incident: 3, request: 2 }, allTypes: 5 });
    expect(base.total).toBe(5);
    expect(base.series).toHaveLength(14);
    const cases: [Parameters<typeof portal.portalTicketStats>[1], number][] = [
      [{ statusCategory: 'resolved' }, 1],
      [{ status: 'resolved' }, 1],
      [{ statusId: pendingCustomerId }, 1],
      [{ status: 'awaiting' }, 1],
      [{ waitingOn: 'customer' }, 1],
      [{ statusCategory: 'resolved,closed', csat: 'pending' }, 1],
      [{ status: 'rate' }, 1],
      [{ slaState: 'breached' }, 1],
      [{ statusCategory: 'any' }, 6],
      [{ status: 'all' }, 6],
    ];
    for (const [q, total] of cases) {
      const s = await stats(q);
      expect(tiles(s), JSON.stringify(q)).toEqual(tiles(base));
      expect(s.total, JSON.stringify(q)).toBe(total);
    }
    // The tiles reproduce on the list they open.
    expect(await count({ slaState: 'breached' })).toBe(base.breached);
    expect(await count({ statusId: pendingCustomerId })).toBe(base.awaiting);
    expect(await count({ statusCategory: 'resolved,closed', csat: 'pending' })).toBe(base.toRate);
    expect(await count({ statusCategory: 'resolved' })).toBe(base.resolved);
    expect(await count({ statusCategory: 'closed,cancelled' })).toBe(base.closed);
  });

  it('scope keys (search, site, service, priority, created range, type, raised by me) move the tiles and chips with the list', async () => {
    const mine = await stats({ mine: true });
    expect([mine.open, mine.awaiting, mine.toRate, mine.all, mine.allTypes]).toEqual([2, 1, 0, 2, 2]);
    expect(mine.byType).toEqual({ incident: 1, request: 1 });
    const site = await stats({ siteId: ids.siteA });
    expect([site.open, site.breached, site.total]).toEqual([2, 1, 2]);
    const service = await stats({ serviceId: ids.service });
    expect([service.open, service.total]).toEqual([3, 3]);
    const nobody = await stats({ priorityId: '00000000-0000-0000-0000-000000000000' });
    expect([nobody.open, nobody.all, nobody.allTypes, nobody.total]).toEqual([0, 0, 0, 0]);
    const future = await stats({ createdFrom: day(1) });
    expect([future.open, future.toRate, future.total]).toEqual([0, 0, 0]);
    // The type pill keeps the tiles on its own scope while All and the per-type counts ignore it.
    const requests = await stats({ type: 'request' });
    expect([requests.open, requests.awaiting, requests.total, requests.allTypes]).toEqual([2, 1, 2, 5]);
    expect(requests.byType).toEqual({ incident: 3, request: 2 });
    expect(requests.byStatusCategory).toEqual({ open: 1, pending: 1 });
    const found = await stats({ q: `reopened with a live survey ${suffix}` });
    expect(found.open).toBe(await count({ q: `reopened with a live survey ${suffix}` }));
    expect(found.open).toBeGreaterThanOrEqual(1);
    expect(found.open).toBeLessThan(5);
  });

  it('staff-only keys from a customer user are stripped and never widen the scope; another organisation sees only its own', async () => {
    const base = await stats({});
    const smuggled = portalTicketStatsQuery.parse({ customerId: ids.customerB, assignee: 'me', assigneeId: ids.adminUser, teamId: ids.service, domain: 'soc', unassigned: 'true', isMajor: 'true', knownError: 'true', csat: 'pending' });
    expect(Object.keys(smuggled).sort()).toEqual(['csat', 'customerId']);
    const s = await stats(smuggled);
    expect(tiles(s)).toEqual(tiles(base));
    // `csat=pending` without a status key is the To rate door (the rateable categories stand in for the open default), so its list is the To rate number.
    expect(s.total).toBe(base.toRate);
    expect(await count({ csat: 'pending' })).toBe(base.toRate);
    expect(await count({ csat: 'pending' })).toBe(await count({ statusCategory: 'resolved,closed', csat: 'pending' }));
    expect(await count({ csat: 'pending' })).toBe(await count({ status: 'rate' }));
    // An unknown category, or `any` combined with one, is refused rather than served as an empty or narrowed list.
    expect(portalTicketStatsQuery.safeParse({ statusCategory: 'bogus' }).success).toBe(false);
    expect(portalTicketStatsQuery.safeParse({ statusCategory: 'any,resolved' }).success).toBe(false);
    expect(portalTicketStatsQuery.safeParse({ statusCategory: 'resolved,closed' }).success).toBe(true);
    expect(portalTicketStatsQuery.safeParse({ statusCategory: 'any' }).success).toBe(true);
    expect(await count(portalTicketStatsQuery.parse({ customerId: ids.customerB }))).toBe(5);
    await expect(Promise.resolve().then(() => portalTicketStatsQuery.parse({ csat: 'rated' }))).rejects.toThrow();
    await expect(Promise.resolve().then(() => portalTicketStatsQuery.parse({ createdFrom: 'yesterday' }))).rejects.toThrow();
    const b = await asB((ctx) => portal.portalTicketStats(ctx, { statusCategory: 'any' }));
    expect([b.open, b.all, b.toRate, b.total]).toEqual([1, 1, 0, 1]);
    expect(await asB((ctx) => portal.countPortalTickets(ctx, { statusCategory: 'any', siteId: ids.siteA }))).toBe(0);
    // An MSP administrator previewing the portal reads the same numbers for the organisation.
    const preview = await asAdmin((ctx) => portal.portalTicketStats(ctx, { customerId: ids.customerA }));
    expect(tiles(preview)).toEqual(tiles(base));
  });

  it('one "open" and one "to rate" number: the navigator, the list tiles and GET /portal/surveys agree, and a reopened ticket with a live survey counts nowhere', async () => {
    const me = await asA((ctx) => portal.me(ctx));
    const base = await stats({});
    const surveys = await asA((ctx) => pendingForPortal(ctx));
    expect(me.counts.open).toBe(base.open);
    expect(me.counts.toRate).toBe(base.toRate);
    expect(surveys.count).toBe(base.toRate);
    expect(me.counts).toMatchObject({ open: 5, awaiting: 1, resolved: 1, closed: 0, toRate: 1, all: 6 });
    expect(Object.keys(me.counts).sort()).toEqual(['all', 'awaiting', 'closed', 'open', 'pendingApprovals', 'resolved', 'toRate', 'upcomingVisits']);
    expect(surveys.items.map((i) => i.ticketId)).toEqual([resolved]);
    expect(await count({ status: 'rate' })).toBe(1);
    const toRateRows = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, statusCategory: 'resolved,closed', csat: 'pending' }));
    expect(toRateRows.items.map((t) => t.id)).not.toContain(reopened);
    // Once the reopened ticket ends again its live survey is "to rate" everywhere at once.
    await withSystem(async (tx) => {
      await tx.update(schema.tickets).set({ statusId: await optionId(tx, 'ticket_status', 'resolved') }).where(eq(schema.tickets.id, reopened));
    });
    const after = await stats({});
    expect(after.toRate).toBe(2);
    expect((await asA((ctx) => portal.me(ctx))).counts.toRate).toBe(2);
    expect((await asA((ctx) => pendingForPortal(ctx))).count).toBe(2);
    expect(await count({ statusCategory: 'resolved,closed', csat: 'pending' })).toBe(2);
  });
});

describe('the request catalog in the portal (the loaded defaults)', () => {
  /** The master's "Create M365 User" (F2, approval) and "Create DNS Record" (F2, no approval, no form of its own), and an F1 password reset without approval. */
  const m365 = REQUEST_ITEMS.find((r) => r.name === 'Create M365 User')!;
  const dns = REQUEST_ITEMS.find((r) => r.key === 's_0140')!;
  const reset = REQUEST_ITEMS.find((r) => r.class === 'f1' && !r.approval && r.portalVisible && r.formKind === 'password_reset')!;
  const itemByKey = async (key: string) => (await withSystem((tx) => tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.key, key))))[0]!;

  it('every item carries its root and sub labels, its class label and the target for the organisation; internal items never appear', async () => {
    const res = await asA((ctx) => portal.portalCatalog(ctx));
    expect(res.items.length).toBeGreaterThan(400);
    const m = res.items.find((i) => i.key === m365.key)!;
    expect(m).toBeDefined();
    expect(m.rootLabel).toBe('Microsoft 365');
    expect(m.subLabel).toBe(m365.description.split(' › ')[1]);
    expect(m.description).toBe(m365.description);
    expect(m.requiresApproval).toBe(true);
    expect(m.fulfilmentClassLabel).toBe('F2 · 2 business days');
    // Customer A's contract runs the default Standard 9x5 policy: 2 business days of 540 minutes.
    expect(m.fulfilmentTarget).toMatchObject({ classKey: 'f2', minutes: 1080, calendarTime: false, label: '2 bd', words: '2 business days' });
    expect(m.hasOwnForm).toBe(true);
    expect(m.formFieldCount).toBe(4);
    expect('formSchema' in m).toBe(false);
    // The form travels with the picked item, not with the list.
    const picked = await asA((ctx) => portal.portalCatalogItem(ctx, m.id));
    expect(picked.formSchema.map((f) => f.key)).toEqual(['fullName', 'email', 'roleOrLicence', 'startDate']);
    expect(picked.fulfilmentTarget).toEqual(m.fulfilmentTarget);
    // A form-less item asks the implicit Details field.
    const d = res.items.find((i) => i.key === dns.key)!;
    expect(d.rootLabel).toBe('Server');
    expect(d.subLabel).toBe('DNS & DHCP');
    expect(d.hasOwnForm).toBe(false);
    expect(d.formFieldCount).toBe(1);
    expect((await asA((ctx) => portal.portalCatalogItem(ctx, d.id))).formSchema).toEqual([expect.objectContaining({ key: 'details', label: 'Details', type: 'textarea', required: true })]);
    // A hidden item is not found through the item route either; a staff preview of the organisation reads the same card.
    const hiddenRow = (await withSystem((tx) => tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.portalVisible, false)).limit(1)))[0]!;
    await expect(asA((ctx) => portal.portalCatalogItem(ctx, hiddenRow.id))).rejects.toThrow(/not found/i);
    expect((await asAdmin((ctx) => portal.portalCatalogItem(ctx, m.id, ids.customerA))).formFieldCount).toBe(4);
    // The N16 internal items (ITSM Administration, Distributor Portal, Customer Lifecycle) are not in the portal's catalog.
    const hidden = REQUEST_ITEMS.filter((r) => !r.portalVisible).map((r) => r.key);
    expect(hidden.length).toBeGreaterThan(0);
    expect(res.items.filter((i) => hidden.includes(i.key))).toEqual([]);
    expect(res.items.some((i) => /ITSM Administration/.test(i.description ?? ''))).toBe(false);
    // Every visible item has a path and a target; the response stays within the page budget.
    for (const i of res.items.filter((x) => REQUEST_ITEMS.some((r) => r.key === x.key))) {
      expect(i.rootLabel, i.key).toBeTruthy();
      expect(i.subLabel, i.key).toBeTruthy();
      expect(i.fulfilmentTarget, i.key).not.toBeNull();
    }
    expect(Buffer.byteLength(JSON.stringify(res), 'utf8')).toBeLessThan(400 * 1024);
  });

  it('a portal request on an F1 item starts the 240-minute resolution clock, routed to the item\'s team', async () => {
    const item = await itemByKey(reset.key);
    const t = await asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `${reset.name} ${suffix}`, catalogItemId: item.id, formData: { account: 'vpn.user', contact: 'ext 4411' } }));
    createdTickets.push(t.id);
    const rows = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, t.id)));
    const resolution = rows.find((r) => r.metric === 'resolution')!;
    expect(resolution.targetMinutes).toBe(240);
    expect(t.fulfilment).toMatchObject({ classKey: 'f1' });
    expect(t.form).toEqual([expect.objectContaining({ key: 'account', value: 'vpn.user' }), expect.objectContaining({ key: 'contact', value: 'ext 4411' })]);
    // An item with a form of its own has no Details field, so the description stays what the requester typed: nothing here.
    expect(t.description).toBeNull();
    const [row] = await withSystem((tx) => tx.select({ team: schema.tickets.assignedTeamId, cat: schema.tickets.categoryId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
    expect(row.team).toBe(item.teamId);
    expect(row.cat).toBe(item.ticketCategoryId);
  });

  it('a form-less item is refused without Details and accepted with it, on the portal and on the staff form', async () => {
    const item = await itemByKey(dns.key);
    await expect(asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `DNS without details ${suffix}`, catalogItemId: item.id, formData: {} }))).rejects.toThrow(/Details/);
    await expect(asAdmin((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customerA, title: `DNS without details ${suffix}`, catalogItemId: item.id, formData: {}, requesterContactId: ids.contactA }))).rejects.toThrow(/Details/);
    const t = await asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `DNS record ${suffix}`, catalogItemId: item.id, formData: { details: 'A record intranet.example.test -> 10.0.0.5' } }));
    createdTickets.push(t.id);
    expect(t.form).toEqual([{ key: 'details', label: 'Details', type: 'textarea', value: 'A record intranet.example.test -> 10.0.0.5' }]);
    // The Details text is the request's description too (the notification, the ticket record and triage read it); a description given explicitly wins.
    expect(t.description).toBe('A record intranet.example.test -> 10.0.0.5');
    const staff = await asAdmin((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customerA, title: `DNS record by staff ${suffix}`, catalogItemId: item.id, formData: { details: 'CNAME' }, requesterContactId: ids.contactA }));
    createdTickets.push(staff.id);
    expect(staff.formData).toEqual({ details: 'CNAME' });
    expect(staff.description).toBe('CNAME');
    const given = await asAdmin((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customerA, title: `DNS record with notes ${suffix}`, description: 'Engineer notes', catalogItemId: item.id, formData: { details: 'CNAME' }, requesterContactId: ids.contactA }));
    createdTickets.push(given.id);
    expect(given.description).toBe('Engineer notes');
  });

  it('frequentItemIds names the organisation\'s most-requested visible items of the last 90 days, most requested first', async () => {
    const dnsItem = await itemByKey(dns.key);
    const res = await asA((ctx) => portal.portalCatalog(ctx));
    // Three DNS requests above (two portal, one staff) against one or two on the test's own items.
    expect(res.frequentItemIds[0]).toBe(dnsItem.id);
    expect(res.frequentItemIds).toContain(ids.catalogPlain);
    expect(res.frequentItemIds.length).toBeLessThanOrEqual(portal.FREQUENT_ITEMS_LIMIT);
    for (const id of res.frequentItemIds) expect(res.items.some((i) => i.id === id), id).toBe(true);
    // Another organisation has none of these requests.
    expect((await asB((ctx) => portal.portalCatalog(ctx))).frequentItemIds).toEqual([]);
  });
});


// ---------------------------------------------------------------- the portal issue form (commit 2 of the UX batch)

describe('the portal issue form', () => {
  const missingOf = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      return (err as ValidationError & { details?: { missing?: string[] } }).details?.missing ?? [];
    }
    throw new Error('expected a refusal');
  };
  const full = () => ({ type: 'incident' as const, title: `Issue ${suffix}`, description: 'The VPN drops every ten minutes since this morning; reconnecting does not help', categoryId: ids.vpnCategory, impactId: ids.impactHigh, urgencyId: ids.urgencyHigh, siteId: ids.siteA });

  it('(a) lists every customer-safe incident area, covered roots first, annotated by the scope items on the node or an ancestor, in the customer\'s words', async () => {
    const res = await asA((ctx) => portal.portalClassificationFor(ctx, { type: 'incident' }));
    expect(res.source).toBe('scope');
    const keys = res.roots.map((r) => r.key);
    expect(keys).not.toContain('legacy');
    expect(keys).not.toContain('amc_field');
    expect(keys).toEqual(expect.arrayContaining(['network', 'managed_hosting', 'microsoft_365', 'security_soc', 'end_user_computing']));
    // Every root listed has at least one incident category; nothing inactive; no " Incident" suffix in the customer's words.
    for (const r of res.roots) {
      expect(r.categories.length).toBeGreaterThan(0);
      for (const c of r.categories) expect(c.customerLabel).not.toMatch(/\sIncident$/);
    }
    const network = res.roots.find((r) => r.key === 'network')!;
    expect(res.roots[0]!.key).toBe('network');
    expect(network).toMatchObject({ covered: true, note: `Network incidents ${suffix}`, customerLabel: 'Network, Wi-Fi & VPN' });
    expect(network.categories.map((c) => c.key)).not.toContain('network__dns_incident');
    expect(network.categories.find((c) => c.key === 'network__vpn_incident')).toMatchObject({ covered: true, note: `Network incidents ${suffix}`, customerLabel: 'VPN' });
    expect(network.categories.find((c) => c.key === 'network__internet_isp_incident')).toMatchObject({ covered: false, note: `Third-party ISP escalation ${suffix}`, customerLabel: 'Internet / ISP line' });
    const hosting = res.roots.find((r) => r.key === 'managed_hosting')!;
    expect(hosting).toMatchObject({ covered: null, note: null, customerLabel: 'Servers & hosting' });
    expect(hosting.categories.find((c) => c.key === 'managed_hosting__iis_incident')?.customerLabel).toBe('Web server (Windows)');
    expect(res.roots.find((r) => r.key === 'microsoft_365')?.customerLabel).toBe('Email & Microsoft 365');
    // The rule where no override is seeded: the label without " Incident".
    expect(res.roots.find((r) => r.key === 'azure_cloud')?.categories.find((c) => c.key === 'azure_cloud__azure_compute_incident')?.customerLabel).toBe('Azure Compute');
    // A root whose categories all apply to requests is not offered; it appears once an incident category exists under it.
    expect(keys).not.toContain(`ux2_root_${suffix}`);
    await withSystem(async (tx) => {
      const [c] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: `ux2_inc_${suffix}`, label: `Incident catalog ${suffix}`, parentId: ids.tmpRoot, domain: 'general', appliesTo: ['incident', 'problem'], sortOrder: 20, isActive: true }).returning();
      ids.tmpIncidentCategory = c.id;
    });
    const again = await asA((ctx) => portal.portalClassificationFor(ctx, { type: 'incident' }));
    expect(again.roots.map((r) => r.key)).toContain(`ux2_root_${suffix}`);
    // A customer without a contract gets the same areas, none covered, and the list says it came from no scope item.
    const resB = await asB((ctx) => portal.portalClassificationFor(ctx, { type: 'incident' }));
    expect(resB.source).toBe('all');
    expect(resB.roots.map((r) => r.key).sort()).toEqual(again.roots.map((r) => r.key).sort());
    expect(resB.roots.every((r) => r.covered === null && r.categories.every((c) => c.covered === null))).toBe(true);
    // `show_out_of_scope` off hides the excluded catalog instead of annotating it.
    await withSetting('portal.issue_form.show_out_of_scope', false, async () => {
      const hidden = await asA((ctx) => portal.portalClassificationFor(ctx, { type: 'incident' }));
      expect(hidden.roots.find((r) => r.key === 'network')!.categories.map((c) => c.key)).not.toContain('network__internet_isp_incident');
    });
  });

  it('(a) on the demo, ABC Manufacturing lists Servers & hosting and Email & Microsoft 365 although no scope item names them, and Apex Retail gets a non-empty list', async () => {
    const demo = await withSystem((tx) => tx.select({ id: schema.customers.id, code: schema.customers.code }).from(schema.customers).where(inArray(schema.customers.code, ['ABC', 'APEX'])));
    const abc = demo.find((c) => c.code === 'ABC');
    const apex = demo.find((c) => c.code === 'APEX');
    if (!abc || !apex) return; // not a demo-seeded database: the demo assertions have nothing to read
    const res = await asAdmin((ctx) => portal.portalClassificationFor(ctx, { customerId: abc.id, type: 'incident' }));
    const labels = res.roots.map((r) => r.customerLabel);
    expect(labels).toEqual(expect.arrayContaining(['Servers & hosting', 'Email & Microsoft 365', 'Network, Wi-Fi & VPN', 'Monitoring alerts', 'Security']));
    expect(res.roots.find((r) => r.key === 'network')?.covered).toBe(true);
    expect(res.roots.find((r) => r.key === 'monitoring_tooling')?.covered).toBe(true);
    expect(res.roots.find((r) => r.key === 'security_soc')?.covered).toBe(null);
    expect(res.roots.find((r) => r.key === 'network')?.categories.find((c) => c.key === 'network__internet_isp_incident')?.covered).toBe(false);
    const apx = await asAdmin((ctx) => portal.portalClassificationFor(ctx, { customerId: apex.id, type: 'incident' }));
    expect(apx.roots.length).toBeGreaterThan(5);
  });

  it('(b) refuses a missing area, details, impact or urgency under the default settings with the customer labels, and accepts when the settings are relaxed', async () => {
    expect(await missingOf(() => asA((ctx) => portal.createPortalTicket(ctx, { type: 'incident', title: `Bare issue ${suffix}` })))).toEqual(['what it is about', 'what happened', 'who is affected', 'how urgent']);
    expect(await missingOf(() => asA((ctx) => portal.createPortalTicket(ctx, { ...full(), description: 'short' })))).toEqual(['what happened']);
    expect(await missingOf(() => asA((ctx) => portal.createPortalTicket(ctx, { ...full(), urgencyId: null })))).toEqual(['how urgent']);
    await withSetting('portal.issue_form.site_required', 'always', async () => {
      expect(await missingOf(() => asA((ctx) => portal.createPortalTicket(ctx, { ...full(), siteId: null })))).toEqual(['the site']);
      // The same site rule on the request path.
      expect(await missingOf(() => asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `Request without site ${suffix}`, catalogItemId: ids.catalogPlain, formData: { who: 'Alice' } })))).toEqual(['the site']);
    });
    await withSetting('portal.issue_form.category_required', true, async () => {
      expect(await missingOf(() => asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId: ids.networkRoot })))).toEqual(['more precisely']);
    });
    await withSetting('portal.issue_form.area_required', false, () =>
      withSetting('portal.issue_form.details_required', false, () =>
        withSetting('portal.issue_form.impact_urgency_required', false, async () => {
          const t = await asA((ctx) => portal.createPortalTicket(ctx, { type: 'incident', title: `Relaxed issue ${suffix}` }));
          createdTickets.push(t.id);
          expect(t.category).toBeNull();
          expect(t.priority?.key).toBe('p3');
        }),
      ),
    );
  });

  it('(b2) regression: the portal keeps its own rules under the default staff creation rules (the area alone, Something else, relaxed impact and urgency, a request on a form item without Details, an item\'s default priority) and a portal user is their own requester', async () => {
    // Every staff creation rule is at its shipped default here; the portal path is exempt by construction (`TicketCreationContext.isCustomer`).
    const settings = await withSystem((tx) => tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings));
    for (const rule of shippedEnforcementRules()) expect(settings.find((x) => x.key === rule.key)?.value, rule.key).toEqual(rule.default);
    const rootOnly = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId: ids.networkRoot, title: `Not sure ${suffix}` }));
    createdTickets.push(rootOnly.id);
    expect(rootOnly.category?.id).toBe(ids.networkRoot);
    expect((await withSystem((tx) => tx.select({ r: schema.tickets.requesterUserId }).from(schema.tickets).where(eq(schema.tickets.id, rootOnly.id))))[0]!.r).toBe(ids.userA);
    const other = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId: null, areaOther: true, title: `Something else ${suffix}` }));
    createdTickets.push(other.id);
    expect(other.category).toBeNull();
    await withSetting('portal.issue_form.impact_urgency_required', false, async () => {
      const relaxed = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), impactId: null, urgencyId: null, title: `Relaxed matrix ${suffix}` }));
      createdTickets.push(relaxed.id);
      expect(relaxed.priority?.key).toBe('p3');
    });
    const onForm = await asA((ctx) => portal.createPortalTicket(ctx, { type: 'request', title: `Form item without details ${suffix}`, catalogItemId: ids.catalogPlain, formData: { who: 'Alice' } }));
    createdTickets.push(onForm.id);
    expect(onForm.description).toBeNull();
    expect(onForm.priority).not.toBeNull();
  });

  it('(c) refuses a category outside the list and a foreign or unknown service with 422', async () => {
    const [leaf] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_subcategory'), eq(schema.configOptions.parentId, ids.vpnCategory))).limit(1));
    const amc = await withSystem((tx) => optionId(tx, 'ticket_category', 'preventive_maintenance'));
    for (const categoryId of [leaf!.id, amc, ids.tmpRequestCategory]) {
      await expect(asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId }))).rejects.toMatchObject({ statusCode: 422, message: /Choose what the issue is about/ });
    }
    await expect(asA((ctx) => portal.createPortalTicket(ctx, { ...full(), serviceId: ids.foreignService }))).rejects.toMatchObject({ statusCode: 422, message: /Service not covered/ });
    await expect(asA((ctx) => portal.createPortalTicket(ctx, { ...full(), serviceId: '00000000-0000-4000-8000-000000000123' }))).rejects.toMatchObject({ statusCode: 422, message: /Service not covered/ });
    await expect(asA((ctx) => portal.portalTicketPreview(ctx, { categoryId: leaf!.id }))).rejects.toMatchObject({ statusCode: 422 });
    await expect(asA((ctx) => portal.portalTicketPreview(ctx, { serviceId: ids.foreignService }))).rejects.toMatchObject({ statusCode: 422 });
    // The preview fences the device as creation does: another customer's configuration item, asset or site is refused in the same words.
    const [type] = await withSystem((tx) => tx.select({ id: schema.ciTypes.id }).from(schema.ciTypes).where(eq(schema.ciTypes.isActive, true)).limit(1));
    const [ciB] = await withSystem((tx) => tx.insert(schema.cis).values({ customerId: ids.customerB, typeId: type!.id, name: `B core switch ${suffix}` }).returning({ id: schema.cis.id }));
    const [assetB] = await withSystem((tx) => tx.insert(schema.assets).values({ customerId: ids.customerB, siteId: ids.siteB, tag: `B-AST-${suffix}`, name: `B laptop ${suffix}` }).returning({ id: schema.assets.id }));
    await expect(asA((ctx) => portal.portalTicketPreview(ctx, { ...full(), ciId: ciB!.id }))).rejects.toMatchObject({ statusCode: 422, message: /configuration items do not belong to the customer/ });
    await expect(asA((ctx) => portal.portalTicketPreview(ctx, { ...full(), assetId: assetB!.id }))).rejects.toMatchObject({ statusCode: 422, message: /assets do not belong to the customer/ });
    await expect(asA((ctx) => portal.portalTicketPreview(ctx, { ...full(), siteId: ids.siteB }))).rejects.toMatchObject({ statusCode: 422, message: /Site does not belong to the customer/ });
    await expect(asA((ctx) => portal.createPortalTicket(ctx, { ...full(), ciId: ciB!.id }))).rejects.toMatchObject({ statusCode: 422, message: /configuration items do not belong to the customer/ });
    const [ciA] = await withSystem((tx) => tx.insert(schema.cis).values({ customerId: ids.customerA, typeId: type!.id, name: `A core switch ${suffix}` }).returning({ id: schema.cis.id }));
    expect((await asA((ctx) => portal.portalTicketPreview(ctx, { ...full(), ciId: ciA!.id }))).priority?.key).toBe('p1');
  });

  it('(d) a root-level choice is in scope through the root item, takes the matrix priority, prints the root as the path with its domain and routes by the rule on the root; Something else passes area_required; the rule on the root fires for a classified ticket too', async () => {
    const t = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId: ids.networkRoot, title: `Area only ${suffix}`, affectedUsers: 12, contactPhone: '+91 98 0000 1234' }));
    createdTickets.push(t.id);
    expect(t.scope.status).toBe('in_scope');
    expect(t.priority?.key).toBe('p1');
    expect(t.pathLabel).toBe('Network, Wi-Fi & VPN');
    expect(t.areaOnly).toBe(true);
    expect(t.team?.id).toBe(ids.rootTeam);
    expect(t.handledBy).toBe('Network Team');
    const [row] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, domain: schema.tickets.domain, scopeNote: schema.tickets.scopeNote, customFields: schema.tickets.customFields, assignedTeamId: schema.tickets.assignedTeamId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
    expect(row!.categoryId).toBe(ids.networkRoot);
    expect(row!.domain).toBe('noc');
    expect(row!.scopeNote).toContain(`Network incidents ${suffix}`);
    expect(row!.customFields).toEqual({ affectedUsers: 12, contactPhone: '+91 98 0000 1234' });
    expect(row!.assignedTeamId).toBe(ids.rootTeam);
    // The staff record prints the root alone as the path.
    const staff = await asAdmin((ctx) => getTicket(ctx, t.id));
    expect(staff.pathLabel).toBe('Network');
    expect(staff.root?.id).toBe(ids.networkRoot);
    // Something else: no category, the flag in the custom fields, the ticket unclassified and area_required satisfied.
    const other = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId: null, areaOther: true, title: `Something else ${suffix}` }));
    createdTickets.push(other.id);
    expect(other.category).toBeNull();
    expect(other.pathLabel).toBeNull();
    const [orow] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, customFields: schema.tickets.customFields }).from(schema.tickets).where(eq(schema.tickets.id, other.id)));
    expect(orow!.categoryId).toBeNull();
    expect(orow!.customFields).toMatchObject({ areaOther: true });
    // A ticket classified under Network › VPN: the VPN rule (first by order) wins, so the rule on the root is proved on a catalog it does not name.
    const vpn = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), title: `VPN issue ${suffix}` }));
    createdTickets.push(vpn.id);
    expect(vpn.pathLabel).toBe('Network, Wi-Fi & VPN › VPN');
    expect(vpn.team?.id).toBe(ids.categoryTeam);
    const [fw] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_category'), eq(schema.configOptions.key, 'network__firewall_incident'))));
    const firewall = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), categoryId: fw!.id, title: `Firewall issue ${suffix}` }));
    createdTickets.push(firewall.id);
    expect(firewall.team?.id).toBe(ids.rootTeam);
    // The list prints the same words as the ticket page.
    const list = await asA((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 50, status: 'all' }));
    expect(list.items.find((i) => i.id === t.id)?.pathLabel).toBe('Network, Wi-Fi & VPN');
    expect(list.items.find((i) => i.id === vpn.id)?.pathLabel).toBe('Network, Wi-Fi & VPN › VPN');
    // With the team name private, the portal reads the service instead.
    await withSetting('portal.show_assigned_team', false, async () => {
      const hidden = await asA((ctx) => portal.getPortalTicket(ctx, t.id));
      expect(hidden.team).toBeNull();
      expect(hidden.handledBy).toBe('our service desk');
    });
    // The assistant on the portal meets the same rules with the same words.
    const tool = toolByName('create_ticket')!;
    const refused = await asA((ctx) => tool.run(ctx, { type: 'incident', title: `Assistant bare ${suffix}` }).catch((e: unknown) => e));
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError & { details?: { missing?: string[] } }).details?.missing).toEqual(['what it is about', 'what happened', 'who is affected', 'how urgent']);
    const previewed = await asA((ctx) => tool.preview!(ctx, { type: 'incident', title: `Assistant bare ${suffix}`, category: 'Network, Wi-Fi & VPN' }));
    expect(typeof previewed === 'string' ? previewed : previewed.text).toMatch(/Still needed before it can be raised: what happened, who is affected, how urgent/);
    const created = (await asA((ctx) => tool.run(ctx, { type: 'incident', title: `Assistant VPN ${suffix}`, description: 'VPN keeps dropping since the morning', category: 'vpn', impact: 'high', urgency: 'high' }))) as { id: string; area: string; priority: string };
    createdTickets.push(created.id);
    expect(created.area).toBe('Network, Wi-Fi & VPN › VPN');
    expect(created.priority).toMatch(/P1/);
    await expect(asA((ctx) => tool.run(ctx, { type: 'incident', title: `Assistant odd ${suffix}`, category: 'Mainframe', impact: 'high', urgency: 'high', description: 'something long enough' }))).rejects.toThrow(/Unknown area "Mainframe"/);
  });

  it('(e) a staff preview reads the list and the options but cannot create or preview a ticket', async () => {
    const list = await asAdmin((ctx) => portal.portalClassificationFor(ctx, { customerId: ids.customerA, type: 'incident' }));
    expect(list.roots.find((r) => r.key === 'network')?.covered).toBe(true);
    const opts = await asAdmin((ctx) => portal.portalOptions(ctx, ids.customerA));
    expect(opts.preview).toBe(true);
    expect(opts.services.map((s) => s.id)).toEqual([ids.service]);
    await expect(asAdmin((ctx) => portal.createPortalTicket(ctx, full()))).rejects.toThrow(/only available to customer users/);
    await expect(asAdmin((ctx) => portal.portalTicketPreview(ctx, { categoryId: ids.vpnCategory }))).rejects.toThrow(/only available to customer users/);
    await expect(asAdmin((ctx) => portal.portalClassificationFor(ctx, { type: 'incident' }))).rejects.toThrow(/customerId is required/);
  });

  it('(f) /portal/options carries the three option lists, the matrix, the covered services, the site default and the issue-form settings only', async () => {
    const opts = await asA((ctx) => portal.portalOptions(ctx));
    expect(opts.impacts.map((i) => i.key).sort()).toEqual(['high', 'low', 'medium']);
    expect(opts.urgencies.map((i) => i.key).sort()).toEqual(['high', 'low', 'medium']);
    expect(opts.priorities.length).toBeGreaterThanOrEqual(4);
    expect(opts.matrix.length).toBe(9);
    expect(opts.services).toEqual([{ id: ids.service, name: `Portal Service ${suffix}` }]);
    expect(opts.sites).toEqual({ count: 1, defaultSiteId: ids.siteA, required: false });
    expect(Object.keys(opts.settings).every((k) => k.startsWith('portal.issue_form.'))).toBe(true);
    expect(Object.keys(opts.settings)).toHaveLength(10);
    expect(opts.settings['portal.issue_form.site_required']).toBe('multi');
    expect(Object.keys(opts)).not.toContain('teams');
    // The configuration item types by name only (the portal inventory's Type pill), never their attribute schemas.
    expect(opts.ciTypes.length).toBeGreaterThan(0);
    expect(Object.keys(opts.ciTypes[0]!).sort()).toEqual(['id', 'key', 'name']);
    const optsB = await asB((ctx) => portal.portalOptions(ctx));
    expect(optsB.services).toEqual([]);
    // A written value outside a rule's kind is refused rather than silently falling back at the next creation.
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'portal.issue_form.site_required': 'sometimes' }))).rejects.toThrow(/must be one of multi, always, never/);
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'portal.issue_form.details_min_chars': -1 }))).rejects.toThrow(/whole number/);
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'portal.issue_form.area_required': 'yes' }))).rejects.toThrow(/true or false/);
  });

  it('(g) the preview returns the priority, the targets and the team the created ticket then has', async () => {
    const p = await asA((ctx) => portal.portalTicketPreview(ctx, { ...full(), serviceId: ids.service }));
    expect(p.missing).toEqual([]);
    expect(p.priority?.key).toBe('p1');
    expect(p.scope.status).toBe('in_scope');
    expect(p.contract?.number).toBe(`PCT-${suffix}`);
    expect(p.team?.name).toBe('Service Desk');
    expect(p.targets.map((t) => t.metric)).toEqual(expect.arrayContaining(['response', 'resolution']));
    for (const t of p.targets) expect(t.words).toMatch(/^\d+ (min|bh|bd|h|d)|^\d+h|^\d+ day/);
    const t = await asA((ctx) => portal.createPortalTicket(ctx, { ...full(), serviceId: ids.service, title: `Preview parity ${suffix}` }));
    createdTickets.push(t.id);
    expect(t.priority?.key).toBe(p.priority?.key);
    expect(t.team?.name).toBe(p.team?.name);
    expect(t.scope.status).toBe(p.scope.status);
    const slas = await withSystem((tx) => tx.select({ metric: schema.ticketSlas.metric, targetMinutes: schema.ticketSlas.targetMinutes }).from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, t.id)));
    for (const target of p.targets) expect(slas.find((s) => s.metric === target.metric)?.targetMinutes).toBe(target.minutes);
    // Before who is affected and how urgent are chosen: no priority, the missing line names them.
    const partial = await asA((ctx) => portal.portalTicketPreview(ctx, { categoryId: ids.vpnCategory }));
    expect(partial.priority).toBeNull();
    expect(partial.missing).toEqual(['a summary', 'what happened', 'who is affected', 'how urgent']);
    // An excluded catalog says so before submitting.
    const excluded = await asA((ctx) => portal.portalTicketPreview(ctx, { ...full(), categoryId: ids.ispCategory }));
    expect(excluded.scope.status).toBe('out_of_scope');
    expect(excluded.scope.note).toBe(`Third-party ISP escalation ${suffix}`);
  });

  it('(h) /config/lookups for a customer carries only the portal subset: no teams, services, SLA policies, calendars, CI type schemas or staff settings', async () => {
    const res = await asA((ctx) => lookups(ctx));
    expect(Object.keys(res.options).sort()).toEqual([...PORTAL_LOOKUP_OPTION_TYPES].sort().filter((t) => Object.keys(res.options).includes(t)));
    expect(Object.keys(res.options)).toEqual(expect.arrayContaining(['ticket_status', 'ticket_priority', 'ticket_impact', 'ticket_urgency']));
    expect(res.teams).toEqual([]);
    expect(res.services).toEqual([]);
    expect(res.slaPolicies).toEqual([]);
    expect(res.calendars).toEqual([]);
    expect(res.ciTypes).toEqual([]);
    expect(res.relationshipTypes).toEqual([]);
    const keys = Object.keys(res.settings);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => PORTAL_LOOKUP_SETTING_PREFIXES.some((p) => k.startsWith(p)))).toBe(true);
    expect(keys.some((k) => k.startsWith('ai.') || k.startsWith('tickets.') || k.startsWith('approvals.'))).toBe(false);
    for (const rows of Object.values(res.options)) for (const o of rows) expect(o.metadata).toEqual({});
    // Staff keep the whole set.
    const staff = await asAdmin((ctx) => lookups(ctx));
    expect(staff.teams.length).toBeGreaterThan(0);
    expect(Object.keys(staff.options)).toContain('ticket_category');
  });
});
