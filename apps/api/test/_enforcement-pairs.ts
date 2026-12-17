import { eq, and, inArray } from 'drizzle-orm';
import type { EnforcementKey } from '@itsm/shared';
import { withSystem, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { config } from '../src/config';
import { assignTicket, changeStatus, closeTicket, createTicket, resolveTicket, updateProblemDetails } from '../src/modules/tickets/service';
import { decide, requestApproval } from '../src/modules/tickets/approvals';
import { createConfig } from '../src/modules/config/service';
import { createTask } from '../src/modules/tickets/activity';
import { declareMajor } from '../src/modules/tickets/major';
import { createItem } from '../src/modules/catalog/service';
import { createService } from '../src/modules/services/service';
import { createCi } from '../src/modules/cmdb/service';
import { createVisit, completeVisit } from '../src/modules/field/service';
import { createProgram } from '../src/modules/pm/service';
import { createUser, createTeam } from '../src/modules/iam/service';
import { createCustomer } from '../src/modules/customers/service';
import { completeOnboarding } from '../src/modules/customers/onboarding';
import { activateContract, createContract } from '../src/modules/contracts/service';
import type { CreateTicketInput } from '../src/modules/tickets/schemas';

/**
 * The refusal / relaxed pair of every shipped `enforcement.*` key, read by the guard
 * (`enforcement-registry.test.ts`, part 3): `refuse()` must throw the rule's
 * `ValidationError` with `details.rule === key` and `details.missing` equal to
 * `expectMissing`; the same call under `withSetting(key, relaxed)` must resolve. A
 * companion key (the description minimum) registers its pair through its rule. A
 * shipped key without a pair fails the guard with "no refusal/relaxed pair
 * registered for <key>", so a rule cannot ship without its two tests. Later commits
 * add their pairs here beside the fixture they need.
 */

export interface EnforcementPair {
  /** The call the rule refuses under its default (or under `under`). */
  refuse(): Promise<unknown>;
  /** The same call, run by the guard under `withSetting(key, relaxed)`; must resolve. */
  relaxed(): Promise<unknown>;
  /** `details.missing` of the refusal, in the rule's field order. */
  expectMissing: string[];
  /** The value to run `refuse()` under when the default is not the refusing value (an enum shipped at a middle value). */
  under?: unknown;
  /** The words of the refusal's template beyond `{what}` and `{fields}` (a per-state rule's `{number}` and `{count}`), read after `refuse()` threw. */
  messageVars?: () => Record<string, string | number>;
}

export interface PairFixture {
  suffix: string;
  admin: Principal;
  customerId: string;
  siteId: string;
  /** A general-domain service and a security-domain one (the derived domain decides the severity rule). */
  serviceId: string;
  socServiceId: string;
  contactId: string;
  firewallCategory: string;
  firewallLeaf: string;
  networkRoot: string;
  /** A classification of the security domain (the severity rule reads the derived domain). */
  socCategory: string;
  p1: string;
  impactHigh: string;
  urgencyHigh: string;
  severityHigh: string;
  /** A configuration item of the customer: the register that makes the CI rule bite, and what a ready incident links. */
  ciId: string;
  /** A classification that applies to changes. */
  changeCategory: string;
  resolutionCodeFixed: string;
  closureCodeConfirmed: string;
  createdTicketIds: string[];
  /** Approval workflows a relaxed pass created (dropped with the fixture). */
  createdWorkflowIds: string[];
  // ---- what the configuration pairs (commit 6) need and leave behind
  /** The Service Desk (a fulfilment team for the item that lacks a category) and the `server` CI type. */
  deskTeamId: string;
  ciTypeId: string;
  /** The engineer role (in `enforcement.msp_user_team_roles`) and a field visit type. */
  engineerRoleId: string;
  visitTypeId: string;
  /** Rows the relaxed passes created outside the customer (dropped with the fixture; the customer's own rows cascade). */
  createdItemIds: string[];
  createdServiceIds: string[];
  createdUserIds: string[];
  createdTeamIds: string[];
  createdRuleIds: string[];
  // ---- what the onboarding pairs (commit 7) need and leave behind
  /** A 24x7 policy (needs no support hours) and a business-hours one (needs them), and the Customer User portal role. */
  policy24x7Id: string;
  policy9x5Id: string;
  customerUserRoleId: string;
  /** Customers the go-live and contract pairs created (dropped with the fixture, after their tickets). */
  createdCustomerIds: string[];
}

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}

/** A customer with a site, a primary contact, a general service and a SOC service, plus the admin principal. */
export async function createPairFixture(suffix: string): Promise<PairFixture> {
  const fx = await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    const [customer] = await tx.insert(schema.customers).values({ code: `EN${suffix}`.toUpperCase(), name: `Enforcement Customer ${suffix}`, timezone: 'Asia/Kolkata' }).returning();
    const [site] = await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    const [service] = await tx.insert(schema.services).values({ key: `enf_svc_${suffix}`, name: `Enforcement Service ${suffix}`, domain: 'general' }).returning();
    const [soc] = await tx.insert(schema.services).values({ key: `enf_soc_${suffix}`, name: `Enforcement SOC Service ${suffix}`, domain: 'soc' }).returning();
    const [contact] = await tx.insert(schema.contacts).values({ customerId: customer.id, name: `Primary Contact ${suffix}`, email: `primary.${suffix}@example.test`, isPrimary: true }).returning();
    const [severity] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'security_severity'), eq(schema.configOptions.isActive, true))).limit(1);
    if (!severity) throw new Error('no security_severity option (seed not applied?)');
    const [ciType] = await tx.select({ id: schema.ciTypes.id }).from(schema.ciTypes).where(eq(schema.ciTypes.key, 'server')).limit(1);
    if (!ciType) throw new Error('ci type server missing (seed not applied?)');
    const [ci] = await tx.insert(schema.cis).values({ customerId: customer.id, siteId: site.id, typeId: ciType.id, name: `Core switch ${suffix}` }).returning();
    const [desk] = await tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.key, 'service_desk')).limit(1);
    if (!desk) throw new Error('team service_desk missing (seed not applied?)');
    const [engineerRole] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'engineer')).limit(1);
    if (!engineerRole) throw new Error('role engineer missing (seed not applied?)');
    const [customerUserRole] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_user')).limit(1);
    if (!customerUserRole) throw new Error('role customer_user missing (seed not applied?)');
    const policy = async (key: string) => {
      const [row] = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.key, key)).limit(1);
      if (!row) throw new Error(`SLA policy ${key} missing (seed not applied?)`);
      return row.id;
    };
    return {
      policy24x7Id: await policy('gold_24x7'),
      policy9x5Id: await policy('standard_9x5'),
      customerUserRoleId: customerUserRole.id,
      ciId: ci.id,
      deskTeamId: desk.id,
      ciTypeId: ciType.id,
      engineerRoleId: engineerRole.id,
      visitTypeId: await optionId(tx, 'field_visit_type', 'breakdown'),
      changeCategory: await optionId(tx, 'ticket_category', 'server__os_administration'),
      resolutionCodeFixed: await optionId(tx, 'resolution_code', 'fixed'),
      closureCodeConfirmed: await optionId(tx, 'closure_code', 'resolved_confirmed'),
      suffix,
      adminId: adminUser.id,
      customerId: customer.id,
      siteId: site.id,
      serviceId: service.id,
      socServiceId: soc.id,
      contactId: contact.id,
      firewallCategory: await optionId(tx, 'ticket_category', 'network__firewall_incident'),
      firewallLeaf: await optionId(tx, 'ticket_subcategory', 'inc_0072'),
      networkRoot: await optionId(tx, 'ticket_service_area', 'network'),
      socCategory: await optionId(tx, 'ticket_category', 'security_soc__endpoint_security_incident'),
      p1: await optionId(tx, 'ticket_priority', 'p1'),
      impactHigh: await optionId(tx, 'ticket_impact', 'high'),
      urgencyHigh: await optionId(tx, 'ticket_urgency', 'high'),
      severityHigh: severity.id,
    };
  });
  invalidatePrincipal(fx.adminId);
  const admin = await loadPrincipal(fx.adminId);
  if (!admin) throw new Error('could not load the admin principal');
  const { adminId: _adminId, ...rest } = fx;
  return { ...rest, admin, createdTicketIds: [], createdWorkflowIds: [], createdItemIds: [], createdServiceIds: [], createdUserIds: [], createdTeamIds: [], createdRuleIds: [], createdCustomerIds: [] };
}

export async function dropPairFixture(fx: PairFixture) {
  await withSystem(async (tx) => {
    if (fx.createdTicketIds.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, fx.createdTicketIds));
    if (fx.createdWorkflowIds.length) await tx.delete(schema.approvalWorkflows).where(inArray(schema.approvalWorkflows.id, fx.createdWorkflowIds));
    if (fx.createdItemIds.length) await tx.delete(schema.catalogItems).where(inArray(schema.catalogItems.id, fx.createdItemIds));
    if (fx.createdRuleIds.length) await tx.delete(schema.assignmentRules).where(inArray(schema.assignmentRules.id, fx.createdRuleIds));
    if (fx.createdUserIds.length) await tx.delete(schema.users).where(inArray(schema.users.id, fx.createdUserIds));
    if (fx.createdTeamIds.length) await tx.delete(schema.teams).where(inArray(schema.teams.id, fx.createdTeamIds));
    // A completed pair visit logs time against the customer; `time_entries.customer_id` carries no foreign key, so the rows are removed by hand or the day's rollup meets a customer that no longer exists.
    await tx.delete(schema.timeEntries).where(eq(schema.timeEntries.customerId, fx.customerId));
    await tx.delete(schema.customers).where(inArray(schema.customers.id, [fx.customerId, ...fx.createdCustomerIds]));
    await tx.delete(schema.services).where(inArray(schema.services.id, [fx.serviceId, fx.socServiceId, ...fx.createdServiceIds]));
  });
}

/** A staff incident that satisfies every creation rule; each pair removes one thing. */
export function completeIncident(fx: PairFixture, title: string): CreateTicketInput {
  return {
    type: 'incident',
    customerId: fx.customerId,
    siteId: fx.siteId,
    serviceId: fx.serviceId,
    title: `${title} ${fx.suffix}`,
    description: 'The core switch stopped forwarding traffic at 09:12; the site is offline.',
    categoryId: fx.firewallCategory,
    subcategoryId: fx.firewallLeaf,
    impactId: fx.impactHigh,
    urgencyId: fx.urgencyHigh,
    requesterContactId: fx.contactId,
  };
}

/** A planned window six weeks out, moved past the turn of the year so it never falls inside the demo's year-end freeze (`changes.block_blackout_scheduling`). */
export function futureWindow(): { scheduledStart: Date; scheduledEnd: Date } {
  const start = new Date(Date.now() + 42 * 86_400_000);
  if ((start.getUTCMonth() === 11 && start.getUTCDate() >= 20) || (start.getUTCMonth() === 0 && start.getUTCDate() <= 6)) start.setUTCDate(start.getUTCDate() + 21);
  start.setUTCHours(22, 0, 0, 0);
  return { scheduledStart: start, scheduledEnd: new Date(start.getTime() + 2 * 3_600_000) };
}

/**
 * A staff change that satisfies every creation rule (no requester, no impact: a change is the provider's own record) and
 * carries what the change rules read before approval, Scheduled and Implementing: the assessment texts, the plans and the
 * window. Each pair removes one thing.
 */
export function completeChange(fx: PairFixture, title: string, change: Partial<NonNullable<CreateTicketInput['change']>> = {}): CreateTicketInput {
  return {
    type: 'change',
    customerId: fx.customerId,
    siteId: fx.siteId,
    title: `${title} ${fx.suffix}`,
    description: 'Apply the vendor firmware to the head-office firewall inside the agreed window.',
    categoryId: fx.changeCategory,
    priorityId: fx.p1,
    change: {
      changeType: 'normal',
      justification: 'Vendor security advisory; the current build is out of support.',
      riskAssessment: 'HA pair upgraded node by node; policy incompatibility is unlikely (release notes reviewed).',
      impactAssessment: 'Up to twenty minutes of VPN disconnection during the failover.',
      implementationPlan: 'Back up, upgrade the secondary, fail over, upgrade the primary, validate.',
      testPlan: 'HA sync, VPN tunnels, SSL-VPN login, IPS logs reaching the SIEM.',
      backoutPlan: 'Boot the previous firmware partition and restore the saved configuration.',
      ...futureWindow(),
      ...change,
    },
  };
}

/** A staff problem that satisfies every creation rule (a classification and a description; neither a requester nor an impact). */
export function completeProblem(fx: PairFixture, title: string): CreateTicketInput {
  return { type: 'problem', customerId: fx.customerId, siteId: fx.siteId, title: `${title} ${fx.suffix}`, description: 'Nightly backup jobs time out on the VSS snapshot of the file server.', categoryId: fx.changeCategory, priorityId: fx.p1, problem: { symptoms: 'The first attempt of the nightly backup fails with a VSS timeout; the retry succeeds.' } };
}

export function pairsFor(fx: PairFixture): Partial<Record<EnforcementKey, EnforcementPair>> {
  const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(fx.admin, { requestId: `enforcement-pairs-${fx.suffix}` }, fn);
  const create = async (input: CreateTicketInput) => {
    const t = await asAdmin((ctx) => createTicket(ctx, input));
    fx.createdTicketIds.push(t.id);
    return t;
  };
  const pair = (gap: Partial<CreateTicketInput>, expectMissing: string[], under?: unknown): EnforcementPair => ({
    refuse: () => create({ ...completeIncident(fx, 'Pair refuse'), ...gap }),
    relaxed: () => create({ ...completeIncident(fx, 'Pair relaxed'), ...gap }),
    expectMissing,
    ...(under !== undefined ? { under } : {}),
  });

  // ---- the per-state rules (commit 4): a ready incident meets every rule of a resolve; each pair removes one thing and moves.
  let last: { number: string } = { number: '' };
  const set = (id: string, patch: Partial<typeof schema.tickets.$inferInsert>) => withSystem((tx) => tx.update(schema.tickets).set(patch).where(eq(schema.tickets.id, id)));
  const setChange = (id: string, patch: Partial<typeof schema.changeDetails.$inferInsert>) => withSystem((tx) => tx.update(schema.changeDetails).set(patch).where(eq(schema.changeDetails.ticketId, id)));
  /** A complete change, risk-assessed (the questionnaire's level written directly) and, when asked, approved: what Scheduled and Implementing need beyond the one thing each pair removes. */
  const readyChange = async (title: string, opts: { approved?: boolean; change?: Partial<NonNullable<CreateTicketInput['change']>>; riskLevel?: string } = {}) => {
    const t = await create(completeChange(fx, title, opts.change));
    await setChange(t.id, { riskLevel: opts.riskLevel ?? 'low' });
    if (opts.approved) await set(t.id, { approvalStatus: 'approved' });
    last = t;
    return t;
  };
  const readyProblem = async (title: string, opts: { engineer?: boolean } = {}) => {
    const t = await create(completeProblem(fx, title));
    if (opts.engineer) await asAdmin((ctx) => assignTicket(ctx, t.id, { assigneeId: fx.admin.id }));
    last = t;
    return t;
  };
  const implementationRecord = { implementationNotes: 'Upgraded both nodes; one tunnel re-keyed by hand.', actualStart: new Date(Date.now() - 3 * 3_600_000), actualEnd: new Date(Date.now() - 3_600_000) };
  /** A complete incident (P1 from the matrix) with the fixture's CI linked, the fallback team and the admin as engineer, still New. */
  const ready = async (title: string, tweak: Partial<CreateTicketInput> = {}, opts: { engineer?: boolean } = {}) => {
    const t = await create({ ...completeIncident(fx, title), primaryCiId: fx.ciId, ...tweak });
    if (opts.engineer !== false) await asAdmin((ctx) => assignTicket(ctx, t.id, { assigneeId: fx.admin.id }));
    last = t;
    return t;
  };
  const resolve = (id: string, extra: { resolutionCodeId?: string | null; resolutionNotes?: string } = {}) => asAdmin((ctx) => resolveTicket(ctx, id, { resolutionCodeId: extra.resolutionCodeId === undefined ? fx.resolutionCodeFixed : extra.resolutionCodeId, resolutionNotes: extra.resolutionNotes ?? 'Replaced the failed line card; traffic restored.' }));
  const statusId = (key: string) => withSystem((tx) => optionId(tx, 'ticket_status', key));
  const statePair = (refuse: () => Promise<unknown>, expectMissing: string[], count?: number): EnforcementPair => ({
    refuse,
    relaxed: refuse,
    expectMissing,
    messageVars: () => ({ number: last.number, ...(count !== undefined ? { count } : {}) }),
  });
  // ---- the configuration rules (commit 6): the same call refuses and, relaxed, saves; the template names the row.
  const unique = (prefix: string) => `${prefix}_${fx.suffix}_${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const namedPair = (refuse: () => Promise<unknown>, expectMissing: string[], name: string): EnforcementPair => ({ refuse, relaxed: refuse, expectMissing, messageVars: () => ({ name }) });
  // ---- the onboarding rules (commit 7): go-live on a customer complete but for one item refuses with that item's rule; relaxed, the same customer goes live.
  type Gap = 'accountManager' | 'team' | 'site' | 'primaryContact' | 'approver' | 'contract';
  /** A customer begun with `onboarding: 'start'`, complete for go-live but for `gap`: the account manager, a serving team, an active site, a primary contact, a covering contract (services and a 24x7 policy) and, with `approver`, a portal user who may not approve. */
  const onboardingCustomer = async (gap: Gap | null, name: string) => {
    const customer = await asAdmin((ctx) => createCustomer(ctx, { name, accountManagerId: gap === 'accountManager' ? undefined : fx.admin.id, onboarding: 'start' }));
    fx.createdCustomerIds.push(customer.id);
    await withSystem(async (tx) => {
      if (gap !== 'team') await tx.insert(schema.customerTeams).values({ customerId: customer.id, teamId: fx.deskTeamId }).onConflictDoNothing();
      if (gap !== 'site') await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true });
      if (gap !== 'primaryContact') await tx.insert(schema.contacts).values({ customerId: customer.id, name: `Primary ${name}`, email: `primary.${unique('c')}@example.test`, isPrimary: true });
    });
    if (gap !== 'contract') await asAdmin((ctx) => createContract(ctx, { customerId: customer.id, name: `Pair contract ${fx.suffix}`, status: 'active', startDate: '2026-01-01', endDate: '2099-12-31', slaPolicyId: fx.policy24x7Id, services: [{ serviceId: fx.serviceId }] }));
    if (gap === 'approver') {
      // A portal user who may not approve: rule 46 bites only once the customer has portal users (its welcome waits: the customer is not live).
      const r = await asAdmin((ctx) => createUser(ctx, { email: `pair.portal.${unique('u')}@example.test`, name: `Pair portal user ${fx.suffix}`, userType: 'customer', customerId: customer.id, roleIds: [{ roleId: fx.customerUserRoleId, customerId: customer.id }] }));
      fx.createdUserIds.push(r.user.id);
    }
    return customer;
  };
  const goLivePair = (gap: Gap, expectMissing: string[]): EnforcementPair => {
    const name = `Pair go-live ${gap} ${fx.suffix}`;
    return namedPair(async () => {
      const customer = await onboardingCustomer(gap, name);
      return asAdmin((ctx) => completeOnboarding(ctx, customer.id));
    }, expectMissing, name);
  };
  /** A draft on a live customer of its own (so the fixture customer keeps no contract for rule 44), activated: 47, 48 and 60 read what the draft lacks. */
  const activationPair = (draft: { slaPolicyId?: string; services?: { serviceId: string }[] }, expectMissing: string[]): EnforcementPair => {
    const name = `Pair draft ${expectMissing[0]} ${fx.suffix}`;
    return namedPair(async () => {
      const customer = await asAdmin((ctx) => createCustomer(ctx, { name: `Pair contract customer ${fx.suffix}`, onboarding: 'skip' }));
      fx.createdCustomerIds.push(customer.id);
      const contract = await asAdmin((ctx) => createContract(ctx, { customerId: customer.id, name, status: 'draft', startDate: '2026-01-01', endDate: '2099-12-31', ...draft }));
      return asAdmin((ctx) => activateContract(ctx, contract.id));
    }, expectMissing, name);
  };
  const engineerWithoutTeam = namedPair(async () => {
    const r = await asAdmin((ctx) => createUser(ctx, { email: `pair.engineer.${unique('u')}@example.test`, name: `Pair engineer ${fx.suffix}`, userType: 'msp', roleIds: [{ roleId: fx.engineerRoleId }], sendWelcome: false }));
    fx.createdUserIds.push(r.user.id);
    return r;
  }, ['a team'], `Pair engineer ${fx.suffix}`);

  return {
    // 1. No classification at all (the area alone is tested in tickets.test.ts: a root never counts).
    'enforcement.ticket_classification_required': pair({ categoryId: null, subcategoryId: null }, ['classification']),
    // 2. An explicit priority does not stand in for the matrix on an incident.
    'enforcement.ticket_impact_urgency_required': pair({ impactId: null, urgencyId: null, priorityId: fx.p1 }, ['impact', 'urgency']),
    // 3. Neither a contact nor a portal user.
    'enforcement.ticket_requester_required': pair({ requesterContactId: null, requesterUserId: null }, ['a requester']),
    // 4. An empty description.
    'enforcement.ticket_description_required': pair({ description: '' }, ['a description']),
    // 5. A security-domain classification with no severity (a general classification on a SOC service is the tickets.test.ts case).
    'enforcement.security_severity_required': pair({ categoryId: fx.socCategory, subcategoryId: null, securitySeverityId: null }, ['security severity']),
    // 62. The companion: five characters fail the shipped minimum of ten and pass once the minimum is relaxed to 0 (the rule itself still asks for a character).
    'enforcement.ticket_description_min_chars': pair({ description: 'short' }, ['a description']),

    // 6. Into work with neither a team (the fallback is cleared) nor an engineer.
    'enforcement.team_before_work': statePair(async () => {
      const t = await ready('Pair team', {}, { engineer: false });
      await set(t.id, { assignedTeamId: null, assigneeId: null });
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('in_progress') }));
    }, ['a team']),
    // 7. Resolved with notes but no code (the status endpoint: the resolve endpoint's default code is the relaxed path).
    'enforcement.resolution_code_required': statePair(async () => {
      const t = await ready('Pair code');
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('resolved'), resolutionNotes: 'Replaced the failed line card; traffic restored.' }));
    }, ['a resolution code']),
    // 8. Resolved with a code and a comment but no notes: the comment stands in only when the rule is relaxed.
    'enforcement.resolution_notes_required': statePair(async () => {
      const t = await ready('Pair notes');
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('resolved'), resolutionCodeId: fx.resolutionCodeFixed, comment: 'All sorted now.' }));
    }, ['resolution notes']),
    // 9. Closed by staff without a closure code (relaxed, the default code stands in again).
    'enforcement.close_code_required': statePair(async () => {
      const t = await ready('Pair close');
      await resolve(t.id);
      return asAdmin((ctx) => closeTicket(ctx, t.id, {}));
    }, ['a closure code']),
    // 10. Classified to the area alone (the portal's "Not sure") when resolving.
    'enforcement.classification_before_resolve': statePair(async () => {
      const t = await ready('Pair classification');
      await set(t.id, { categoryId: fx.networkRoot, subcategoryId: null });
      return resolve(t.id);
    }, ['classification']),
    // 11. A P1 with no configuration item or asset while the customer has a register.
    'enforcement.ci_before_resolve': statePair(async () => {
      const t = await ready('Pair ci', { primaryCiId: null });
      return resolve(t.id);
    }, ['the affected configuration item']),
    // 12. Resolving with the fallback team but no engineer.
    'enforcement.assignee_before_resolve': statePair(async () => {
      const t = await ready('Pair engineer', {}, { engineer: false });
      return resolve(t.id);
    }, ['an engineer']),
    // 13. One open task.
    'enforcement.open_tasks_block_resolve': statePair(async () => {
      const t = await ready('Pair tasks');
      await asAdmin((ctx) => createTask(ctx, t.id, { title: 'Replace the line card' }));
      return resolve(t.id);
    }, ['open tasks'], 1),
    // 17. A normal change scheduled before it is approved (its plans, window and risk level are there).
    'enforcement.change_approval_before_scheduled': statePair(async () => {
      const t = await readyChange('Pair approval');
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('scheduled') }));
    }, ['approval']),

    // ---- the change, problem and approval rules (commit 5).
    // 14. Approval asked on a change whose justification is missing (the plans and the risk level are there; the CAB workflow has no customer step).
    'enforcement.change_assessment_required': statePair(async () => {
      const t = await readyChange('Pair assessment', { change: { justification: null } });
      return asAdmin((ctx) => requestApproval(ctx, t.id, { purpose: 'Approve the firmware window' }));
    }, ['the justification']),
    // 15. An approved change scheduled without its backout plan.
    'enforcement.change_plans_required': statePair(async () => {
      const t = await readyChange('Pair plans', { approved: true, change: { backoutPlan: null } });
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('scheduled') }));
    }, ['the backout plan']),
    // 18. An approved change scheduled without a window.
    'enforcement.change_window_before_scheduled': statePair(async () => {
      const t = await readyChange('Pair window', { approved: true, change: { scheduledStart: null, scheduledEnd: null } });
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('scheduled') }));
    }, ['the planned start', 'the planned end']),
    // 20. An approved high-risk change started with no CAB meeting on its record.
    'enforcement.change_cab_before_implementing': statePair(async () => {
      const t = await readyChange('Pair cab', { approved: true, riskLevel: 'high' });
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('implementing') }));
    }, ['a CAB meeting']),
    // 21. Marked implemented with resolution notes but nothing of what was done or when.
    'enforcement.change_implementation_notes_required': statePair(async () => {
      const t = await readyChange('Pair implementation', { approved: true });
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('implemented'), resolutionNotes: 'Done as planned.' }));
    }, ['implementation notes', 'the actual start', 'the actual end']),
    // 22. An implemented normal change closed before its review.
    'enforcement.change_pir_required': statePair(async () => {
      const t = await readyChange('Pair review', { approved: true });
      await asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('implemented'), ...implementationRecord }));
      return asAdmin((ctx) => closeTicket(ctx, t.id, { closureCodeId: fx.closureCodeConfirmed }));
    }, ['the review outcome', 'the review notes']),
    // 23. A problem moved to Root Cause Identified with no root cause recorded.
    'enforcement.problem_root_cause_required': statePair(async () => {
      const t = await readyProblem('Pair root cause');
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('root_cause_identified') }));
    }, ['the root cause']),
    // 24. A problem with its root cause moved to Known Error with no workaround.
    'enforcement.problem_workaround_required': statePair(async () => {
      const t = await readyProblem('Pair workaround');
      await asAdmin((ctx) => updateProblemDetails(ctx, t.id, { rootCause: 'The antivirus scan overlaps the backup window.' }));
      return asAdmin(async (ctx) => changeStatus(ctx, t.id, { statusId: await statusId('known_error') }));
    }, ['the workaround']),
    // 25. A problem resolved with a code, notes and an engineer but no permanent fix and no fix change.
    'enforcement.problem_fix_before_resolve': statePair(async () => {
      const t = await readyProblem('Pair fix', { engineer: true });
      return asAdmin((ctx) => resolveTicket(ctx, t.id, { resolutionCodeId: fx.resolutionCodeFixed, resolutionNotes: 'Scan window moved; backups succeed.' }));
    }, ['the permanent fix']),
    // 26. Approval asked with no purpose on a change that carries everything else.
    'enforcement.approval_purpose_required': statePair(async () => {
      const t = await readyChange('Pair purpose');
      return asAdmin((ctx) => requestApproval(ctx, t.id, {}));
    }, ['a purpose']),
    // 27. Staff ask the customer's approval while nobody at the fixture's organisation may approve (relaxed, the fallback workflow takes it).
    'enforcement.approval_customer_approver_required': {
      ...statePair(async () => {
        const t = await ready('Pair approver');
        return asAdmin((ctx) => requestApproval(ctx, t.id, { approver: { kind: 'customer' }, purpose: 'Approve the replacement line card' }));
      }, ['someone who may approve']),
      messageVars: () => ({ number: last.number, customer: `Enforcement Customer ${fx.suffix}`, name: 'Service manager approval' }),
    },
    // 28. An active workflow saved with a step addressed to a user that names nobody (relaxed, it is saved half-built).
    'enforcement.workflow_steps_complete': {
      ...statePair(async () => {
        const row = (await asAdmin((ctx) => createConfig(ctx, 'approval-workflows', { name: `Pair workflow ${fx.suffix} ${Date.now()}`, steps: [{ name: 'Manager', approverType: 'user', approverRef: null, required: 'any' }], isActive: true }))) as { id: string };
        fx.createdWorkflowIds.push(row.id);
        return row;
      }, ['user'], 1),
      messageVars: () => ({ count: 1 }),
    },
    // 29. The administrator, no service manager, decides a step addressed to that role with neither the flag nor a note.
    'enforcement.approve_on_behalf_note_required': statePair(async () => {
      const t = await ready('Pair on behalf');
      const started = await asAdmin((ctx) => requestApproval(ctx, t.id, { approver: { kind: 'role', ref: 'service_manager' }, purpose: 'Approve the overtime call-out' }));
      const step = started.items.find((a) => a.status === 'pending')!;
      return asAdmin((ctx) => decide(ctx, t.id, step.id, 'approved', null));
    }, ['approve on behalf', 'a note']),

    // ---- configuration completeness (commit 6): a configuration row saved incomplete; the relaxed pass saves it and the fixture drops it.
    // 30. An active item without a fulfilment team (it has its category, so the team rule alone refuses).
    'enforcement.catalog_item_team_required': namedPair(async () => {
      const item = await asAdmin((ctx) => createItem(ctx, { key: unique('pair_team'), name: `Pair item team ${fx.suffix}`, ticketCategoryId: fx.firewallCategory }));
      fx.createdItemIds.push(item.id);
      return item;
    }, ['a team'], `Pair item team ${fx.suffix}`),
    // 31. An active item with a team but no ticket category.
    'enforcement.catalog_item_category_required': namedPair(async () => {
      const item = await asAdmin((ctx) => createItem(ctx, { key: unique('pair_category'), name: `Pair item category ${fx.suffix}`, teamId: fx.deskTeamId }));
      fx.createdItemIds.push(item.id);
      return item;
    }, ['a ticket category'], `Pair item category ${fx.suffix}`),
    // 32. An active service without a default team.
    'enforcement.service_team_required': namedPair(async () => {
      const svc = await asAdmin((ctx) => createService(ctx, { name: `Pair service ${fx.suffix}`, key: unique('pair_svc') }));
      fx.createdServiceIds.push(svc.id);
      return svc;
    }, ['a default team'], `Pair service ${fx.suffix}`),
    // 33. A configuration item made by hand without an owner team (the customer's rows cascade).
    'enforcement.ci_owner_required': namedPair(() => asAdmin((ctx) => createCi(ctx, { customerId: fx.customerId, siteId: fx.siteId, typeId: fx.ciTypeId, name: `Pair CI ${fx.suffix}` })), ['an owner team'], `Pair CI ${fx.suffix}`),
    // 35. A scheduled visit completed with its one required checklist item untouched (the missing words are the items' names).
    'enforcement.visit_checklist_complete': {
      refuse: async () => {
        const v = await asAdmin((ctx) => createVisit(ctx, { customerId: fx.customerId, siteId: fx.siteId, typeId: fx.visitTypeId, title: `Pair visit ${fx.suffix}`, engineerId: fx.admin.id, scheduledStart: new Date(Date.now() - 2 * 3_600_000), scheduledEnd: new Date(Date.now() - 3_600_000), checklist: [{ item: 'Safety briefing', required: true }, { item: 'Photos', required: false }] }));
        last = v;
        return asAdmin((ctx) => completeVisit(ctx, v.id, { workSummary: 'Replaced the line card and tested the uplinks.' }));
      },
      relaxed() {
        return this.refuse();
      },
      expectMissing: ['Safety briefing'],
      messageVars: () => ({ count: 1, number: last.number }),
    },
    // 36. A programme that visits (the default) with no site.
    'enforcement.pm_program_site_required': namedPair(() => asAdmin((ctx) => createProgram(ctx, { name: `Pair programme ${fx.suffix}`, customerId: fx.customerId, frequency: 'quarterly', startDate: '2026-01-01', leadDays: 14, graceDays: 7, checklist: [{ item: 'Clean filters', required: true }] })), ['a site'], `Pair programme ${fx.suffix}`),
    // 39. Declared from the panel with no commander named (relaxed, the assignee stands in as before).
    'enforcement.major_commander_required': statePair(async () => {
      const t = await ready('Pair commander');
      return asAdmin((ctx) => declareMajor(ctx, t.id, { reason: 'Site-wide outage' }));
    }, ['an incident commander']),
    // 40. A major incident resolved and closed before its post-incident review.
    'enforcement.major_review_before_close': statePair(async () => {
      const t = await ready('Pair review');
      await asAdmin((ctx) => declareMajor(ctx, t.id, { reason: 'Site-wide outage', commanderUserId: fx.admin.id, notify: false }));
      await resolve(t.id);
      return asAdmin((ctx) => closeTicket(ctx, t.id, { closureCodeId: fx.closureCodeConfirmed }));
    }, ['the post-incident review']),
    // 49. A staff user created with no role.
    'enforcement.user_role_required': namedPair(async () => {
      const r = await asAdmin((ctx) => createUser(ctx, { email: `pair.norole.${unique('u')}@example.test`, name: `Pair user ${fx.suffix}`, userType: 'msp', sendWelcome: false }));
      fx.createdUserIds.push(r.user.id);
      return r;
    }, ['a role'], `Pair user ${fx.suffix}`),
    // 50. A team created with no manager.
    'enforcement.team_manager_required': namedPair(async () => {
      const team = await asAdmin((ctx) => createTeam(ctx, { key: unique('pair_team'), name: `Pair team ${fx.suffix}` }));
      fx.createdTeamIds.push(team.id);
      return team;
    }, ['a manager'], `Pair team ${fx.suffix}`),
    // 51. An active assignment rule under the team strategy with no team.
    'enforcement.assignment_rule_team_required': namedPair(async () => {
      const row = (await asAdmin((ctx) => createConfig(ctx, 'assignment-rules', { name: `Pair rule ${fx.suffix}`, conditions: { ticketTypes: ['request'] }, strategy: 'team', isActive: true }))) as { id: string };
      fx.createdRuleIds.push(row.id);
      return row;
    }, ['a team'], `Pair rule ${fx.suffix}`),
    // 56. An engineer (a role in `enforcement.msp_user_team_roles`) created in no team; 57 registers through it: an empty roles list reaches nobody.
    'enforcement.msp_user_team_required': engineerWithoutTeam,
    'enforcement.msp_user_team_roles': engineerWithoutTeam,
    // 41, 42, 43, 58, 46, 61. Go-live on a customer complete but for the one item; the refusal carries that item's rule and names the customer.
    'enforcement.customer_account_manager_required': goLivePair('accountManager', ['an account manager']),
    'enforcement.customer_site_required': goLivePair('site', ['a site']),
    'enforcement.customer_contact_required': goLivePair('primaryContact', ['a primary contact']),
    'enforcement.customer_team_required': goLivePair('team', ['a team']),
    'enforcement.customer_approver_required': goLivePair('approver', ['someone who may approve']),
    'enforcement.customer_contract_required': goLivePair('contract', ['an active contract']),
    // 47, 48, 60. Activating a draft: no services; services but no policy anywhere; a business-hours policy with no support hours (a 24x7 policy needs none).
    'enforcement.contract_services_required': activationPair({ slaPolicyId: fx.policy24x7Id }, ['covered services']),
    'enforcement.contract_sla_required': activationPair({ services: [{ serviceId: fx.serviceId }] }, ['an SLA policy']),
    'enforcement.contract_support_hours_required': activationPair({ slaPolicyId: fx.policy9x5Id, services: [{ serviceId: fx.serviceId }] }, ['support hours']),
    // 44. A staff incident on the (live) fixture customer, which has no contract: `warn` (the default) creates it flagged; `refuse` refuses; `none` creates it plain.
    'enforcement.customer_contract_before_tickets': { ...pair({}, ['an active contract'], 'refuse'), messageVars: () => ({ name: `Enforcement Customer ${fx.suffix}` }) },
    // 59. A staff incident on a customer still being set up: `portal` (the default) creates it flagged; `all` refuses it; `none` creates it plain.
    'enforcement.customer_live_before_tickets': {
      refuse: async () => {
        const name = `Pair not live ${fx.suffix}`;
        const customer = await onboardingCustomer(null, name);
        const [site] = await withSystem((tx) => tx.select({ id: schema.sites.id }).from(schema.sites).where(eq(schema.sites.customerId, customer.id)).limit(1));
        const [contact] = await withSystem((tx) => tx.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.customerId, customer.id)).limit(1));
        last = { number: name };
        return create({ ...completeIncident(fx, 'Pair not live'), customerId: customer.id, siteId: site!.id, requesterContactId: contact!.id });
      },
      relaxed() {
        return this.refuse();
      },
      expectMissing: ['a completed setup'],
      under: 'all',
      messageVars: () => ({ name: last.number }),
    },
  };
}
