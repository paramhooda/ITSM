/**
 * The mandatory fields per state (Administration → Settings → Enforcement, keys 6–13 and 17), checked once in the
 * status core so every path meets the same rule: the status endpoint, resolve, close, cancel, bulk, the boards' drops
 * (the ticket routes), the assistant's set_status and the jobs. The exemptions: a customer user's reopen, cancel and
 * confirm-close keep the portal's rules; a flow-set move passes; auto-close carries its own closure code and skips
 * (and counts) what a person could not close. The approved request lands In fulfilment only with a team; a change
 * reaches Scheduled approved, an emergency change on the pass; a customer with no register resolves a P2 and is
 * counted. The pairs of the guard (`_enforcement-pairs.ts`) hold the one-rule refusals; this file holds the paths.
 * Run with the dev environment sourced: npx vitest run test/state-rules.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, inArray, desc } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { config } from '../src/config';
import { ValidationError } from '../src/core/errors';
import { createTicket, changeStatus, resolveTicket, closeTicket, cancelTicket, reopenTicket, assignTicket, bulkAction, updateChangeDetails } from '../src/modules/tickets/service';
import { createTask, setCis } from '../src/modules/tickets/activity';
import { changeStatusCore, loadTicketStateView } from '../src/modules/tickets/status';
import { requestApproval, decide, remindAndExpire } from '../src/modules/tickets/approvals';
import { confirmResolution } from '../src/modules/portal/service';
import { autoCloseResolved } from '../src/jobs/processors/tickets';
import { attention } from '../src/modules/config/service';
import { listCustomers } from '../src/modules/customers/service';
import { customerListQuery } from '../src/modules/customers/schemas';
import { toolByName } from '../src/modules/ai/tools';
import { stateMissing, enforcementDefaults, type TicketStateView } from '@itsm/shared';
import { withSetting, relaxCreationRules } from './_settings';

// The creation rules (commit 3) are relaxed for this file alone: it builds bare tickets to test the per-state rules under their defaults.
let restoreCreationRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
});

const S = Math.random().toString(36).slice(2, 8);
const meta = { requestId: `test-state-rules-${S}` };
const ids = { customer: '', bare: '', site: '', service: '', adminUser: '', portalUser: '', portalAdmin: '', team: '', ci: '', workflow: '', category: '', root: '', changeCategory: '', p2: '', p3: '', fixed: '', resolvedAuto: '', resolvedConfirmed: '', cancelledByCustomer: '' };
const st: Record<string, { id: string; label: string; key: string }> = {};
let admin: Principal;
let portal: Principal;
let portalAdmin: Principal;
const tickets: string[] = [];
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, meta, fn);
const asPortal = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portal, meta, fn);
const asPortalAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portalAdmin, meta, fn);

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id, label: schema.configOptions.label, key: schema.configOptions.key }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row;
}
async function roleId(tx: Tx, key: string) {
  const [row] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, key)).limit(1);
  if (!row) throw new Error(`role ${key} missing`);
  return row.id;
}
const row = (id: string) => withSystem(async (tx) => (await tx.select().from(schema.tickets).where(eq(schema.tickets.id, id)).limit(1))[0]!);
const set = (id: string, patch: Partial<typeof schema.tickets.$inferInsert>) => withSystem((tx) => tx.update(schema.tickets).set(patch).where(eq(schema.tickets.id, id)));
const activities = (id: string, type: string) => withSystem((tx) => tx.select().from(schema.ticketActivities).where(and(eq(schema.ticketActivities.ticketId, id), eq(schema.ticketActivities.activityType, type))).orderBy(desc(schema.ticketActivities.createdAt)));
const DAY = 86_400_000;

/** A staff incident of the customer with the register: classified, a team (the fallback), the CI linked; `ready` adds the engineer. */
async function incident(title: string, over: Partial<Parameters<typeof createTicket>[1]> = {}, opts: { engineer?: boolean; customerId?: string } = {}) {
  const t = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: opts.customerId ?? ids.customer, siteId: opts.customerId ? undefined : ids.site, serviceId: ids.service, title: `${title} ${S}`, description: 'The core switch stopped forwarding traffic; the site is offline.', categoryId: ids.category, priorityId: ids.p3, requesterUserId: ids.portalUser, primaryCiId: opts.customerId ? null : ids.ci, ...over } as never));
  tickets.push(t.id);
  if (opts.engineer !== false) await asAdmin((ctx) => assignTicket(ctx, t.id, { assigneeId: ids.adminUser }));
  return t;
}
const resolve = (id: string, extra: Partial<{ resolutionCodeId: string | null; resolutionNotes: string; comment: string }> = {}) => asAdmin((ctx) => resolveTicket(ctx, id, { resolutionCodeId: 'resolutionCodeId' in extra ? extra.resolutionCodeId : ids.fixed, resolutionNotes: extra.resolutionNotes ?? 'Replaced the failed line card; traffic restored.', comment: extra.comment }));
const move = (id: string, key: string, extra: Record<string, unknown> = {}) => asAdmin((ctx) => changeStatus(ctx, id, { statusId: st[key]!.id, ...extra }));
async function refusal(p: Promise<unknown>): Promise<ValidationError & { details: { rule: string; missing: string[]; fields: string[]; rules?: { rule: string; missing: string[] }[]; allMissing?: string[] } }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return e as never;
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [adm] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1);
    if (!adm) throw new Error('admin user missing (seed not applied?)');
    ids.adminUser = adm.id;
    for (const k of ['new', 'in_progress', 'in_fulfilment', 'under_investigation', 'resolved', 'fulfilled', 'closed', 'cancelled', 'draft', 'scheduled', 'implementing', 'implemented', 'pending_customer']) st[k] = await optionId(tx, 'ticket_status', k);
    ids.category = (await optionId(tx, 'ticket_category', 'network__firewall_incident')).id;
    ids.root = (await optionId(tx, 'ticket_service_area', 'network')).id;
    ids.changeCategory = (await optionId(tx, 'ticket_category', 'server__os_administration')).id;
    ids.p2 = (await optionId(tx, 'ticket_priority', 'p2')).id;
    ids.p3 = (await optionId(tx, 'ticket_priority', 'p3')).id;
    ids.fixed = (await optionId(tx, 'resolution_code', 'fixed')).id;
    ids.resolvedAuto = (await optionId(tx, 'closure_code', 'resolved_auto')).id;
    ids.resolvedConfirmed = (await optionId(tx, 'closure_code', 'resolved_confirmed')).id;
    ids.cancelledByCustomer = (await optionId(tx, 'closure_code', 'cancelled_by_customer')).id;
    const [team] = await tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.key, 'service_desk')).limit(1);
    ids.team = team!.id;
    const [c] = await tx.insert(schema.customers).values({ code: `SR${S}`.toUpperCase(), name: `State Rules Customer ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customer = c.id;
    const [bare] = await tx.insert(schema.customers).values({ code: `SB${S}`.toUpperCase(), name: `No Register Customer ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.bare = bare.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: c.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.site = site.id;
    const [svc] = await tx.insert(schema.services).values({ key: `sr_svc_${S}`, name: `State Rules Service ${S}`, domain: 'noc' }).returning();
    ids.service = svc.id;
    const [ciType] = await tx.select({ id: schema.ciTypes.id }).from(schema.ciTypes).where(eq(schema.ciTypes.key, 'server')).limit(1);
    const [ci] = await tx.insert(schema.cis).values({ customerId: c.id, siteId: site.id, typeId: ciType!.id, name: `Core switch ${S}` }).returning();
    ids.ci = ci.id;
    const [pu] = await tx.insert(schema.users).values({ email: `sr.user.${S}@example.test`, name: 'Ravi Requester', userType: 'customer', customerId: c.id, status: 'active' }).returning();
    const [pa] = await tx.insert(schema.users).values({ email: `sr.admin.${S}@example.test`, name: 'Meera Approver', userType: 'customer', customerId: c.id, status: 'active' }).returning();
    ids.portalUser = pu.id;
    ids.portalAdmin = pa.id;
    await tx.insert(schema.userRoles).values([
      { userId: pu.id, roleId: await roleId(tx, 'customer_user'), customerId: c.id },
      { userId: pa.id, roleId: await roleId(tx, 'customer_admin'), customerId: c.id },
    ]);
    const [wf] = await tx.insert(schema.approvalWorkflows).values({ name: `Customer sign-off ${S}`, steps: [{ name: 'Customer approval', approverType: 'customer_admin' }], isActive: true }).returning();
    ids.workflow = wf.id;
  });
  invalidatePrincipal();
  admin = (await loadPrincipal(ids.adminUser))!;
  portal = (await loadPrincipal(ids.portalUser))!;
  portalAdmin = (await loadPrincipal(ids.portalAdmin))!;
});

afterAll(async () => {
  await withSystem(async (tx) => {
    if (tickets.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, tickets));
    await tx.delete(schema.tickets).where(inArray(schema.tickets.customerId, [ids.customer, ids.bare]));
    await tx.delete(schema.approvalWorkflows).where(eq(schema.approvalWorkflows.id, ids.workflow));
    await tx.delete(schema.users).where(inArray(schema.users.id, [ids.portalUser, ids.portalAdmin]));
    await tx.delete(schema.customers).where(inArray(schema.customers.id, [ids.customer, ids.bare]));
    await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
  });
  await closeDb();
});

describe('the pure twin', () => {
  const view = (over: Partial<TicketStateView> = {}): TicketStateView => ({ type: 'incident', assignedTeamId: 't', assigneeId: 'u', categoryId: 'c', categoryIsRoot: false, subcategoryId: null, priorityLevel: 3, primaryCiId: null, primaryAssetId: null, ciCount: 0, assetCount: 0, customerHasRegister: true, openTaskCount: 0, approvalStatus: null, changeType: null, resolutionCodeId: null, resolutionNotes: null, implementationNotes: null, closureCodeId: null, changeTemplateId: null, riskLevel: null, implementationPlan: null, testPlan: null, backoutPlan: null, communicationPlan: null, scheduledStart: null, scheduledEnd: null, cabMeetingId: null, cabDecision: null, actualStart: null, actualEnd: null, pirOutcome: null, pirNotes: null, rootCause: null, workaround: null, permanentFix: null, fixChangeId: null, isMajor: false, majorReviewDone: false, ...over });
  const enf = enforcementDefaults();
  const toResolved = { fromCategory: 'open' as const, toCategory: 'resolved' as const, toKey: 'resolved' };

  it('lists every failing rule of a resolve in table order, with the dialog rules marked and the task count', () => {
    const missing = stateMissing(enf, view({ assignedTeamId: null, assigneeId: null, categoryId: null, priorityLevel: 1, openTaskCount: 2 }), toResolved);
    expect(missing.map((m) => m.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.classification_before_resolve', 'enforcement.ci_before_resolve', 'enforcement.assignee_before_resolve', 'enforcement.open_tasks_block_resolve']);
    expect(missing.map((m) => m.dialog)).toEqual([true, true, false, false, false, false]);
    expect(missing.find((m) => m.rule === 'enforcement.open_tasks_block_resolve')).toMatchObject({ count: 2, labels: ['open tasks'] });
    expect(missing.flatMap((m) => m.labels)).toEqual(['a resolution code', 'resolution notes', 'classification', 'the affected configuration item', 'an engineer', 'open tasks']);
    // What the dialog gives with the move satisfies the dialog rules; a customer, a flow-set move and a same-status call fail nothing.
    expect(stateMissing(enf, view({ priorityLevel: 1, primaryAssetId: 'a' }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'done' })).toEqual([]);
    expect(stateMissing(enf, view({ assigneeId: null }), toResolved, {}, { isCustomer: true })).toEqual([]);
    expect(stateMissing(enf, view({ assigneeId: null }), toResolved, {}, { flowSet: true })).toEqual([]);
  });

  it('the change and problem rows: plans, window and approval before Scheduled, the CAB before Implementing, the record on Mark implemented, the review before Closed, the problem rules', () => {
    const toScheduled = { fromCategory: 'new' as const, toCategory: 'open' as const, toKey: 'scheduled' };
    const toImplementing = { fromCategory: 'open' as const, toCategory: 'open' as const, toKey: 'implementing' };
    const toClosed = { fromCategory: 'resolved' as const, toCategory: 'closed' as const, toKey: 'closed' };
    const change = (over: Partial<TicketStateView> = {}) => view({ type: 'change', changeType: 'normal', assigneeId: null, implementationPlan: 'i', testPlan: 't', backoutPlan: 'b', scheduledStart: '2026-01-01', scheduledEnd: '2026-01-02', approvalStatus: 'approved', closureCodeId: 'cc', ...over });
    // Scheduled: the plans the list names, the window, the approval, in that order; the communication plan only when the list says so.
    const bare = stateMissing(enf, change({ implementationPlan: null, testPlan: null, scheduledStart: null, approvalStatus: null }), toScheduled);
    expect(bare.map((m) => [m.rule, m.fields])).toEqual([
      ['enforcement.change_plans_required', ['implementationPlan', 'testPlan']],
      ['enforcement.change_window_before_scheduled', ['scheduledStart']],
      ['enforcement.change_approval_before_scheduled', ['approvalStatus']],
    ]);
    expect(stateMissing(enf, change(), toScheduled)).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.change_plans_required': ['communicationPlan'] }, change(), toScheduled).map((m) => m.labels)).toEqual([['the communication plan']]);
    // Implementing: the CAB holds high-risk changes alone by default, every normal and emergency change under `all`, never a standard change; the decision must be approved.
    expect(stateMissing(enf, change({ riskLevel: 'medium' }), toImplementing)).toEqual([]);
    expect(stateMissing(enf, change({ riskLevel: 'high' }), toImplementing).map((m) => m.fields)).toEqual([['cabMeetingId']]);
    expect(stateMissing(enf, change({ riskLevel: 'high', cabMeetingId: 'm', cabDecision: 'pending' }), toImplementing).map((m) => m.labels)).toEqual([["the CAB's decision"]]);
    expect(stateMissing(enf, change({ riskLevel: 'high', cabMeetingId: 'm', cabDecision: 'approved' }), toImplementing)).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.change_cab_before_implementing': 'all' }, change({ riskLevel: 'low' }), toImplementing).map((m) => m.rule)).toEqual(['enforcement.change_cab_before_implementing']);
    expect(stateMissing({ ...enf, 'enforcement.change_cab_before_implementing': 'all' }, change({ riskLevel: 'high', changeTemplateId: 'tpl' }), toImplementing)).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.change_cab_before_implementing': 'all' }, change({ riskLevel: 'high', changeType: 'standard' }), toImplementing)).toEqual([]);
    // Mark implemented: the record's fields are dialog fields, given with the move or stored; the implementation notes stand in for the resolution notes.
    const impl = stateMissing(enf, change(), toResolved);
    expect(impl.map((m) => [m.rule, m.dialog])).toEqual([['enforcement.resolution_notes_required', true], ['enforcement.change_implementation_notes_required', true]]);
    expect(stateMissing(enf, change(), toResolved, { implementationNotes: 'done', actualStart: new Date(), actualEnd: new Date() })).toEqual([]);
    expect(stateMissing(enf, change({ implementationNotes: 'done', actualStart: '2026-01-01T22:00:00Z' }), toResolved, { actualEnd: '2026-01-01T23:00:00Z' })).toEqual([]);
    // Closed: the review, unless the change is standard or the value holds high-risk changes alone and this one is not.
    expect(stateMissing(enf, change(), toClosed).map((m) => m.fields)).toEqual([['pirOutcome', 'pirNotes']]);
    expect(stateMissing(enf, change({ pirOutcome: 'successful', pirNotes: 'Fine.' }), toClosed)).toEqual([]);
    expect(stateMissing(enf, change({ changeTemplateId: 'tpl' }), toClosed)).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.change_pir_required': 'high_risk' }, change({ riskLevel: 'medium' }), toClosed)).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.change_pir_required': 'high_risk' }, change({ riskLevel: 'high' }), toClosed).map((m) => m.rule)).toEqual(['enforcement.change_pir_required']);
    // Problems: the root cause before Root Cause Identified and Known Error, the workaround before Known Error, the fix (or a fix change) before resolving.
    const problem = (over: Partial<TicketStateView> = {}) => view({ type: 'problem', ...over });
    const toRca = { fromCategory: 'open' as const, toCategory: 'open' as const, toKey: 'root_cause_identified' };
    const toKe = { fromCategory: 'open' as const, toCategory: 'open' as const, toKey: 'known_error' };
    expect(stateMissing(enf, problem(), toRca).map((m) => m.labels)).toEqual([['the root cause']]);
    expect(stateMissing(enf, problem(), toKe).map((m) => m.rule)).toEqual(['enforcement.problem_root_cause_required', 'enforcement.problem_workaround_required']);
    expect(stateMissing(enf, problem({ rootCause: 'r', workaround: 'w' }), toKe)).toEqual([]);
    expect(stateMissing(enf, problem(), toResolved, { resolutionCodeId: 'c', resolutionNotes: 'n' }).map((m) => m.rule)).toEqual(['enforcement.problem_fix_before_resolve']);
    expect(stateMissing(enf, problem({ fixChangeId: 'chg' }), toResolved, { resolutionCodeId: 'c', resolutionNotes: 'n' })).toEqual([]);
    expect(stateMissing(enf, problem({ permanentFix: 'Moved the scan window.' }), toResolved, { resolutionCodeId: 'c', resolutionNotes: 'n' })).toEqual([]);
    // Nothing of this touches an incident.
    expect(stateMissing(enf, view({ priorityLevel: 3 }), toResolved, { resolutionCodeId: 'c', resolutionNotes: 'n' })).toEqual([]);
  });

  it('reads the type, the priority level, the register, the root and the approval the way the matrix says', () => {
    // A P3 needs no CI; a P2 does under p1_p2 and not under p1; a customer with no register passes; a linked CI or asset satisfies it.
    expect(stateMissing(enf, view({ priorityLevel: 3 }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' })).toEqual([]);
    expect(stateMissing(enf, view({ priorityLevel: 2 }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' }).map((m) => m.rule)).toEqual(['enforcement.ci_before_resolve']);
    expect(stateMissing({ ...enf, 'enforcement.ci_before_resolve': 'p1' }, view({ priorityLevel: 2 }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' })).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.ci_before_resolve': 'all' }, view({ priorityLevel: 4, ciCount: 1 }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' })).toEqual([]);
    expect(stateMissing(enf, view({ priorityLevel: 1, customerHasRegister: false }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' })).toEqual([]);
    // The area alone never counts; leaf asks the type on an incident, not on a request.
    expect(stateMissing(enf, view({ categoryIsRoot: true }), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' }).map((m) => m.rule)).toEqual(['enforcement.classification_before_resolve']);
    expect(stateMissing({ ...enf, 'enforcement.classification_before_resolve': 'leaf' }, view(), toResolved, { resolutionCodeId: 'r', resolutionNotes: 'x' })[0]).toMatchObject({ fields: ['subcategoryId'], labels: ['the type or activity'] });
    expect(stateMissing({ ...enf, 'enforcement.classification_before_resolve': 'leaf' }, view({ type: 'request' }), { ...toResolved, toKey: 'fulfilled' }, { resolutionCodeId: 'r', resolutionNotes: 'x' })).toEqual([]);
    // A change: no code, the implementation notes stand in for the notes, no engineer rule; a problem needs the code and the engineer.
    expect(stateMissing(enf, view({ type: 'change', assigneeId: null, implementationNotes: 'Applied the firmware.', actualStart: '2026-01-01T22:00:00Z', actualEnd: '2026-01-01T23:00:00Z' }), { ...toResolved, toKey: 'implemented' })).toEqual([]);
    expect(stateMissing(enf, view({ type: 'change', assigneeId: null }), { ...toResolved, toKey: 'implemented' }).map((m) => m.rule)).toEqual(['enforcement.resolution_notes_required', 'enforcement.change_implementation_notes_required']);
    expect(stateMissing(enf, view({ type: 'problem', assigneeId: null }), toResolved).map((m) => m.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.assignee_before_resolve', 'enforcement.problem_fix_before_resolve']);
    // Into work: a team or an engineer; the approval gate on a change; the emergency pass under normal, held under all.
    const toWork = { fromCategory: 'new' as const, toCategory: 'open' as const, toKey: 'in_progress' };
    expect(stateMissing(enf, view({ assignedTeamId: null, assigneeId: null }), toWork)[0]).toMatchObject({ rule: 'enforcement.team_before_work', labels: ['a team'] });
    expect(stateMissing(enf, view({ assignedTeamId: null }), toWork)).toEqual([]);
    const toScheduled = { fromCategory: 'new' as const, toCategory: 'open' as const, toKey: 'scheduled' };
    const planned = { implementationPlan: 'i', testPlan: 't', backoutPlan: 'b', scheduledStart: '2026-01-01', scheduledEnd: '2026-01-02' };
    expect(stateMissing(enf, view({ type: 'change', changeType: 'normal', ...planned }), toScheduled).map((m) => m.rule)).toEqual(['enforcement.change_approval_before_scheduled']);
    expect(stateMissing(enf, view({ type: 'change', changeType: 'normal', ...planned, approvalStatus: 'not_required' }), toScheduled)).toEqual([]);
    expect(stateMissing(enf, view({ type: 'change', changeType: 'emergency', ...planned }), toScheduled)).toEqual([]);
    expect(stateMissing({ ...enf, 'enforcement.change_approval_before_scheduled': 'all' }, view({ type: 'change', changeType: 'emergency', ...planned }), toScheduled).map((m) => m.rule)).toEqual(['enforcement.change_approval_before_scheduled']);
    // Closing: the code (not for auto-close) and the tasks (for auto-close too).
    const toClosed = { fromCategory: 'resolved' as const, toCategory: 'closed' as const, toKey: 'closed' };
    expect(stateMissing(enf, view({ openTaskCount: 1 }), toClosed).map((m) => m.rule)).toEqual(['enforcement.close_code_required', 'enforcement.open_tasks_block_resolve']);
    expect(stateMissing(enf, view({ openTaskCount: 1 }), toClosed, {}, { autoClose: true }).map((m) => m.rule)).toEqual(['enforcement.open_tasks_block_resolve']);
    expect(stateMissing(enf, view(), { fromCategory: 'open', toCategory: 'cancelled', toKey: 'cancelled' }).map((m) => m.rule)).toEqual(['enforcement.close_code_required']);
    // Closing what was never resolved needs what resolving needs: the code and the notes are then the ticket's to carry (no dialog asks them with a close).
    const fromWork = { fromCategory: 'open' as const, toCategory: 'closed' as const, toKey: 'closed' };
    const unresolved = stateMissing(enf, view({ assigneeId: null, categoryIsRoot: true, priorityLevel: 1 }), fromWork);
    expect(unresolved.map((m) => m.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.close_code_required', 'enforcement.classification_before_resolve', 'enforcement.ci_before_resolve', 'enforcement.assignee_before_resolve']);
    expect(unresolved.map((m) => m.dialog)).toEqual([false, false, true, false, false, false]);
    expect(stateMissing(enf, view({ resolutionCodeId: 'r', resolutionNotes: 'done' }), fromWork, { closureCodeId: 'c' })).toEqual([]);
    // Created straight into Closed (no status before) is the same move.
    expect(stateMissing(enf, view(), { ...fromWork, fromCategory: null }, { closureCodeId: 'c' }).map((m) => m.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required']);
  });
});

describe('the status endpoint, resolve, close, cancel, bulk and the assistant meet the same rules', () => {
  it('refuses a resolve for each missing field with the rule and the words, and names every failing rule at once', async () => {
    const t = await incident('Every rule');
    const noCode = await refusal(move(t.id, 'resolved', { resolutionNotes: 'Line card replaced.' }));
    expect(noCode.statusCode).toBe(422);
    expect(noCode.details).toMatchObject({ rule: 'enforcement.resolution_code_required', missing: ['a resolution code'], fields: ['resolutionCodeId'] });
    expect(noCode.message).toBe(`Pick a resolution code to resolve ${t.number}`);
    const noNotes = await refusal(move(t.id, 'resolved', { resolutionCodeId: ids.fixed, comment: 'done' }));
    expect(noNotes.details.rule).toBe('enforcement.resolution_notes_required');
    expect(noNotes.message).toBe(`Write the resolution notes of ${t.number}`);
    // Several rules at once: the first names the toast, `rules` carries them all and the message ends with the missing line.
    await set(t.id, { assigneeId: null, categoryId: ids.root });
    await asAdmin((ctx) => createTask(ctx, t.id, { title: 'Replace the card' }));
    const many = await refusal(move(t.id, 'resolved', {}));
    expect(many.details.rule).toBe('enforcement.resolution_code_required');
    expect(many.details.rules!.map((r) => r.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.classification_before_resolve', 'enforcement.assignee_before_resolve', 'enforcement.open_tasks_block_resolve']);
    expect(many.details.allMissing).toEqual(['a resolution code', 'resolution notes', 'classification', 'an engineer', 'open tasks']);
    expect(many.message).toBe(`Pick a resolution code to resolve ${t.number}. Missing: a resolution code, resolution notes, classification, an engineer, open tasks`);
    // The resolve endpoint: the same refusal; complete, it resolves with the code the engineer chose (no default).
    const viaResolve = await refusal(resolve(t.id));
    expect(viaResolve.details.rules!.map((r) => r.rule)).toEqual(['enforcement.classification_before_resolve', 'enforcement.assignee_before_resolve', 'enforcement.open_tasks_block_resolve']);
    expect(viaResolve.message).toBe(`Classify ${t.number} before resolving it. Missing: classification, an engineer, open tasks`);
    await set(t.id, { categoryId: ids.category, assigneeId: ids.adminUser });
    const [task] = await withSystem((tx) => tx.select({ id: schema.ticketTasks.id }).from(schema.ticketTasks).where(eq(schema.ticketTasks.ticketId, t.id)));
    await withSystem((tx) => tx.update(schema.ticketTasks).set({ status: 'done' }).where(eq(schema.ticketTasks.id, task!.id)));
    const resolved = await resolve(t.id);
    expect(resolved.statusId).toBe(st.resolved!.id);
    expect(resolved.resolutionCodeId).toBe(ids.fixed);
    // The task count is the message's number.
    const t2 = await incident('Task count');
    await asAdmin((ctx) => createTask(ctx, t2.id, { title: 'One' }));
    await asAdmin((ctx) => createTask(ctx, t2.id, { title: 'Two', status: 'in_progress' }));
    await asAdmin((ctx) => createTask(ctx, t2.id, { title: 'Done', status: 'done' }));
    expect((await refusal(resolve(t2.id))).message).toBe(`${t2.number} has 2 open tasks; finish or cancel them first`);
  });

  it('close and cancel by staff need a closure code; no default is invented; the bulk bar refuses per ticket with the same message', async () => {
    const t = await incident('Closure code');
    await resolve(t.id);
    const close = await refusal(asAdmin((ctx) => closeTicket(ctx, t.id, {})));
    expect(close.details).toMatchObject({ rule: 'enforcement.close_code_required', missing: ['a closure code'] });
    expect(close.message).toBe(`Pick a closure code to close ${t.number}`);
    expect((await refusal(move(t.id, 'closed'))).details.rule).toBe('enforcement.close_code_required');
    expect((await row(t.id)).closureCodeId).toBeNull();
    const bulk = await asAdmin((ctx) => bulkAction(ctx, { ids: [t.id], action: 'status', payload: { statusId: st.closed!.id } }));
    expect(bulk.failed).toBe(1);
    expect(bulk.results[0]!.error).toBe(`Pick a closure code to close ${t.number}`);
    const closed = await asAdmin((ctx) => closeTicket(ctx, t.id, { closureCodeId: ids.resolvedConfirmed }));
    expect(closed.closureCodeId).toBe(ids.resolvedConfirmed);
    const c = await incident('Cancel code');
    const cancel = await refusal(asAdmin((ctx) => cancelTicket(ctx, c.id, { comment: 'Raised in error' })));
    expect(cancel.details.rule).toBe('enforcement.close_code_required');
    expect((await refusal(move(c.id, 'cancelled', { comment: 'Raised in error' }))).details.rule).toBe('enforcement.close_code_required');
    expect((await asAdmin((ctx) => cancelTicket(ctx, c.id, { comment: 'Raised in error', closureCodeId: ids.cancelledByCustomer }))).closureCodeId).toBe(ids.cancelledByCustomer);
    // A bulk resolve refuses every ticket for the code it cannot carry.
    const b1 = await incident('Bulk one');
    const b2 = await incident('Bulk two');
    const res = await asAdmin((ctx) => bulkAction(ctx, { ids: [b1.id, b2.id], action: 'status', payload: { statusId: st.resolved!.id, comment: 'done' } }));
    expect(res.failed).toBe(2);
    // One comment for the batch stands in for nothing: each ticket is refused for its code and its notes.
    expect(res.results.map((r) => r.error)).toEqual([`Pick a resolution code to resolve ${b1.number}. Missing: a resolution code, resolution notes`, `Pick a resolution code to resolve ${b2.number}. Missing: a resolution code, resolution notes`]);
  });

  it('a team before work: the status endpoint, the bulk bar and creation into a working status; an engineer satisfies it too', async () => {
    const t = await incident('Team first', {}, { engineer: false });
    await set(t.id, { assignedTeamId: null, assigneeId: null });
    const r = await refusal(move(t.id, 'in_progress'));
    expect(r.details).toMatchObject({ rule: 'enforcement.team_before_work', missing: ['a team'], fields: ['assignedTeamId'] });
    expect(r.message).toBe(`Assign ${t.number} to a team before starting work`);
    const bulk = await asAdmin((ctx) => bulkAction(ctx, { ids: [t.id], action: 'status', payload: { statusId: st.in_progress!.id } }));
    expect(bulk.results[0]!.error).toBe(`Assign ${t.number} to a team before starting work`);
    await asAdmin((ctx) => assignTicket(ctx, t.id, { teamId: ids.team }));
    expect((await move(t.id, 'in_progress')).statusId).toBe(st.in_progress!.id);
    const u = await incident('Engineer first', {}, { engineer: false });
    await set(u.id, { assignedTeamId: null, assigneeId: ids.adminUser });
    expect((await move(u.id, 'in_progress')).statusId).toBe(st.in_progress!.id);
    // Created straight into Under investigation: the team rule reads the routing's result (an unclassified problem matches no rule and gets no fallback team).
    const created = await refusal(asAdmin((ctx) => createTicket(ctx, { type: 'problem', customerId: ids.customer, title: `Working problem ${S}`, description: 'Recurring VPN drops across the estate.', statusId: st.under_investigation!.id })));
    expect(created.details.rule).toBe('enforcement.team_before_work');
    expect(created.message).toBe('Assign the problem to a team before starting work');
    const withTeam = await asAdmin((ctx) => createTicket(ctx, { type: 'problem', customerId: ids.customer, title: `Working problem ${S}`, description: 'Recurring VPN drops across the estate.', statusId: st.under_investigation!.id, assignedTeamId: ids.team }));
    tickets.push(withTeam.id);
    expect(withTeam.statusId).toBe(st.under_investigation!.id);
    // Assign with auto-progress passes by construction.
    const v = await incident('Auto progress', {}, { engineer: false });
    await set(v.id, { assignedTeamId: null });
    const progressed = await asAdmin((ctx) => assignTicket(ctx, v.id, { assigneeId: ids.adminUser, autoProgress: true }));
    expect(progressed.statusId).toBe(st.in_progress!.id);
  });

  it('the assistant\'s set_status previews the blockers with the same words and refuses the run', async () => {
    const t = await incident('Grady', {}, { engineer: false });
    const tool = toolByName('set_status')!;
    await expect(asAdmin((ctx) => tool.preview!(ctx, { ticket: t.number, status: 'resolved', resolutionNotes: 'Fixed the card.' }))).rejects.toThrow(`Pick a resolution code to resolve ${t.number}. Missing: a resolution code, an engineer`);
    await expect(asAdmin((ctx) => tool.run(ctx, { ticket: t.number, status: 'resolved', resolutionNotes: 'Fixed the card.' }))).rejects.toThrow(/Pick a resolution code to resolve/);
    expect((await row(t.id)).statusId).toBe(st.new!.id);
    const resolveTool = toolByName('resolve_ticket')!;
    await expect(asAdmin((ctx) => resolveTool.run(ctx, { ticket: t.number, resolutionNotes: 'Fixed the card.' }))).rejects.toThrow(/Pick a resolution code to resolve/);
    // A move the rules allow previews as before.
    const p = (await asAdmin((ctx) => tool.preview!(ctx, { ticket: t.number, status: 'in_progress' }))) as { lines?: string[] };
    expect(p.lines).toContain('Status: New → In Progress');
  });
});

describe('the exemptions', () => {
  it('a customer user reopens, cancels and confirms a close under the portal\'s rules; the default code stays on confirm-close', async () => {
    const t = await incident('Portal reopen');
    await resolve(t.id);
    // Staff could not start this ticket without a team; the customer's reopen is their own path.
    await set(t.id, { assignedTeamId: null, assigneeId: null });
    const reopened = await asPortal((ctx) => reopenTicket(ctx, t.id, { comment: 'It happened again this morning.' }));
    expect(reopened.statusId).toBe(st.in_progress!.id);
    // The same move by staff, from New, is refused until a team or an engineer is set.
    await set(t.id, { statusId: st.new!.id });
    await expect(move(t.id, 'in_progress')).rejects.toThrow(/to a team before starting work/);
    await asAdmin((ctx) => assignTicket(ctx, t.id, { assigneeId: ids.adminUser }));
    expect((await move(t.id, 'in_progress')).statusId).toBe(st.in_progress!.id);
    await resolve(t.id);
    await asPortal((ctx) => confirmResolution(ctx, t.id, 'Thanks, all good.'));
    const confirmed = await row(t.id);
    expect(confirmed.statusId).toBe(st.closed!.id);
    expect(confirmed.closureCodeId).toBe(ids.resolvedConfirmed);
    const own = await asPortal((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customer, title: `Own ticket ${S}`, description: 'mine' }));
    tickets.push(own.id);
    const cancelled = await asPortal((ctx) => cancelTicket(ctx, own.id, {}));
    expect(cancelled.statusId).toBe(st.cancelled!.id);
    expect(cancelled.closureCodeId).toBe(ids.cancelledByCustomer);
  });

  it('a flow-set move passes every rule', async () => {
    const t = await incident('Flow set', {}, { engineer: false });
    await set(t.id, { assignedTeamId: null, categoryId: ids.root });
    const r = await asAdmin(async (ctx) => {
      const [cur] = await ctx.tx.select().from(schema.tickets).where(eq(schema.tickets.id, t.id));
      const [opt] = await ctx.tx.select().from(schema.configOptions).where(eq(schema.configOptions.id, st.resolved!.id));
      return changeStatusCore(ctx, cur!, opt!, { flowSet: true, silent: true, action: 'approval' });
    });
    expect(r.statusId).toBe(st.resolved!.id);
  });

  it('auto-close closes a clean ticket with resolved_auto and skips one with an open task, which the overview counts with a door to the list', async () => {
    const clean = await incident('Auto clean');
    await resolve(clean.id);
    const blocked = await incident('Auto blocked');
    await resolve(blocked.id);
    await asAdmin((ctx) => createTask(ctx, blocked.id, { title: 'Send the RMA' }));
    for (const id of [clean.id, blocked.id]) await set(id, { resolvedAt: new Date(Date.now() - 6 * DAY) });
    const before = await asAdmin((ctx) => attention(ctx));
    const item = before.items.find((i) => i.key === 'resolved_not_closable');
    expect(item).toMatchObject({ tone: 'warn', to: '/tickets?statusCategory=resolved&openTasks=true' });
    expect(item!.count).toBeGreaterThanOrEqual(1);
    const res = await autoCloseResolved();
    expect(res.closed).toBeGreaterThanOrEqual(1);
    const c = await row(clean.id);
    expect(c.statusId).toBe(st.closed!.id);
    expect(c.closureCodeId).toBe(ids.resolvedAuto);
    expect((await row(blocked.id)).statusId).toBe(st.resolved!.id);
    expect((await activities(blocked.id, 'status'))[0]!.summary).toMatch(/to Resolved$/);
    // The door reproduces the count: the list filter names the same tickets.
    const { listTickets } = await import('../src/modules/tickets/list');
    const { listQuerySchema } = await import('../src/modules/tickets/schemas');
    const list = await asAdmin((ctx) => listTickets(ctx, listQuerySchema.parse({ statusCategory: 'resolved', openTasks: 'true', pageSize: '100' })));
    expect(list.items.map((i) => i.id)).toContain(blocked.id);
    expect(list.items.map((i) => i.id)).not.toContain(clean.id);
    // Relaxed, the job closes it and the counter is zero.
    await withSetting('enforcement.open_tasks_block_resolve', false, async () => {
      expect((await asAdmin((ctx) => attention(ctx))).items.find((i) => i.key === 'resolved_not_closable')).toBeUndefined();
      await autoCloseResolved();
      expect((await row(blocked.id)).statusId).toBe(st.closed!.id);
    });
  });
});

describe('auto-close and the post-implementation review', () => {
  it('a resolved change without its review stays out of the batch and is counted with a door to the list; with the review it closes', async () => {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'change', customerId: ids.customer, siteId: ids.site, title: `Auto PIR ${S}`, description: 'Replace the core switch line card.' } as never));
    tickets.push(t.id);
    await set(t.id, { statusId: st.implemented!.id, resolvedAt: new Date(Date.now() - 6 * DAY) });
    const item = (await asAdmin((ctx) => attention(ctx))).items.find((i) => i.key === 'resolved_pir_missing');
    expect(item).toMatchObject({ tone: 'warn', to: '/tickets?statusCategory=resolved&type=change&pirMissing=true' });
    expect(item!.count).toBeGreaterThanOrEqual(1);
    const { listTickets } = await import('../src/modules/tickets/list');
    const { listQuerySchema } = await import('../src/modules/tickets/schemas');
    const door = () => asAdmin((ctx) => listTickets(ctx, listQuerySchema.parse({ statusCategory: 'resolved', type: 'change', pirMissing: 'true', pageSize: '100' })));
    expect((await door()).items.map((i) => i.id)).toContain(t.id);
    expect((await door()).total).toBe(item!.count);
    await autoCloseResolved();
    expect((await row(t.id)).statusId).toBe(st.implemented!.id);
    // high_risk: a change with no risk level is not held, so the count and the door (now narrowed to high risk) leave it out.
    await withSetting('enforcement.change_pir_required', 'high_risk', async () => {
      const narrowed = (await asAdmin((ctx) => attention(ctx))).items.find((i) => i.key === 'resolved_pir_missing');
      if (narrowed) expect(narrowed.to).toBe('/tickets?statusCategory=resolved&type=change&pirMissing=true&riskLevel=high');
    });
    await withSystem((tx) => tx.update(schema.changeDetails).set({ pirOutcome: 'successful', pirNotes: 'Worked as planned.' }).where(eq(schema.changeDetails.ticketId, t.id)));
    expect((await door()).items.map((i) => i.id)).not.toContain(t.id);
    await autoCloseResolved();
    expect((await row(t.id)).statusId).toBe(st.closed!.id);
  });
});

describe('the approval landing', () => {
  async function request(title: string, team: boolean) {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customer, siteId: ids.site, title: `${title} ${S}`, description: 'A quote to approve.', categoryId: ids.category, requesterUserId: ids.portalUser }));
    tickets.push(t.id);
    await set(t.id, { assignedTeamId: team ? ids.team : null, assigneeId: null });
    await asAdmin((ctx) => requestApproval(ctx, t.id, { approvalWorkflowId: ids.workflow, purpose: 'Approve the quote for the replacement switch' }));
    const [step] = await withSystem((tx) => tx.select().from(schema.approvals).where(and(eq(schema.approvals.ticketId, t.id), eq(schema.approvals.status, 'pending'))));
    await asPortalAdmin((ctx) => decide(ctx, t.id, step!.id, 'approved', 'Go ahead'));
    return row(t.id);
  }

  it('an approved request lands In fulfilment with a team and on New, waiting for a team, without one', async () => {
    const withTeam = await request('Approved with team', true);
    expect(withTeam.statusId).toBe(st.in_fulfilment!.id);
    expect(withTeam.approvalStatus).toBe('approved');
    const noTeam = await request('Approved without team', false);
    expect(noTeam.statusId).toBe(st.new!.id);
    expect(noTeam.approvalStatus).toBe('approved');
    expect(noTeam.pendingWaitingOn).toBeNull();
    expect((await activities(noTeam.id, 'status'))[0]!.summary).toMatch(/waiting for a team/);
    // Relaxed, the request lands In fulfilment unassigned as before.
    await withSetting('enforcement.team_before_work', false, async () => {
      const relaxed = await request('Approved relaxed', false);
      expect(relaxed.statusId).toBe(st.in_fulfilment!.id);
    });
  });
});

/** The assessment texts and plans the change rules of commit 5 read: a change carrying them meets the plan and approval gates alone. */
const PLANS = { justification: 'Vendor security advisory.', riskAssessment: 'HA pair, node by node.', impactAssessment: 'Twenty minutes of VPN disconnection.', implementationPlan: 'Back up, upgrade, fail over, validate.', testPlan: 'HA sync and VPN tunnels.', backoutPlan: 'Boot the previous partition.' };

describe('changes', () => {
  /** A change with its assessment texts, plans, window and risk level: what the change rules of commit 5 read, so these cases meet the approval gate alone. */
  async function change(title: string, changeType: 'normal' | 'emergency' = 'normal', riskLevel = 'medium') {
    const t = await asAdmin((ctx) => createTicket(ctx, { type: 'change', customerId: ids.customer, siteId: ids.site, title: `${title} ${S}`, description: 'Apply the vendor firmware to the head-office firewall.', categoryId: ids.changeCategory, priorityId: ids.p3, assignedTeamId: ids.team, change: { changeType, ...PLANS, scheduledStart: new Date(Date.now() + 2 * DAY), scheduledEnd: new Date(Date.now() + 2 * DAY + 3_600_000) } }));
    await withSystem((tx) => tx.update(schema.changeDetails).set({ riskLevel }).where(eq(schema.changeDetails.ticketId, t.id)));
    tickets.push(t.id);
    return t;
  }

  it('a change needs approval before Scheduled under normal; an emergency change passes; all holds it too; a pre-approved change passes', async () => {
    const normal = await change('Normal change');
    const r = await refusal(move(normal.id, 'scheduled'));
    expect(r.details).toMatchObject({ rule: 'enforcement.change_approval_before_scheduled', missing: ['approval'] });
    expect(r.message).toBe(`${normal.number} needs approval before it is scheduled`);
    expect((await refusal(move(normal.id, 'implementing'))).details.rule).toBe('enforcement.change_approval_before_scheduled');
    await set(normal.id, { approvalStatus: 'approved' });
    expect((await move(normal.id, 'scheduled')).statusId).toBe(st.scheduled!.id);
    const pre = await change('Pre-approved change');
    await set(pre.id, { approvalStatus: 'not_required' });
    expect((await move(pre.id, 'scheduled')).statusId).toBe(st.scheduled!.id);
    const emergency = await change('Emergency change', 'emergency');
    expect((await move(emergency.id, 'scheduled')).statusId).toBe(st.scheduled!.id);
    await withSetting('enforcement.change_approval_before_scheduled', 'all', async () => {
      const held = await change('Emergency held', 'emergency');
      expect((await refusal(move(held.id, 'scheduled'))).details.rule).toBe('enforcement.change_approval_before_scheduled');
    });
    await withSetting('enforcement.change_approval_before_scheduled', 'none', async () => {
      const open = await change('Nothing held');
      expect((await move(open.id, 'scheduled')).statusId).toBe(st.scheduled!.id);
    });
  });

  it('an approval wait that ends without approval (the expiry) lands a change on Draft, waiting for approval, never on Implementing; an emergency change lands on Implementing under normal; relaxed, every change does', async () => {
    const expire = async (c: { id: string }) => {
      await asAdmin((ctx) => requestApproval(ctx, c.id, { approvalWorkflowId: ids.workflow, purpose: 'CAB approval for the firmware' }));
      await withSystem((tx) => tx.update(schema.approvals).set({ dueAt: new Date(Date.now() - 10 * 86_400_000) }).where(eq(schema.approvals.ticketId, c.id)));
      await remindAndExpire(new Date());
      return row(c.id);
    };
    const normal = await expire(await change('Expired normal change'));
    expect(normal.approvalStatus).toBe('expired');
    expect(normal.statusId).toBe(st.draft!.id);
    expect(normal.pendingWaitingOn).toBeNull();
    expect((await activities(normal.id, 'status'))[0]!.summary).toMatch(/^Approval expired without a decision; waiting for approval · Draft$/);
    const emergency = await expire(await change('Expired emergency change', 'emergency'));
    expect(emergency.statusId).toBe(st.implementing!.id);
    await withSetting('enforcement.change_approval_before_scheduled', 'none', async () => {
      const relaxed = await expire(await change('Expired relaxed change'));
      expect(relaxed.statusId).toBe(st.implementing!.id);
      expect((await activities(relaxed.id, 'status'))[0]!.summary).toMatch(/back with the service desk as Implementing/);
    });
  });

  it('Mark implemented takes the implementation notes and the actual times with the move, writes them on the change record, asks no resolution code and needs no engineer', async () => {
    const c = await change('Implemented change');
    await set(c.id, { approvalStatus: 'approved', statusId: st.implementing!.id, assigneeId: null });
    // Nothing given: the notes rule refuses first and the implementation record's three fields are named in the same refusal.
    const r = await refusal(move(c.id, 'implemented'));
    expect(r.details).toMatchObject({ rule: 'enforcement.resolution_notes_required', missing: ['resolution notes'] });
    expect(r.details.allMissing).toEqual(['resolution notes', 'implementation notes', 'the actual start', 'the actual end']);
    // Notes stored on the record satisfy the notes rule and the notes field; the times are still missing.
    await asAdmin((ctx) => updateChangeDetails(ctx, c.id, { implementationNotes: 'Firmware applied; failover tested; monitoring green.' }));
    const r2 = await refusal(move(c.id, 'implemented'));
    expect(r2.details).toMatchObject({ rule: 'enforcement.change_implementation_notes_required', missing: ['the actual start', 'the actual end'] });
    expect(r2.message).toBe(`Record what was done in ${c.number}: the actual start, the actual end`);
    const start = new Date(Date.now() - 2 * 3_600_000);
    const end = new Date(Date.now() - 3_600_000);
    const done = await move(c.id, 'implemented', { actualStart: start, actualEnd: end });
    expect(done.statusId).toBe(st.implemented!.id);
    expect(done.resolutionCodeId).toBeNull();
    const [cd] = await withSystem((tx) => tx.select().from(schema.changeDetails).where(eq(schema.changeDetails.ticketId, c.id)));
    expect(cd!.actualStart?.getTime()).toBe(start.getTime());
    expect(cd!.actualEnd?.getTime()).toBe(end.getTime());
    // Everything given with the move: the notes stand in for the resolution notes and land on the record.
    const d = await change('Implemented with notes');
    await set(d.id, { approvalStatus: 'approved', statusId: st.implementing!.id });
    const dd = await move(d.id, 'implemented', { implementationNotes: 'Applied per plan.', actualStart: start, actualEnd: end });
    expect(dd.statusId).toBe(st.implemented!.id);
    const [cdd] = await withSystem((tx) => tx.select({ implementationNotes: schema.changeDetails.implementationNotes }).from(schema.changeDetails).where(eq(schema.changeDetails.ticketId, d.id)));
    expect(cdd!.implementationNotes).toBe('Applied per plan.');
    // Relaxed, the record's fields are not asked; the resolution notes alone resolve it as before.
    await withSetting('enforcement.change_implementation_notes_required', false, async () => {
      const e = await change('Implemented relaxed');
      await set(e.id, { approvalStatus: 'approved', statusId: st.implementing!.id });
      expect((await move(e.id, 'implemented', { resolutionNotes: 'Applied per plan.' })).resolutionNotes).toBe('Applied per plan.');
    });
  });
});

describe('the configuration item rule and its exemption', () => {
  it('a P2 for a customer with no configuration items and no assets resolves and the customer is counted with a door to the list; a P2 where a register exists needs the item', async () => {
    const t = await incident('P2 no register', { priorityId: ids.p2 }, { customerId: ids.bare });
    expect((await resolve(t.id)).statusId).toBe(st.resolved!.id);
    const att = await asAdmin((ctx) => attention(ctx));
    const item = att.items.find((i) => i.key === 'customers_without_cmdb');
    expect(item).toMatchObject({ tone: 'info', to: '/customers/accounts?cmdb=none&onboarding=complete' });
    expect(item!.count).toBeGreaterThanOrEqual(1);
    const list = await asAdmin((ctx) => listCustomers(ctx, customerListQuery.parse({ cmdb: 'none', pageSize: '500' })));
    expect(list.items.map((c) => c.id)).toContain(ids.bare);
    expect(list.items.map((c) => c.id)).not.toContain(ids.customer);
    const any = await asAdmin((ctx) => listCustomers(ctx, customerListQuery.parse({ cmdb: 'any', pageSize: '500' })));
    expect(any.items.map((c) => c.id)).toContain(ids.customer);
    const withRegister = await incident('P2 register', { priorityId: ids.p2, primaryCiId: null });
    const r = await refusal(resolve(withRegister.id));
    expect(r.details).toMatchObject({ rule: 'enforcement.ci_before_resolve', missing: ['the affected configuration item'] });
    expect(r.message).toBe(`Link the affected configuration item (or asset) to ${withRegister.number} before resolving it`);
    const view = await withSystem(async (tx) => loadTicketStateView(tx, await row(withRegister.id)));
    expect(view).toMatchObject({ priorityLevel: 2, customerHasRegister: true, ciCount: 0, primaryCiId: null });
    await asAdmin((ctx) => setCis(ctx, withRegister.id, [ids.ci]));
    expect((await resolve(withRegister.id)).statusId).toBe(st.resolved!.id);
    // Relaxed, nothing is counted.
    await withSetting('enforcement.ci_before_resolve', 'none', async () => {
      expect((await asAdmin((ctx) => attention(ctx))).items.find((i) => i.key === 'customers_without_cmdb')).toBeUndefined();
    });
  });
});

describe('relaxed', () => {
  it('a comment stands in for the notes, the resolve endpoint defaults the code and the close writes the default closure code, as before the rules', async () => {
    await withSetting('enforcement.resolution_notes_required', false, () => withSetting('enforcement.resolution_code_required', false, () => withSetting('enforcement.close_code_required', false, async () => {
      const t = await incident('Relaxed');
      await expect(move(t.id, 'resolved')).rejects.toThrow(/Resolution notes are required/);
      const r = await move(t.id, 'resolved', { comment: 'All sorted.' });
      expect(r.statusId).toBe(st.resolved!.id);
      expect(r.resolutionCodeId).toBeNull();
      const u = await incident('Relaxed default code');
      const resolved = await resolve(u.id, { resolutionCodeId: null });
      expect(resolved.resolutionCodeId).toBe(ids.fixed);
      const closed = await asAdmin((ctx) => closeTicket(ctx, u.id, {}));
      expect(closed.closureCodeId).toBe(ids.resolvedConfirmed);
    })));
  });
});

describe('no other door: creation, a close without a resolve, the assistant and the bulk preview', () => {
  it('creation straight into a resolved, closed or approval-gated status meets the per-state rules; a customer keeps the portal default', async () => {
    const base = { type: 'incident' as const, customerId: ids.customer, siteId: ids.site, title: `Created ended ${S}`, description: 'Created already done.', categoryId: ids.category, priorityId: ids.p3, requesterUserId: ids.portalUser };
    const resolved = await refusal(asAdmin((ctx) => createTicket(ctx, { ...base, statusId: st.resolved!.id })));
    expect(resolved.details.rules!.map((r) => r.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.assignee_before_resolve']);
    expect(resolved.message).toBe('Pick a resolution code to resolve this incident. Missing: a resolution code, resolution notes, an engineer');
    const closed = await refusal(asAdmin((ctx) => createTicket(ctx, { ...base, statusId: st.closed!.id })));
    expect(closed.details.rules!.map((r) => r.rule)).toContain('enforcement.close_code_required');
    const scheduled = await refusal(asAdmin((ctx) => createTicket(ctx, { type: 'change', customerId: ids.customer, siteId: ids.site, title: `Created scheduled ${S}`, description: 'Apply the vendor firmware.', categoryId: ids.changeCategory, priorityId: ids.p3, assignedTeamId: ids.team, statusId: st.scheduled!.id, change: { ...PLANS, scheduledStart: new Date(Date.now() + 2 * DAY), scheduledEnd: new Date(Date.now() + 2 * DAY + 3_600_000) } })));
    expect(scheduled.details.rule).toBe('enforcement.change_approval_before_scheduled');
    // An emergency change passes under normal, as a move would.
    const emergency = await asAdmin((ctx) => createTicket(ctx, { type: 'change', customerId: ids.customer, siteId: ids.site, title: `Created emergency ${S}`, description: 'Apply the vendor firmware now.', categoryId: ids.changeCategory, priorityId: ids.p3, assignedTeamId: ids.team, statusId: st.scheduled!.id, change: { changeType: 'emergency', ...PLANS, scheduledStart: new Date(Date.now() + 2 * DAY), scheduledEnd: new Date(Date.now() + 2 * DAY + 3_600_000) } }));
    tickets.push(emergency.id);
    expect(emergency.statusId).toBe(st.scheduled!.id);
    // Relaxed, the creation is accepted as before.
    await withSetting('enforcement.resolution_code_required', false, () => withSetting('enforcement.resolution_notes_required', false, () => withSetting('enforcement.assignee_before_resolve', false, async () => {
      const ok = await asAdmin((ctx) => createTicket(ctx, { ...base, statusId: st.resolved!.id }));
      tickets.push(ok.id);
      expect(ok.statusId).toBe(st.resolved!.id);
    })));
  });

  it('closing a ticket that was never resolved needs what resolving needs; from Resolved the closure code alone', async () => {
    const t = await incident('Close unresolved');
    await move(t.id, 'in_progress');
    const r = await refusal(asAdmin((ctx) => closeTicket(ctx, t.id, { closureCodeId: ids.resolvedConfirmed })));
    expect(r.details.rules!.map((x) => x.rule)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required']);
    expect(r.message).toBe(`Pick a resolution code to resolve ${t.number}. Missing: a resolution code, resolution notes`);
    expect((await refusal(move(t.id, 'closed', { closureCodeId: ids.resolvedConfirmed }))).details.rule).toBe('enforcement.resolution_code_required');
    // The status endpoint may carry the code and the notes with the close.
    const closed = await move(t.id, 'closed', { closureCodeId: ids.resolvedConfirmed, resolutionCodeId: ids.fixed, resolutionNotes: 'Replaced the card.' });
    expect(closed.statusId).toBe(st.closed!.id);
    const u = await incident('Close resolved');
    await resolve(u.id);
    expect((await asAdmin((ctx) => closeTicket(ctx, u.id, { closureCodeId: ids.resolvedConfirmed }))).statusId).toBe(st.closed!.id);
  });

  it('the assistant resolves, closes and cancels with the codes under the defaults, and its previews name what is missing before the confirmation', async () => {
    const resolveTool = toolByName('resolve_ticket')!;
    const closeTool = toolByName('close_ticket')!;
    const cancelTool = toolByName('cancel_ticket')!;
    const t = await incident('Grady codes', {}, { engineer: false });
    await expect(asAdmin((ctx) => resolveTool.preview!(ctx, { ticket: t.number, resolutionNotes: 'Replaced the card.' }))).rejects.toThrow(`Pick a resolution code to resolve ${t.number}. Missing: a resolution code, an engineer`);
    await expect(asAdmin((ctx) => resolveTool.preview!(ctx, { ticket: t.number, resolutionCode: 'fixed', resolutionNotes: 'Replaced the card.' }))).rejects.toThrow(`Assign an engineer to ${t.number} before resolving it`);
    await asAdmin((ctx) => assignTicket(ctx, t.id, { assigneeId: ids.adminUser }));
    expect(await asAdmin((ctx) => resolveTool.preview!(ctx, { ticket: t.number, resolutionCode: 'fixed', resolutionNotes: 'Replaced the card.' }))).toMatch(/^Resolve .* as "fixed"/);
    await asAdmin((ctx) => resolveTool.run(ctx, { ticket: t.number, resolutionCode: 'Fixed', resolutionNotes: 'Replaced the card.' }));
    expect((await row(t.id)).resolutionCodeId).toBe(ids.fixed);
    await expect(asAdmin((ctx) => closeTool.preview!(ctx, { ticket: t.number }))).rejects.toThrow(`Pick a closure code to close ${t.number}`);
    await asAdmin((ctx) => closeTool.run(ctx, { ticket: t.number, closureCode: 'resolved_confirmed' }));
    expect(await row(t.id)).toMatchObject({ statusId: st.closed!.id, closureCodeId: ids.resolvedConfirmed });
    const c = await incident('Grady cancel');
    await expect(asAdmin((ctx) => cancelTool.preview!(ctx, { ticket: c.number, reason: 'Raised twice' }))).rejects.toThrow(`Pick a closure code to close ${c.number}`);
    await asAdmin((ctx) => cancelTool.run(ctx, { ticket: c.number, reason: 'Raised twice', closureCode: 'duplicate' }));
    expect((await row(c.id)).statusId).toBe(st.cancelled!.id);
    // set_status carries the codes too.
    const s2 = await incident('Grady set_status');
    await asAdmin((ctx) => toolByName('set_status')!.run(ctx, { ticket: s2.number, status: 'resolved', resolutionCode: 'fixed', resolutionNotes: 'Replaced the card.' }));
    expect((await row(s2.id)).statusId).toBe(st.resolved!.id);
    // The bulk preview names each ticket a move would refuse.
    const b = await incident('Grady bulk');
    await expect(asAdmin((ctx) => toolByName('bulk_update_tickets')!.preview!(ctx, { tickets: [b.number], action: 'status', status: 'resolved' }))).rejects.toThrow(`1 of 1 tickets cannot move to Resolved in bulk (use resolve_ticket, close_ticket or cancel_ticket with the codes, one ticket at a time). ${b.number}: Pick a resolution code to resolve ${b.number}`);
  });

  it('the overview count keeps the SOC fence of the list, and a customer\'s openTasks filter answers nothing about internal tasks', async () => {
    const t = await incident('SOC count');
    await resolve(t.id);
    await asAdmin((ctx) => createTask(ctx, t.id, { title: 'Hand the evidence over' }));
    const count = async (p: Principal) => (await runAs(p, meta, (ctx) => attention(ctx))).items.find((i) => i.key === 'resolved_not_closable')?.count ?? 0;
    const noSoc: Principal = { ...admin, globalPermissions: new Set([...admin.globalPermissions].filter((x) => x !== 'soc:read')) };
    const before = { all: await count(admin), fenced: await count(noSoc) };
    await set(t.id, { domain: 'soc' });
    expect(await count(admin)).toBe(before.all);
    expect(await count(noSoc)).toBe(before.fenced - 1);
    await set(t.id, { domain: 'general' });
    const { listTickets } = await import('../src/modules/tickets/list');
    const { listQuerySchema } = await import('../src/modules/tickets/schemas');
    const q = (extra: Record<string, string>) => asPortal((ctx) => listTickets(ctx, listQuerySchema.parse({ pageSize: '100', ...extra })));
    const all = await q({});
    const withTasks = await q({ openTasks: 'true' });
    expect(withTasks.total).toBe(all.total);
  });
});

afterAll(() => restoreCreationRules());
