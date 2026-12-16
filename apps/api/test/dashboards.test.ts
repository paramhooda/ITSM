/**
 * Dashboard services (DB-backed): the daily series and breakdowns the charts read.
 * Run with the dev environment sourced (DATABASE_URL etc.):
 *   npx vitest run test/dashboards.test.ts
 *
 * Two customers (A, B) and a portal user of A; tickets of A span the NOC, SOC and
 * AMC domains, two of them resolved, so every dashboard has something to count.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '@/db/client';
import { runAs, type Ctx } from '@/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '@/core/principal';
import { createTicket, resolveTicket } from '@/modules/tickets/service';
import { customer, soc, amc, engineer, noc, overview } from '@/modules/dashboards/service';
import { listVisits } from '@/modules/field/service';
import { visitListQuery } from '@/modules/field/schemas';
import { listOccurrences } from '@/modules/pm/service';
import { occurrenceListQuery } from '@/modules/pm/schemas';
import { toDay, addDays } from '@/modules/reports/dates';
import { AGE_ORDER } from '@/modules/reports/analytics';
import { createRota } from '@/modules/oncall/service';
import { withSetting, relaxCreationRules, relaxStateRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore hook sits at the end of the file so it runs before the file's own afterAll closes the pool (after hooks run in reverse order).
let restoreCreationRules: () => Promise<void> = async () => undefined;
// The per-state rules (commit 4) as well: the fixtures resolve and close bare tickets; state-rules.test.ts and the guard test them.
let restoreStateRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
  restoreStateRules = await relaxStateRules();
});


const suffix = Math.random().toString(36).slice(2, 8);
const ids = { adminId: '', customerA: '', customerB: '', siteA: '', siteB: '', siteInactive: '', nocService: '', socService: '', amcService: '', p1: '', p4: '', portalUserId: '', bareUserId: '', nocEngineerId: '' };
const announcementIds: string[] = [];
let admin: Principal;
let portal: Principal;
/** An MSP user with no role at all: no tickets:read, no dashboard permission. */
let bare: Principal;
/** A NOC engineer: tickets:read and dashboards:noc, no soc:read, no dashboards:amc, no dashboards:management. */
let nocEngineer: Principal;
const createdTicketIds: string[] = [];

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

const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `dash-test-${suffix}` }, fn);
const asPortal = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portal, { requestId: `dash-test-${suffix}` }, fn);
const as = <T>(p: Principal, fn: (ctx: Ctx) => Promise<T>) => runAs(p, { requestId: `dash-test-${suffix}` }, fn);

const today = toDay(new Date());
const sum = (series: object[], key: string) => series.reduce((n, r) => n + Number((r as Record<string, unknown>)[key] ?? 0), 0);

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    ids.adminId = adminUser.id;
    ids.p1 = await optionId(tx, 'ticket_priority', 'p1');
    ids.p4 = await optionId(tx, 'ticket_priority', 'p4');
    const [a] = await tx.insert(schema.customers).values({ code: `DSA${suffix.toUpperCase()}`, name: `Dashboard Customer A ${suffix}` }).returning();
    const [b] = await tx.insert(schema.customers).values({ code: `DSB${suffix.toUpperCase()}`, name: `Dashboard Customer B ${suffix}` }).returning();
    ids.customerA = a.id;
    ids.customerB = b.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: a.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.siteA = site.id;
    const [siteB] = await tx.insert(schema.sites).values({ customerId: b.id, code: 'HQ', name: 'B HQ', isPrimary: true }).returning();
    ids.siteB = siteB.id;
    // A deactivated site of A: `me().sites` never offers it, so the home refuses it like a foreign one.
    const [siteOld] = await tx.insert(schema.sites).values({ customerId: a.id, code: 'OLD', name: 'Old plant', isActive: false }).returning();
    ids.siteInactive = siteOld.id;
    // Announcements: one for customers (the portal home shows it), one for staff only, one for customers but another organisation.
    const ann = await tx.insert(schema.announcements).values([
      { title: `Dash customers notice ${suffix}`, body: 'For every customer', type: 'info', audience: 'customers', customerIds: [], startsAt: new Date(Date.now() - 3_600_000), pinned: true, isActive: true, createdBy: adminUser.id },
      { title: `Dash staff notice ${suffix}`, body: 'Staff only', type: 'info', audience: 'staff', customerIds: [], startsAt: new Date(Date.now() - 3_600_000), isActive: true, createdBy: adminUser.id },
      { title: `Dash B notice ${suffix}`, body: 'For B only', type: 'info', audience: 'customers', customerIds: [b.id], startsAt: new Date(Date.now() - 3_600_000), isActive: true, createdBy: adminUser.id },
    ]).returning({ id: schema.announcements.id });
    announcementIds.push(...ann.map((r) => r.id));
    // The service's domain decides the ticket's domain (no category set), so each dashboard sees one of A's tickets.
    const [nocSvc] = await tx.insert(schema.services).values({ key: `dash_noc_${suffix}`, name: `Dash NOC ${suffix}`, domain: 'noc' }).returning();
    const [socSvc] = await tx.insert(schema.services).values({ key: `dash_soc_${suffix}`, name: `Dash SOC ${suffix}`, domain: 'soc' }).returning();
    const [amcSvc] = await tx.insert(schema.services).values({ key: `dash_amc_${suffix}`, name: `Dash AMC ${suffix}`, domain: 'amc' }).returning();
    ids.nocService = nocSvc.id;
    ids.socService = socSvc.id;
    ids.amcService = amcSvc.id;
    // A portal user of customer A (customer_user role scoped to it).
    const [user] = await tx.insert(schema.users).values({ email: `dash.portal.${suffix}@example.test`, name: 'Dash Portal', userType: 'customer', customerId: a.id, status: 'active' }).returning();
    ids.portalUserId = user.id;
    await tx.insert(schema.userRoles).values({ userId: user.id, roleId: await roleId(tx, 'customer_user'), customerId: a.id });
    const [bareUser] = await tx.insert(schema.users).values({ email: `dash.bare.${suffix}@example.test`, name: 'Dash Bare', userType: 'msp', status: 'active' }).returning();
    ids.bareUserId = bareUser.id;
    const [nocUser] = await tx.insert(schema.users).values({ email: `dash.noc.${suffix}@example.test`, name: 'Dash NOC Engineer', userType: 'msp', status: 'active' }).returning();
    ids.nocEngineerId = nocUser.id;
    await tx.insert(schema.userRoles).values({ userId: nocUser.id, roleId: await roleId(tx, 'noc_engineer'), customerId: null });
  });
  invalidatePrincipal();
  admin = (await loadPrincipal(ids.adminId))!;
  portal = (await loadPrincipal(ids.portalUserId))!;
  bare = (await loadPrincipal(ids.bareUserId))!;
  nocEngineer = (await loadPrincipal(ids.nocEngineerId))!;
  expect(portal.userType).toBe('customer');
  expect(portal.customerScope).toEqual([ids.customerA]);
  expect(bare.globalPermissions.has('tickets:read')).toBe(false);
  expect(nocEngineer.globalPermissions.has('dashboards:noc') && !nocEngineer.globalPermissions.has('soc:read') && !nocEngineer.globalPermissions.has('dashboards:management') && !nocEngineer.globalPermissions.has('dashboards:amc')).toBe(true);

  await asAdmin(async (ctx) => {
    const t1 = await createTicket(ctx, { type: 'incident', customerId: ids.customerA, siteId: ids.siteA, serviceId: ids.nocService, title: `Dash P1 ${suffix}`, priorityId: ids.p1 });
    const t2 = await createTicket(ctx, { type: 'request', customerId: ids.customerA, title: `Dash request ${suffix}`, priorityId: ids.p4 });
    const t3 = await createTicket(ctx, { type: 'incident', customerId: ids.customerA, serviceId: ids.socService, title: `Dash security ${suffix}`, priorityId: ids.p1 });
    const t4 = await createTicket(ctx, { type: 'incident', customerId: ids.customerA, siteId: ids.siteA, serviceId: ids.amcService, title: `Dash AMC ${suffix}`, priorityId: ids.p4, assigneeId: ids.adminId });
    const foreign = await createTicket(ctx, { type: 'incident', customerId: ids.customerB, title: `Dash foreign ${suffix}`, priorityId: ids.p1 });
    createdTicketIds.push(t1.id, t2.id, t3.id, t4.id, foreign.id);
    expect(t3.domain).toBe('soc');
    expect(t4.domain).toBe('amc');
    expect(t4.assigneeId).toBe(ids.adminId);
    await resolveTicket(ctx, t2.id, { resolutionNotes: 'Fulfilled during the dashboard test' });
    await resolveTicket(ctx, t4.id, { resolutionNotes: 'Fixed during the dashboard test' });
  });
  // Field visits and maintenance of A for the AMC dashboard's visit cells and status donuts (counted with the lists' own predicates):
  // the admin leads an overdue and a coming scheduled visit and is the additional engineer on a third; one completed visit was scheduled
  // inside the week and one sixty days ago (outside the period and the donut window); a requested visit has no date, so no window holds it.
  await withSystem(async (tx) => {
    const at = (days: number) => new Date(Date.now() + days * 86_400_000);
    const visit = (n: number, v: Partial<typeof schema.fieldVisits.$inferInsert>) => ({ number: `FV-DASH-${suffix}-${n}`, customerId: ids.customerA, siteId: ids.siteA, title: `Dash visit ${n} ${suffix}`, ...v });
    await tx.insert(schema.fieldVisits).values([
      visit(1, { status: 'scheduled', engineerId: ids.adminId, scheduledStart: at(-3) }),
      visit(2, { status: 'scheduled', engineerId: ids.adminId, scheduledStart: at(3) }),
      visit(3, { status: 'scheduled', engineerId: ids.nocEngineerId, additionalEngineerIds: [ids.adminId], scheduledStart: at(5) }),
      visit(4, { status: 'completed', engineerId: ids.adminId, scheduledStart: at(-2), actualStart: at(-2), actualEnd: at(0) }),
      visit(5, { status: 'completed', engineerId: ids.adminId, scheduledStart: at(-60), actualStart: at(-60), actualEnd: at(0) }),
      visit(6, { status: 'requested', engineerId: ids.adminId, scheduledStart: null }),
    ]);
    const [program] = await tx.insert(schema.pmPrograms).values({ customerId: ids.customerA, siteId: ids.siteA, name: `Dash PM ${suffix}`, frequency: 'monthly', startDate: addDays(today, -60), assignedEngineerId: ids.adminId }).returning();
    await tx.insert(schema.pmOccurrences).values([
      { programId: program!.id, customerId: ids.customerA, plannedDate: today, status: 'planned' },
      { programId: program!.id, customerId: ids.customerA, plannedDate: addDays(today, 10), scheduledDate: addDays(today, 12), status: 'scheduled' },
      { programId: program!.id, customerId: ids.customerA, plannedDate: addDays(today, -60), status: 'completed' },
    ]);
  });
});

afterAll(async () => {
  await withSystem(async (tx) => {
    if (createdTicketIds.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, createdTicketIds));
    if (announcementIds.length) await tx.delete(schema.announcements).where(inArray(schema.announcements.id, announcementIds));
    const users = [ids.portalUserId, ids.bareUserId, ids.nocEngineerId].filter(Boolean);
    if (users.length) await tx.delete(schema.users).where(inArray(schema.users.id, users));
    const customerIds = [ids.customerA, ids.customerB].filter(Boolean);
    if (customerIds.length) await tx.delete(schema.customers).where(inArray(schema.customers.id, customerIds));
    const serviceIds = [ids.nocService, ids.socService, ids.amcService].filter(Boolean);
    if (serviceIds.length) await tx.delete(schema.services).where(inArray(schema.services.id, serviceIds));
  });
  await closeDb();
});

describe('dashboards', () => {
  it('customer(): the period with its previous window, the live tiles with deltas, the flow series with the type shares and the breakdowns the panels read', async () => {
    const d = await asAdmin((ctx) => customer(ctx, { customerId: ids.customerA }));
    expect(d.period).toEqual({ days: 30, from: addDays(today, -29), to: today, previousFrom: addDays(today, -59), previousTo: addDays(today, -30) });
    expect(d.generatedAt).toBeInstanceOf(Date);
    expect(typeof d.timezone).toBe('string');
    expect(d.siteId).toBeNull();
    expect(d.site).toBeNull();
    expect(d.series).toHaveLength(30);
    expect(d.series[0]?.day).toBe(addDays(today, -29));
    expect(d.series.at(-1)?.day).toBe(today);
    expect(sum(d.series, 'opened')).toBe(4);
    expect(sum(d.series, 'incidentsOpened')).toBe(3);
    expect(sum(d.series, 'requestsOpened')).toBe(1);
    expect(sum(d.series, 'problemsOpened')).toBe(0);
    expect(sum(d.series, 'changesOpened')).toBe(0);
    expect(d.series.every((r) => r.incidentsOpened + r.requestsOpened + r.problemsOpened + r.changesOpened === r.opened)).toBe(true);
    expect(sum(d.series, 'resolved')).toBe(2);
    expect(d.series.every((r) => typeof r.breaches === 'number' && typeof r.resolutionMet === 'number' && typeof r.resolutionBreached === 'number')).toBe(true);
    const t = d.tickets;
    expect(t.openedInPeriod).toBe(4);
    expect(t.resolvedInPeriod).toBe(2);
    expect(t.open).toBe(2);
    expect([t.breached, t.atRisk, t.waitingOnYou, t.awaitingApproval, t.openedPrevious, t.resolvedPrevious, t.openAtStart]).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // Staff read the major count; "Waiting on you" is the column (door `waitingOn=customer`), so only the awaiting-approval status id travels with the payload (its door narrows by it).
    expect(t.majorOpen).toBe(0);
    expect('awaitingStatusId' in t).toBe(false);
    expect(typeof t.awaitingApprovalStatusId).toBe('string');
    expect(d.deltas.open).toEqual({ current: 2, previous: 0, deltaPct: null });
    expect(d.deltas.openedInPeriod.current).toBe(4);
    expect(d.deltas.resolvedInPeriod.current).toBe(2);
    // The compliance delta reads the sla block (current) against its previous window, as the Overview's does.
    expect(d.deltas.slaCompliancePct.current).toBe(d.sla.compliancePct);
    expect(d.deltas.slaCompliancePct.previous).toBe(d.sla.previous?.compliancePct ?? null);
    // Open tickets by priority carry the option key the older portal links used, ordered by level; by type carries the breached share.
    expect(t.byPriority.map((p) => [p.key, p.count, p.breached])).toEqual([['p1', 2, 0]]);
    expect(t.byType).toEqual([{ type: 'incident', count: 2, breached: 0 }]);
    expect(Object.values(t.byStatusCategory).reduce((n, c) => n + c, 0)).toBe(2);
    expect(t.bySite.map((r) => [r.label, r.open])).toEqual([['HQ', 1], ['No site', 1]]);
    expect(t.byService.map((r) => [r.id, r.open]).sort()).toEqual([[ids.nocService, 1], [ids.socService, 1]].sort());
    expect(d.ageing.map((a) => a.bucket)).toEqual([...AGE_ORDER]);
    expect(d.ageing.reduce((n, a) => n + a.count, 0)).toBe(2);
    expect(d.byPriorityResponsiveness.map((r) => [r.priority, r.opened, r.resolved])).toEqual([['P1 - Critical', 2, 0], ['P4 - Low', 2, 2]]);
    // SLA compliance · Nd is the one helper's figure (resolution clocks that ended in the period) with the previous window, the open clocks now and the
    // per-priority rows: the two tickets resolved today (both P4) closed their resolution clocks within target.
    expect(d.sla).toMatchObject({ met: 2, breached: 0, compliancePct: 100, previous: { met: 0, breached: 0, compliancePct: null }, open: { atRisk: 0, breached: 0 } });
    expect(d.sla.byPriority.map((r) => [r.key, r.met, r.breached, r.compliancePct])).toEqual([['p4', 2, 0, 100]]);
    // Upcoming: the visits coming up (two scheduled ahead and the requested one without a date), the occurrences planned today and in twelve days.
    expect(d.upcoming.horizonDays).toBe(90);
    expect(d.upcoming.counts).toEqual({ visits: 3, maintenance: 2, changes: 0, approvals: null });
    expect(d.upcoming.visits.map((v) => v.number)).toEqual([`FV-DASH-${suffix}-6`, `FV-DASH-${suffix}-2`, `FV-DASH-${suffix}-3`]);
    expect(d.upcoming.maintenance.map((o) => o.status)).toEqual(['planned', 'scheduled']);
    expect(d.upcoming.changes).toEqual([]);
    expect(d.upcoming.approvals).toBeNull();
    // Announcements aimed at customers, this organisation included; never the staff-only or another organisation's (other suites may add their own rows, so only this fixture's titles are compared).
    const own = (rows: { title: string }[]) => rows.map((a) => a.title).filter((t) => t.includes(suffix)).sort();
    expect(own(d.announcements)).toEqual([`Dash customers notice ${suffix}`]);
    expect(d.recentTickets.length).toBe(2);
  });

  it('customer(): a portal user is pinned to their own customer and reads no staff-only number', async () => {
    const d = await asPortal((ctx) => customer(ctx, { customerId: ids.customerB }));
    expect(d.customer.id).toBe(ids.customerA);
    expect(d.series).toHaveLength(30);
    expect(sum(d.series, 'opened')).toBe(4);
    expect(sum(d.series, 'resolved')).toBe(2);
    expect(d.tickets.byPriority.map((p) => [p.key, p.count])).toEqual([['p1', 2]]);
    expect(d.tickets.majorOpen).toBeNull();
    // A customer user (portal:status, no portal:approve) reads the planned-changes count and no approvals.
    expect(d.upcoming.counts.changes).toBe(0);
    expect(d.upcoming.counts.approvals).toBeNull();
    const own = (rows: { title: string }[]) => rows.map((a) => a.title).filter((t) => t.includes(suffix)).sort();
    expect(own(d.announcements)).toEqual([`Dash customers notice ${suffix}`]);
    // B's own view (as the MSP) sees exactly its one ticket and its own announcement as well.
    const b = await asAdmin((ctx) => customer(ctx, { customerId: ids.customerB }));
    expect(sum(b.series, 'opened')).toBe(1);
    expect(sum(b.series, 'resolved')).toBe(0);
    expect(own(b.announcements)).toEqual([`Dash B notice ${suffix}`, `Dash customers notice ${suffix}`].sort());
  });

  it('customer(): a site scope narrows the tickets, the visits and the maintenance (never the changes), is echoed back, and a foreign site is refused', async () => {
    const d = await asPortal((ctx) => customer(ctx, { siteId: ids.siteA, days: 7 }));
    expect(d.siteId).toBe(ids.siteA);
    expect(d.site).toEqual({ id: ids.siteA, name: 'HQ' });
    expect(d.period.days).toBe(7);
    expect(d.tickets.open).toBe(1);
    expect(d.tickets.openedInPeriod).toBe(2);
    expect(d.tickets.resolvedInPeriod).toBe(1);
    expect(sum(d.series, 'opened')).toBe(2);
    expect(d.tickets.bySite.map((r) => [r.label, r.open])).toEqual([['HQ', 1]]);
    expect(d.ageing.reduce((n, a) => n + a.count, 0)).toBe(1);
    expect(d.byPriorityResponsiveness.map((r) => [r.priority, r.opened, r.resolved])).toEqual([['P1 - Critical', 1, 0], ['P4 - Low', 1, 1]]);
    expect(d.upcoming.counts).toEqual({ visits: 3, maintenance: 2, changes: 0, approvals: null });
    expect(d.recentTickets.length).toBe(1);
    await expect(asPortal((ctx) => customer(ctx, { siteId: ids.siteB }))).rejects.toThrow(/site of this customer/);
    await expect(asAdmin((ctx) => customer(ctx, { customerId: ids.customerA, siteId: ids.siteB }))).rejects.toThrow(/site of this customer/);
    await expect(asPortal((ctx) => customer(ctx, { siteId: ids.siteInactive }))).rejects.toThrow(/site of this customer/);
  });

  it('soc(): a 30-day security-domain flow series (opened, resolved, breaches per day)', async () => {
    const d = await asAdmin((ctx) => soc(ctx));
    expect(d.period).toEqual({ days: 30, from: addDays(today, -29), to: today });
    expect(d.series).toHaveLength(30);
    expect(d.series.at(-1)?.day).toBe(today);
    expect(d.series.every((r) => typeof r.opened === 'number' && typeof r.resolved === 'number' && typeof r.breaches === 'number')).toBe(true);
    // The security incident raised today is counted; the NOC/AMC tickets are not (they would need their own domain).
    expect(d.series.at(-1)!.opened).toBeGreaterThanOrEqual(1);
  });

  it('amc(): completed-work series, status breakdowns in lifecycle order and the SLA compliance block', async () => {
    const d = await asAdmin((ctx) => amc(ctx));
    expect(d.series).toHaveLength(30);
    expect(d.series.at(-1)?.day).toBe(today);
    expect(d.series.every((r) => typeof r.visitsCompleted === 'number' && typeof r.pmCompleted === 'number')).toBe(true);
    expect(d.visitsByStatus.map((r) => r.status)).toEqual(['requested', 'scheduled', 'in_progress', 'completed', 'cancelled']);
    expect(d.pmByStatus.map((r) => r.status)).toEqual(['planned', 'scheduled', 'rescheduled', 'completed', 'missed', 'cancelled']);
    expect(d.visitsByStatus.every((r) => typeof r.count === 'number')).toBe(true);
    expect(typeof d.sla.met).toBe('number');
    expect(typeof d.sla.breached).toBe('number');
    expect(d.sla.compliancePct === null || typeof d.sla.compliancePct === 'number').toBe(true);
    expect(d.sla.open).toEqual({ atRisk: d.kpis.atRisk, breached: d.kpis.breached });
  });

  it('staff views honour the customer scope: every row belongs to the chosen customer', async () => {
    const own = (rows: unknown[], id: string) => rows.every((r) => (r as { customer_id?: unknown }).customer_id === id);
    const socA = await asAdmin((ctx) => soc(ctx, { customerId: ids.customerA }));
    expect(socA.series.reduce((n, r) => n + r.opened, 0)).toBeGreaterThanOrEqual(1);
    expect(own(socA.recent, ids.customerA) && own(socA.slaStatus.items, ids.customerA) && own(socA.escalations.items, ids.customerA)).toBe(true);
    expect(socA.byCustomer.every((c) => c.id === ids.customerA)).toBe(true);
    const socB = await asAdmin((ctx) => soc(ctx, { customerId: ids.customerB }));
    expect(own(socB.recent, ids.customerB)).toBe(true);
    expect(socB.totals.open).toBe(socB.recent.filter((r) => r.status_category && !['resolved', 'closed', 'cancelled'].includes(String(r.status_category))).length);
    const amcB = await asAdmin((ctx) => amc(ctx, { customerId: ids.customerB }));
    expect(own(amcB.queue.items, ids.customerB)).toBe(true);
    expect(amcB.kpis.open).toBe(amcB.queue.items.length);
    const nocB = await asAdmin((ctx) => noc(ctx, { customerId: ids.customerB }));
    expect(own(nocB.criticalOpen, ids.customerB) && own(nocB.unassigned.items, ids.customerB) && own(nocB.slaAtRisk.items, ids.customerB) && own(nocB.recentlyResolved, ids.customerB)).toBe(true);
    const nocAll = await asAdmin((ctx) => noc(ctx));
    expect(nocAll.totals.open).toBeGreaterThanOrEqual(nocB.totals.open);
    const engB = await asAdmin((ctx) => engineer(ctx, { customerId: ids.customerB }));
    expect(own(engB.assigned.items, ids.customerB) && own(engB.watched, ids.customerB)).toBe(true);
    // A portal user cannot widen the scope to another customer.
    await expect(asPortal((ctx) => customer(ctx, { customerId: ids.customerB }))).resolves.toMatchObject({ customer: { id: ids.customerA } });
  });

  it('engineer(): my resolved-per-day series over the default 30 days and the queue by priority', async () => {
    const d = await asAdmin((ctx) => engineer(ctx));
    expect(d.period).toEqual({ days: 30, from: addDays(today, -29), to: today });
    expect(d.series).toHaveLength(30);
    expect(d.series[0]?.day).toBe(addDays(today, -29));
    expect(d.series.at(-1)?.day).toBe(today);
    // The AMC ticket assigned to the admin was resolved today.
    expect(d.series.at(-1)!.resolved).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(d.assigned.byPriority)).toBe(true);
    expect(d.assigned.byPriority.every((p) => typeof p.count === 'number' && typeof p.level === 'number')).toBe(true);
  });

  it('overview(): the shape every section follows for an administrator, with the strips equal to the dedicated tiles', async () => {
    const d = await asAdmin((ctx) => overview(ctx, { days: 30 }));
    expect(d.period).toEqual({ days: 30, from: addDays(today, -29), to: today, previousFrom: addDays(today, -59), previousTo: addDays(today, -30) });
    expect(d.customerId).toBeNull();
    expect(typeof d.timezone).toBe('string');
    expect(d.generatedAt).toBeInstanceOf(Date);
    // me: own work, always present
    expect(d.me.name).toBe(admin.name);
    expect(typeof d.me.assigned).toBe('number');
    expect(typeof d.me.approvals).toBe('number');
    expect(typeof d.me.dueToday).toBe('number');
    expect(d.me.shift === null || typeof d.me.shift.teamId === 'string').toBe(true);
    expect(Array.isArray(d.me.byType)).toBe(true);
    expect(Array.isArray(d.announcements)).toBe(true);
    expect(Array.isArray(d.upcoming.items)).toBe(true);
    expect(Object.keys(d.upcoming.counts).sort()).toEqual(['cab', 'changes', 'maintenance', 'visits']);
    // desk: present with tickets:read; every panel the plan names
    const desk = d.desk as Record<string, unknown>;
    expect(desk).not.toBeNull();
    expect(Object.keys(desk.kpis as object).sort()).toEqual(['areaOnly', 'atRisk', 'breached', 'major', 'open', 'openedInPeriod', 'openedToday', 'other', 'resolutionBreached', 'resolutionMet', 'resolvedInPeriod', 'slaCompliancePct', 'unassigned']);
    expect(Object.keys(desk.deltas as object).sort()).toEqual(['breaches', 'open', 'openedInPeriod', 'resolvedInPeriod', 'slaCompliancePct']);
    const series = desk.series as { day: string; opened: number; resolved: number; breaches: number; compliancePct: number | null }[];
    expect(series).toHaveLength(30);
    expect(series.at(-1)?.day).toBe(today);
    expect(series.reduce((n, r) => n + r.opened, 0)).toBeGreaterThanOrEqual(5);
    expect((desk.ageing as { bucket: string }[]).map((a) => a.bucket)).toEqual([...AGE_ORDER]);
    const arrivals = desk.arrivals as { timezone: string; week: { from: string; to: string; cells: { day: string; row: string; col: string; value: number; createdFrom: string; createdTo: string }[] }; pattern: { cells: { row: string; col: string; value: number }[] } };
    expect(arrivals.week.cells).toHaveLength(168);
    expect(arrivals.week.from).toBe(addDays(today, -6));
    expect(arrivals.week.cells[0]).toMatchObject({ day: addDays(today, -6), col: '00' });
    expect(arrivals.week.cells.every((c) => Date.parse(c.createdTo) - Date.parse(c.createdFrom) === 3_600_000 - 1)).toBe(true);
    expect(arrivals.pattern.cells).toHaveLength(168);
    expect(Object.keys(desk.breakdowns as object).sort()).toEqual(['category', 'customer', 'engineer', 'service', 'team']);
    expect((desk.breakdowns as { customer: { id: string | null; label: string; open: number }[] }).customer.every((r) => typeof r.open === 'number' && typeof r.label === 'string')).toBe(true);
    expect((desk.byPriority as { id: string | null }[]).every((r) => r.id === null || typeof r.id === 'string')).toBe(true);
    expect(typeof (desk.changes as { open: number }).open).toBe('number');
    expect(typeof (desk.changes as { outcomes: { total: number } }).outcomes.total).toBe('number');
    // strips: the administrator holds every dashboard permission; each strip carries the dedicated dashboard's tile keys
    expect(Object.keys(d.strips).sort()).toEqual(['amc', 'noc', 'soc']);
    expect(Object.keys(d.strips.noc!).sort()).toEqual(['atRisk', 'breached', 'escalated', 'highRisk', 'knownErrorsOpen', 'major', 'mediumRisk', 'mttrTodayMinutes', 'open', 'openIncidents', 'openedToday', 'resolvedToday', 'unassigned', 'unhappy']);
    expect(Object.keys(d.strips.soc!).sort()).toEqual(['atRisk', 'breached', 'criticalHigh', 'criticalHighSeverityIds', 'escalated', 'open', 'openedToday', 'unassigned']);
    expect(Object.keys(d.strips.amc!).sort()).toEqual(['atRisk', 'awaitingCustomer', 'breached', 'dueToday', 'open', 'openedToday', 'resolvedThisWeek', 'resolvedToday', 'unassigned', 'visitsThisWeek']);
    // management extras
    const m = d.management as Record<string, unknown>;
    expect(m).not.toBeNull();
    expect(Object.keys(m).sort()).toEqual(['csat', 'entitlementAlerts', 'expiringContracts', 'kpis', 'needsAttention']);
    expect(typeof (m.kpis as { customersActive: number }).customersActive).toBe('number');
    expect(Array.isArray(m.needsAttention)).toBe(true);
  });

  it('overview(): a customer scope narrows every section, is echoed back, and the strips equal the dedicated dashboards\' tiles', async () => {
    // Customer B is this suite's own, so its numbers cannot move while other suites run.
    const d = await asAdmin((ctx) => overview(ctx, { days: 7, customerId: ids.customerB }));
    expect(d.customerId).toBe(ids.customerB);
    const desk = d.desk as { kpis: { open: number; openedInPeriod: number }; breakdowns: { customer: { id: string | null; open: number }[] } };
    expect(desk.kpis.open).toBe(1);
    expect(desk.kpis.openedInPeriod).toBe(1);
    expect(desk.breakdowns.customer.map((r) => [r.id, r.open])).toEqual([[ids.customerB, 1]]);
    expect(d.strips.noc?.open).toBe(1);
    expect(d.strips.soc?.open).toBe(0);
    expect(d.strips.amc?.open).toBe(0);
    const [n, s, a] = await Promise.all([asAdmin((ctx) => noc(ctx, { days: 7, customerId: ids.customerB })), asAdmin((ctx) => soc(ctx, { days: 7, customerId: ids.customerB })), asAdmin((ctx) => amc(ctx, { days: 7, customerId: ids.customerB }))]);
    expect(d.strips.noc).toEqual(n.totals);
    expect(d.strips.soc).toEqual(s.totals);
    expect(d.strips.amc).toEqual(a.kpis);
    // The management section's "needs attention" rows are the scoped customer's own.
    expect(((d.management as { needsAttention: { id: string; tickets: number }[] }).needsAttention).map((r) => [r.id, r.tickets])).toEqual([[ids.customerB, 1]]);
    const scopedA = await asAdmin((ctx) => overview(ctx, { days: 7, customerId: ids.customerA }));
    expect((scopedA.desk as { breakdowns: { customer: { id: string | null; open: number }[] } }).breakdowns.customer).toEqual([expect.objectContaining({ id: ids.customerA, open: 2 })]);
  });

  it('overview(): gating follows the permissions (no desk without tickets:read, no strip without its permission, no management section without dashboards:management)', async () => {
    const b = await as(bare, (ctx) => overview(ctx));
    expect(b.desk).toBeNull();
    expect(b.strips).toEqual({});
    expect(b.management).toBeNull();
    expect(b.me.assigned).toBe(0);
    expect(Array.isArray(b.announcements)).toBe(true);
    // Without field:read or pm:read the upcoming list shows the person's own work only (none here), never the desk's.
    expect(b.upcoming.counts).toEqual({ visits: 0, maintenance: 0, cab: 0, changes: 0 });

    const e = await as(nocEngineer, (ctx) => overview(ctx));
    expect(e.desk).not.toBeNull();
    expect(e.strips.noc).toBeDefined();
    expect(e.strips.soc).toBeUndefined();
    expect(e.strips.amc).toBeUndefined();
    expect(e.management).toBeNull();
    // The security fence applies to the desk: the NOC engineer does not count the security incident the administrator sees.
    const adminView = await asAdmin((ctx) => overview(ctx, { customerId: ids.customerA }));
    const engineerView = await as(nocEngineer, (ctx) => overview(ctx, { customerId: ids.customerA }));
    expect((adminView.desk as { kpis: { open: number } }).kpis.open).toBe(2);
    expect((engineerView.desk as { kpis: { open: number } }).kpis.open).toBe(1);
    expect((engineerView.desk as { byType: { type: string; count: number }[] }).byType).toEqual([{ type: 'incident', count: 1, breached: 0 }]);

    // Customer users have their own home: the overview refuses them.
    await expect(asPortal((ctx) => overview(ctx))).rejects.toThrow(/MSP users/);
  });

  it('noc(): the team filter narrows every panel, the team list drives the hero control and the new panels have the documented shape', async () => {
    const d = await asAdmin((ctx) => noc(ctx, { days: 7 }));
    expect(d.teamId).toBeNull();
    expect(Array.isArray(d.teams)).toBe(true);
    expect(d.series.every((r) => typeof r.incidents === 'number' && typeof r.opened === 'number')).toBe(true);
    expect(d.ageing.map((a) => a.bucket)).toEqual([...AGE_ORDER]);
    expect(d.arrivals.week.cells).toHaveLength(168);
    expect(d.monitoringEvents7d.byDay).toHaveLength(7);
    expect(d.byTeam.every((r) => typeof r.open === 'number')).toBe(true);
    expect(d.byService.some((r) => r.id === ids.nocService)).toBe(true);
    // A team nobody is assigned to: every panel reads empty, the tile objects still carry every key.
    const [team] = await withSystem((tx) => tx.insert(schema.teams).values({ key: `dash_empty_${suffix}`, name: `Dash empty team ${suffix}`, teamType: 'noc' }).returning());
    try {
      const t = await asAdmin((ctx) => noc(ctx, { days: 7, teamId: team!.id }));
      expect(t.teamId).toBe(team!.id);
      expect(t.totals.open).toBe(0);
      expect(t.byTeam).toEqual([]);
      expect(t.byService).toEqual([]);
      expect(t.ageing.every((a) => a.count === 0)).toBe(true);
      expect(t.arrivals.week.cells.every((c) => c.value === 0)).toBe(true);
      expect(t.teams.some((x) => x.id === team!.id)).toBe(true);
    } finally {
      await withSystem((tx) => tx.delete(schema.teams).where(eq(schema.teams.id, team!.id)));
    }
  });

  it('noc(): the team list follows dashboards.noc_team_types, so the cloud-typed and the firewall teams appear and a narrowed setting hides them', async () => {
    const seeded = await withSystem((tx) => tx.select({ id: schema.teams.id, key: schema.teams.key, teamType: schema.teams.teamType }).from(schema.teams).where(inArray(schema.teams.key, ['cloud', 'network_security', 'soc'])));
    const byKey = Object.fromEntries(seeded.map((t) => [t.key, t]));
    expect(byKey.cloud?.teamType).toBe('cloud');
    expect(byKey.network_security?.teamType).toBe('network');
    const d = await asAdmin((ctx) => noc(ctx, { days: 7 }));
    expect(d.teams.some((t) => t.id === byKey.cloud!.id && t.teamType === 'cloud')).toBe(true);
    expect(d.teams.some((t) => t.id === byKey.network_security!.id)).toBe(true);
    expect(d.teams.some((t) => t.id === byKey.soc!.id)).toBe(false);
    await withSetting('dashboards.noc_team_types', ['noc'], async () => {
      const narrowed = await asAdmin((ctx) => noc(ctx, { days: 7 }));
      expect(narrowed.teams.some((t) => t.id === byKey.cloud!.id)).toBe(false);
      expect(narrowed.teams.every((t) => t.teamType === 'noc')).toBe(true);
    });
    // An emptied setting falls back to the seed's list rather than blanking the dashboard.
    await withSetting('dashboards.noc_team_types', [], async () => {
      expect((await asAdmin((ctx) => noc(ctx, { days: 7 }))).teams.some((t) => t.id === byKey.cloud!.id)).toBe(true);
    });
  });

  it('soc(): the on-call panel covers the team types of dashboards.soc_team_types, so a security-typed team with a rota appears', async () => {
    const [team] = await withSystem((tx) => tx.insert(schema.teams).values({ key: `dash_sec_${suffix}`, name: `Dash security team ${suffix}`, teamType: 'security' }).returning());
    await withSystem((tx) => tx.insert(schema.teamMembers).values({ teamId: team!.id, userId: ids.nocEngineerId }));
    try {
      await asAdmin((ctx) => createRota(ctx, { teamId: team!.id, name: `Primary ${suffix}`, startDate: addDays(today, -7), handoffTime: '00:00', timezone: 'Asia/Kolkata', participants: [ids.nocEngineerId] }));
      const s = await asAdmin((ctx) => soc(ctx, { days: 7 }));
      const mine = s.onCall.find((o) => o.teamId === team!.id);
      expect(mine).toBeDefined();
      expect(mine!.teamType).toBe('security');
      expect(mine!.rotas.some((r) => r.userId === ids.nocEngineerId)).toBe(true);
      // Typed as `security`, the team stays off the NOC's on-call panel whenever a NOC-typed team is on call.
      const n = await asAdmin((ctx) => noc(ctx, { days: 7 }));
      if (n.onCall.some((o) => ['noc', 'infrastructure', 'network', 'cloud'].includes(o.teamType))) expect(n.onCall.some((o) => o.teamId === team!.id)).toBe(false);
    } finally {
      await withSystem((tx) => tx.delete(schema.teams).where(eq(schema.teams.id, team!.id)));
    }
  });

  it('soc() and amc(): the severity series, the responsiveness rows, the customer and site rows and the visits by engineer', async () => {
    const s = await asAdmin((ctx) => soc(ctx, { days: 7, customerId: ids.customerA }));
    expect(s.severities.length).toBeGreaterThan(0);
    expect(s.seriesBySeverity).toHaveLength(7);
    expect(s.criticalHighSeverityIds.length).toBeGreaterThanOrEqual(2);
    expect(s.totals.criticalHighSeverityIds).toEqual(s.criticalHighSeverityIds);
    expect(s.responsivenessBySeverity.reduce((n, r) => n + r.opened, 0)).toBe(1);
    expect(s.siemEvents7d.byDay).toHaveLength(7);
    expect(s.arrivals.week.cells.reduce((n, c) => n + c.value, 0)).toBe(1);
    const a = await asAdmin((ctx) => amc(ctx, { days: 7, customerId: ids.customerA }));
    expect(a.customerId).toBe(ids.customerA);
    // The AMC ticket of A is resolved, so the open load is empty but the shapes hold.
    expect(a.byCustomer).toEqual([]);
    expect(a.bySite).toEqual([]);
    expect(a.ageing.map((x) => x.bucket)).toEqual([...AGE_ORDER]);
    // Visits by engineer: the admin leads two scheduled visits (one overdue) and is the additional engineer on a third; one completed visit was scheduled inside the period.
    const mine = a.visitsByEngineer.find((e) => e.id === ids.adminId);
    expect(mine).toMatchObject({ scheduled: 3, inProgress: 0, completedInPeriod: 1 });
    expect(a.visitsByEngineer.find((e) => e.id === ids.nocEngineerId)).toMatchObject({ scheduled: 1, inProgress: 0, completedInPeriod: 0 });
    // Every cell and every slice reproduces on the list it opens (the visits list filters `from`/`to` on the scheduled start, the maintenance list on the planned date).
    const visitsTotal = (q: Record<string, unknown>) => asAdmin(async (ctx) => (await listVisits(ctx, visitListQuery.parse({ customerId: ids.customerA, ...q }))).total);
    const occurrencesTotal = (q: Record<string, unknown>) => asAdmin(async (ctx) => (await listOccurrences(ctx, occurrenceListQuery.parse({ customerId: ids.customerA, ...q }))).total);
    for (const e of a.visitsByEngineer) {
      expect(await visitsTotal({ engineerId: e.id, status: 'scheduled' }), `${e.name} scheduled`).toBe(e.scheduled);
      expect(await visitsTotal({ engineerId: e.id, status: 'in_progress' }), `${e.name} in progress`).toBe(e.inProgress);
      expect(await visitsTotal({ engineerId: e.id, status: 'completed', from: a.period.from, to: a.period.to }), `${e.name} completed`).toBe(e.completedInPeriod);
    }
    expect(a.window).toEqual({ from: addDays(today, -30), to: addDays(today, 30) });
    expect(Object.fromEntries(a.visitsByStatus.map((r) => [r.status, r.count]))).toEqual({ requested: 0, scheduled: 3, in_progress: 0, completed: 1, cancelled: 0 });
    for (const r of a.visitsByStatus) expect(await visitsTotal({ status: r.status, from: a.window.from, to: a.window.to }), `visits ${r.status}`).toBe(r.count);
    expect(Object.fromEntries(a.pmByStatus.map((r) => [r.status, r.count]))).toEqual({ planned: 1, scheduled: 1, rescheduled: 0, completed: 0, missed: 0, cancelled: 0 });
    for (const r of a.pmByStatus) expect(await occurrencesTotal({ status: r.status, from: a.window.from, to: a.window.to }), `maintenance ${r.status}`).toBe(r.count);
    // The maintenance rows carry the program the schedule filters on.
    expect(a.maintenance.every((m) => typeof m.program_id === 'string')).toBe(true);
  });
});

afterAll(async () => {
  await restoreStateRules();
  await restoreCreationRules();
});
