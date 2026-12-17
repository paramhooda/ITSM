import { and, asc, eq, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { ENFORCEMENT_RULES, enforcementFieldLabels, enforcementMessage, missingLine, type Enforcement, type EnforcementKey } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import type { Ctx } from '@/core/context';
import { ValidationError } from '@/core/errors';
import { loadEnforcement, refuseMissing } from '@/modules/config/enforcement';
import { COVERING_STATUSES } from '@/modules/contracts/schemas';
import { todayStr } from '@/modules/contracts/common';
import { activateContract, policyNeedsSupportHours } from '@/modules/contracts/service';
import { sendWelcomeNow } from '@/modules/iam/service';
import { customerApproverIds } from './approvers';

/**
 * Customer onboarding: one pure completeness computation (`onboardingOf`) behind
 * `GET /customers/:id/onboarding`, read by the Setup strip, the list column, the
 * overview counter and the stepper; the go-live transaction (`completeOnboarding`);
 * and the one predicate the ticket and portal guards share (`assertCustomerLive`).
 *
 * A customer is live once `customers.onboarding_completed_at` is set and its status
 * is not `prospect`. The column default grandfathers every row that predates the
 * flow, so an existing customer reads complete and still computes its items (the
 * strip can say "Live · 2 recommended items" without blocking anything). A required
 * item whose `enforcement.*` key is relaxed becomes recommended on the same row
 * (amber, never blocking).
 */

export type OnboardingStep = 1 | 2 | 3 | 4 | 5;
export type OnboardingStatus = 'complete' | 'onboarding' | 'prospect' | 'skipped';

export interface OnboardingItem {
  key: string;
  label: string;
  /** Blocks go-live when not done (false for a recommended item, or a required one whose rule is relaxed). */
  required: boolean;
  done: boolean;
  count?: number;
  step: OnboardingStep;
  /** Where to fix it: the stepper step (`/customers/:id/setup?step=n`). */
  to: string;
  rule?: EnforcementKey;
  /** One line of context ("Draft CTR-2026-0021 ready to activate"). */
  detail?: string;
}

export interface OnboardingContractInput {
  id: string;
  number: string;
  name: string;
  status: string;
  startDate: string;
  endDate: string;
  slaPolicyId: string | null;
  supportHoursCalendarId: string | null;
  /** Whether the contract-level policy (or its absence) runs on business hours, so support hours must be named somewhere. */
  policyNeedsHours: boolean;
  services: { slaPolicyId: string | null; supportHoursCalendarId: string | null; policyNeedsHours: boolean | null }[];
  scopeCount: number;
  entitlementCount: number;
  hasAgreement: boolean;
  matrixRows: number;
}

export interface OnboardingInput {
  customer: {
    id: string;
    name: string;
    statusKey: string | null;
    isActive: boolean;
    onboardingCompletedAt: Date | string | null;
    accountManagerId: string | null;
    legalName?: string | null;
    address?: Record<string, string> | null;
    /** Stamped without the checks (`customer.onboarding.skip`). */
    skipped?: boolean;
  };
  sites: { isActive: boolean; isPrimary: boolean }[];
  contacts: { isActive: boolean; isPrimary: boolean; escalationLevel: number | null; userId?: string | null }[];
  /** `canApprove` from the one `canApproveFor` predicate the approvals planner uses. */
  users: { status: string; canApprove: boolean }[];
  teams: { id: string }[];
  contracts: OnboardingContractInput[];
  enforcement: Enforcement;
  today: string;
}

export interface OnboardingState {
  status: OnboardingStatus;
  completedAt: string | null;
  live: boolean;
  items: OnboardingItem[];
  missingRequired: string[];
  missingRecommended: string[];
  /** Over the required items; 100 when complete or when nothing is required. */
  pct: number;
  /** The first step with a missing required item; 6 (review and go-live) when none. */
  nextStep: OnboardingStep | 6;
  /** The contract go-live would activate when none is named: the sole draft while nothing covers. */
  activatable: { id: string; number: string; name: string } | null;
  /** Live contracts (covering statuses, in or before term) and drafts, for the go-live choice. */
  contracts: { covering: { id: string; number: string; name: string; startDate: string }[]; drafts: { id: string; number: string; name: string; startDate: string }[] };
}

/** A contract that is live and covers today or will (a future start counts: it is active and will cover; the ticket rule reads the start date). */
export const isCoveringContract = (c: { status: string; endDate: string }, today: string) => (COVERING_STATUSES as string[]).includes(c.status) && c.endDate >= today;

/** Live: set up (or skipped) and not parked as a prospect. */
export const isCustomerLive = (c: { onboardingCompletedAt: Date | string | null; statusKey?: string | null }) => !!c.onboardingCompletedAt && c.statusKey !== 'prospect';

/** The customer's status option is the `prospect` key (a prospect is never live, stamp or not); a condition on a `customers` row. */
export const CUSTOMER_PROSPECT_SQL = sql`exists (select 1 from ${schema.configOptions} o where o.id = ${schema.customers.statusId} and o.key = 'prospect')`;
/** The SQL twin of `isCustomerLive` on a `customers` row: the list filters, the summary counts and the attention counters read it. */
export const CUSTOMER_LIVE_SQL = sql`(${schema.customers.onboardingCompletedAt} is not null and not ${CUSTOMER_PROSPECT_SQL})`;

const CONTRACT_ITEM_KEYS = ['contract', 'contract_services', 'contract_sla', 'contract_hours'];

/** The SQL twin of `isCoveringContract` for a customer id: a contract in a covering status whose end date is today or later (a future start counts). */
export const customerHasCoveringContractSql = (customerId: AnyColumn | SQL) =>
  sql`exists (select 1 from ${schema.contracts} cc where cc.customer_id = ${customerId} and cc.status in (${sql.join((COVERING_STATUSES as readonly string[]).map((s) => sql`${s}`), sql`, `)}) and cc.end_date >= current_date)`;

/**
 * A ticket whose customer is still not live (being set up, or a prospect): the Onboarding counter and its door
 * (`/tickets?onboarding=true`) read the creation-time flag and this, so a ticket raised during setup leaves the
 * counter when the customer goes live (the chip keeps saying it was raised while the customer was being set up).
 */
export const ticketCustomerNotLiveSql = (customerId: AnyColumn | SQL) => sql`exists (select 1 from ${schema.customers} where ${schema.customers.id} = ${customerId} and not ${CUSTOMER_LIVE_SQL})`;

export function onboardingOf(input: OnboardingInput): OnboardingState {
  const { customer, enforcement: enf, today } = input;
  const to = (step: OnboardingStep) => `/customers/${customer.id}/setup?step=${step}`;
  const on = (rule: EnforcementKey) => enf[rule] === true;
  const items: OnboardingItem[] = [];
  const push = (item: Omit<OnboardingItem, 'to'> & { to?: string }) => items.push({ ...item, to: item.to ?? to(item.step) });

  // ---- step 1: details
  push({ key: 'account_manager', label: 'Account manager', step: 1, rule: 'enforcement.customer_account_manager_required', required: on('enforcement.customer_account_manager_required'), done: !!customer.accountManagerId });
  push({ key: 'teams', label: 'Serving team', step: 1, rule: 'enforcement.customer_team_required', required: on('enforcement.customer_team_required'), done: input.teams.length > 0, count: input.teams.length });
  push({ key: 'legal_name', label: 'Legal name', step: 1, required: false, done: !!customer.legalName?.trim() });
  const address = customer.address ?? {};
  push({ key: 'address', label: 'Address', step: 1, required: false, done: Object.values(address).some((v) => typeof v === 'string' && v.trim() !== '') });

  // ---- step 2: sites and contacts
  const sites = input.sites.filter((s) => s.isActive);
  const contacts = input.contacts.filter((c) => c.isActive);
  push({ key: 'site', label: 'Active site', step: 2, rule: 'enforcement.customer_site_required', required: on('enforcement.customer_site_required'), done: sites.length > 0, count: sites.length });
  const primaries = contacts.filter((c) => c.isPrimary);
  push({ key: 'primary_contact', label: 'Primary contact', step: 2, rule: 'enforcement.customer_contact_required', required: on('enforcement.customer_contact_required'), done: primaries.length > 0, count: contacts.length });
  const levels = new Set(contacts.map((c) => c.escalationLevel).filter((l): l is number => l != null));
  push({ key: 'escalation_contacts', label: 'Escalation contacts (levels 1 and 2)', step: 2, required: false, done: levels.has(1) && levels.has(2), count: levels.size });

  // ---- step 3: portal users
  const users = input.users.filter((u) => u.status === 'active');
  push({ key: 'portal_user', label: 'Portal user', step: 3, required: false, done: users.length > 0, count: users.length });
  const approvers = users.filter((u) => u.canApprove).length;
  // 46 applies only when the customer has portal users: a portal-less customer never invents a user to go live (its approvals fall back to staff and are counted); the item reads amber.
  push({ key: 'approver', label: 'Someone who may approve', step: 3, rule: 'enforcement.customer_approver_required', required: on('enforcement.customer_approver_required') && users.length > 0, done: approvers > 0, count: approvers, detail: users.length === 0 ? 'No portal users yet; approvals fall back to the staff workflow' : undefined });
  push({ key: 'primary_contact_user', label: 'Portal user for the primary contact', step: 3, required: false, done: primaries.length > 0 && primaries.every((c) => !!c.userId) });

  // ---- steps 4 and 5: the contract
  const covering = input.contracts.filter((c) => isCoveringContract(c, today));
  const drafts = input.contracts.filter((c) => c.status === 'draft');
  const activatable = covering.length === 0 && drafts.length === 1 ? drafts[0]! : null;
  const target = covering[0] ?? drafts[0] ?? null;
  const contractDetail = covering.length ? (covering[0]!.startDate > today ? `${covering[0]!.number} starts on ${covering[0]!.startDate}` : undefined) : activatable ? `Draft ${activatable.number} ready to activate` : drafts.length > 1 ? `${drafts.length} drafts: name the one to activate` : undefined;
  push({ key: 'contract', label: 'Active contract', step: 4, rule: 'enforcement.customer_contract_required', required: on('enforcement.customer_contract_required'), done: covering.length > 0, count: input.contracts.length, detail: contractDetail });
  if (target) {
    const services = target.services;
    const slaCovered = !!target.slaPolicyId || (services.length > 0 && services.every((s) => !!s.slaPolicyId));
    push({ key: 'contract_sla', label: 'SLA policy on the contract', step: 4, rule: 'enforcement.contract_sla_required', required: on('enforcement.contract_sla_required'), done: slaCovered, detail: target.number });
    const hoursNamed = services.length ? services.every((s) => !!(s.supportHoursCalendarId ?? target.supportHoursCalendarId) || !(s.policyNeedsHours ?? target.policyNeedsHours)) : !!target.supportHoursCalendarId || !target.policyNeedsHours;
    push({ key: 'contract_hours', label: 'Support hours on the contract', step: 4, rule: 'enforcement.contract_support_hours_required', required: on('enforcement.contract_support_hours_required'), done: hoursNamed, detail: target.number });
    push({ key: 'contract_services', label: 'Covered services', step: 5, rule: 'enforcement.contract_services_required', required: on('enforcement.contract_services_required'), done: services.length > 0, count: services.length, detail: target.number });
    push({ key: 'scope', label: 'Scope lines', step: 5, required: false, done: target.scopeCount > 0, count: target.scopeCount });
    push({ key: 'entitlements', label: 'Entitlements', step: 5, required: false, done: target.entitlementCount > 0, count: target.entitlementCount });
    push({ key: 'matrix', label: 'Escalation matrix', step: 5, required: false, done: target.matrixRows > 0, count: target.matrixRows });
    push({ key: 'agreement', label: 'Signed agreement', step: 5, required: false, done: target.hasAgreement });
  }

  const completedAt = customer.onboardingCompletedAt ? new Date(customer.onboardingCompletedAt).toISOString() : null;
  // A prospect is never live, stamp or not: it reads as a prospect before the stamp is consulted.
  const status: OnboardingStatus = customer.statusKey === 'prospect' ? 'prospect' : completedAt ? (customer.skipped ? 'skipped' : 'complete') : 'onboarding';
  const live = isCustomerLive({ onboardingCompletedAt: customer.onboardingCompletedAt, statusKey: customer.statusKey });
  const required = items.filter((i) => i.required);
  const missingRequired = required.filter((i) => !i.done).map((i) => i.label);
  const missingRecommended = items.filter((i) => !i.required && !i.done).map((i) => i.label);
  const pct = live ? 100 : required.length === 0 ? 100 : Math.round((required.filter((i) => i.done).length / required.length) * 100);
  const nextStep = (required.find((i) => !i.done)?.step ?? 6) as OnboardingStep | 6;
  const brief = (c: OnboardingContractInput) => ({ id: c.id, number: c.number, name: c.name, startDate: c.startDate });
  return {
    status,
    completedAt,
    live,
    items,
    missingRequired,
    missingRecommended,
    pct,
    nextStep,
    activatable: activatable ? { id: activatable.id, number: activatable.number, name: activatable.name } : null,
    contracts: { covering: covering.map(brief), drafts: drafts.map(brief) },
  };
}

// ---------------------------------------------------------------- loading

export const SKIP_ACTION = 'onboarding.skip';
export const COMPLETE_ACTION = 'onboarding.complete';
export const START_ACTION = 'onboarding.start';

/** The id of an active `customer_status` option by key (`onboarding`, `active`), null when the option is gone. */
async function statusOptionId(tx: Tx, key: string): Promise<string | null> {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'customer_status'), eq(schema.configOptions.key, key), eq(schema.configOptions.isActive, true))).limit(1);
  return row?.id ?? null;
}

/**
 * The status guard of a customer that is not live (`PATCH /customers/:id` and the create path share its words): while a
 * customer is being set up or parked, its status is the setup's (Onboarding or Prospect) and moves to Active only at
 * go-live; a live customer cannot be parked as a prospect (it would leave the portal and the tickets without a go-live).
 * Moving a not-live customer to Onboarding clears a stale stamp, so a parked customer always goes live through the checks.
 */
export async function assertStatusChange(tx: Tx, customer: { name: string; onboardingCompletedAt: Date | string | null; statusId: string | null }, statusId: string | null): Promise<{ clearStamp: boolean }> {
  if (statusId === customer.statusId) return { clearStamp: false };
  const [fromKey, toKey] = await Promise.all([customerStatusKey(tx, customer.statusId), customerStatusKey(tx, statusId)]);
  const live = isCustomerLive({ onboardingCompletedAt: customer.onboardingCompletedAt, statusKey: fromKey });
  if (!live && toKey !== 'onboarding' && toKey !== 'prospect') throw new ValidationError(`${customer.name} is still being set up; its status moves to Active at go-live`, { rule: 'onboarding', missing: ['a completed setup'], fields: ['statusId'] });
  if (live && toKey === 'prospect') throw new ValidationError(`${customer.name} is live; a live customer cannot be parked as a prospect`, { rule: 'onboarding', missing: [], fields: ['statusId'] });
  return { clearStamp: !live && toKey === 'onboarding' && !!customer.onboardingCompletedAt };
}

/**
 * "Start onboarding" on a prospect: the status moves from Prospect to Onboarding (a stale stamp is cleared), audited
 * `onboarding.start`. Refused on a live customer; a customer already onboarding is answered unchanged.
 */
export async function startOnboarding(ctx: Ctx, customerId: string) {
  const [customer] = await ctx.tx.select().from(schema.customers).where(eq(schema.customers.id, customerId)).limit(1);
  if (!customer) throw new ValidationError('Customer not found');
  ctx.requireCustomer(customerId);
  ctx.require('customers:manage', customerId);
  const statusKey = await customerStatusKey(ctx.tx, customer.statusId);
  if (isCustomerLive({ onboardingCompletedAt: customer.onboardingCompletedAt, statusKey })) throw new ValidationError(`${customer.name} is already live`, { rule: 'onboarding', missing: [], fields: [] });
  if (statusKey === 'onboarding' && !customer.onboardingCompletedAt) return { started: false };
  const onboarding = await statusOptionId(ctx.tx, 'onboarding');
  if (!onboarding) throw new ValidationError('The Onboarding customer status is missing; restore it under Administration → Options', { rule: 'onboarding', fields: ['statusId'] });
  await ctx.tx.update(schema.customers).set({ statusId: onboarding, onboardingCompletedAt: null, updatedAt: new Date() }).where(eq(schema.customers.id, customerId));
  await ctx.audit({ entityType: 'customer', entityId: customerId, entityLabel: `${customer.code} ${customer.name}`, action: START_ACTION, customerId, metadata: { from: statusKey } });
  return { started: true };
}

/** The customer's status option key (`active`, `onboarding`, `prospect`, …), null when the status is unset or the option is gone. */
export async function customerStatusKey(tx: Tx, statusId: string | null): Promise<string | null> {
  if (!statusId) return null;
  const [row] = await tx.select({ key: schema.configOptions.key }).from(schema.configOptions).where(eq(schema.configOptions.id, statusId)).limit(1);
  return row?.key ?? null;
}

/** Gathers what `onboardingOf` reads, under the caller's transaction (RLS applies; the customer must be visible). */
export async function loadOnboarding(ctx: Ctx, customerId: string): Promise<OnboardingState> {
  ctx.require('customers:read', customerId);
  ctx.requireCustomer(customerId);
  const tx = ctx.tx;
  const [customer] = await tx.select().from(schema.customers).where(eq(schema.customers.id, customerId)).limit(1);
  if (!customer) throw new ValidationError('Customer not found');
  const statusKey = await customerStatusKey(tx, customer.statusId);
  const [skipped] = customer.onboardingCompletedAt
    ? await tx.select({ id: schema.auditLog.id }).from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'customer'), eq(schema.auditLog.entityId, customerId), eq(schema.auditLog.action, SKIP_ACTION))).limit(1)
    : [];
  const sites = await tx.select({ isActive: schema.sites.isActive, isPrimary: schema.sites.isPrimary }).from(schema.sites).where(eq(schema.sites.customerId, customerId));
  const contacts = await tx.select({ isActive: schema.contacts.isActive, isPrimary: schema.contacts.isPrimary, escalationLevel: schema.contacts.escalationLevel, userId: schema.contacts.userId }).from(schema.contacts).where(eq(schema.contacts.customerId, customerId));
  const userRows = await tx.select({ id: schema.users.id, status: schema.users.status }).from(schema.users).where(and(eq(schema.users.customerId, customerId), eq(schema.users.userType, 'customer')));
  const approvers = await customerApproverIds(tx, customerId);
  const teams = await tx.select({ id: schema.customerTeams.teamId }).from(schema.customerTeams).where(eq(schema.customerTeams.customerId, customerId));
  const c = schema.contracts;
  const contractRows = await tx
    .select({ id: c.id, number: c.number, name: c.name, status: c.status, startDate: c.startDate, endDate: c.endDate, slaPolicyId: c.slaPolicyId, supportHoursCalendarId: c.supportHoursCalendarId, escalationMatrix: c.escalationMatrix })
    .from(c)
    .where(eq(c.customerId, customerId));
  const contractIds = contractRows.map((r) => r.id);
  const serviceRows = contractIds.length ? await tx.select({ contractId: schema.contractServices.contractId, slaPolicyId: schema.contractServices.slaPolicyId, supportHoursCalendarId: schema.contractServices.supportHoursCalendarId }).from(schema.contractServices).where(inArray(schema.contractServices.contractId, contractIds)) : [];
  const scopeRows = contractIds.length ? await tx.select({ contractId: schema.scopeItems.contractId, n: sql<number>`count(*)::int` }).from(schema.scopeItems).where(inArray(schema.scopeItems.contractId, contractIds)).groupBy(schema.scopeItems.contractId) : [];
  const entRows = contractIds.length ? await tx.select({ contractId: schema.contractEntitlements.contractId, n: sql<number>`count(*)::int` }).from(schema.contractEntitlements).where(inArray(schema.contractEntitlements.contractId, contractIds)).groupBy(schema.contractEntitlements.contractId) : [];
  const docRows = contractIds.length ? await tx.select({ entityId: schema.attachments.entityId }).from(schema.attachments).where(and(eq(schema.attachments.entityType, 'contract'), inArray(schema.attachments.entityId, contractIds), eq(schema.attachments.docType, 'agreement'))) : [];
  const needsHours = new Map<string | null, boolean>();
  const hoursOf = async (policyId: string | null) => {
    if (!needsHours.has(policyId)) needsHours.set(policyId, await policyNeedsSupportHours(tx, policyId));
    return needsHours.get(policyId)!;
  };
  const contracts: OnboardingContractInput[] = [];
  for (const r of contractRows) {
    const services = serviceRows.filter((s) => s.contractId === r.id);
    contracts.push({
      id: r.id,
      number: r.number,
      name: r.name,
      status: r.status,
      startDate: r.startDate,
      endDate: r.endDate,
      slaPolicyId: r.slaPolicyId,
      supportHoursCalendarId: r.supportHoursCalendarId,
      policyNeedsHours: await hoursOf(r.slaPolicyId),
      services: await Promise.all(services.map(async (s) => ({ slaPolicyId: s.slaPolicyId, supportHoursCalendarId: s.supportHoursCalendarId, policyNeedsHours: s.slaPolicyId ? await hoursOf(s.slaPolicyId) : null }))),
      scopeCount: scopeRows.find((x) => x.contractId === r.id)?.n ?? 0,
      entitlementCount: entRows.find((x) => x.contractId === r.id)?.n ?? 0,
      hasAgreement: docRows.some((d) => d.entityId === r.id),
      matrixRows: Array.isArray(r.escalationMatrix) ? r.escalationMatrix.length : 0,
    });
  }
  return onboardingOf({
    customer: { id: customer.id, name: customer.name, statusKey, isActive: customer.isActive, onboardingCompletedAt: customer.onboardingCompletedAt, accountManagerId: customer.accountManagerId, legalName: customer.legalName, address: customer.address, skipped: !!skipped },
    sites,
    contacts,
    users: userRows.map((u) => ({ status: u.status, canApprove: approvers.has(u.id) })),
    teams,
    contracts,
    enforcement: await loadEnforcement(tx),
    today: todayStr(),
  });
}

// ---------------------------------------------------------------- go-live

export interface CompleteOnboardingBody {
  /** The draft to activate (or the covering contract to keep) when the customer has more than one choice. */
  contractId?: string;
  /** Stamp the customer live without the checks (imports and migrations; audited). */
  skip?: boolean;
}

export interface OnboardingRefusalDetails {
  /**
   * The first missing item's `enforcement.*` key (so a refusal reads like every other rule's: the form marks the field,
   * the guard checks the pair), or `onboarding` when the missing item has no rule (a contract to name).
   */
  rule: EnforcementKey | 'onboarding';
  /** The first rule's missing words (the toast). */
  missing: string[];
  fields: string[];
  /** Every missing item's key, in step order (the stepper's links). */
  items: string[];
  /** The whole missing line (every item's label). */
  allMissing: string[];
  /** Every failing rule, for the form that prints them all. */
  rules: { rule: EnforcementKey | 'onboarding'; missing: string[]; fields: string[] }[];
  /** Set when go-live needs the body to name a contract: the drafts and the covering contracts to choose from. */
  choices?: OnboardingState['contracts'];
}

/**
 * The go-live refusal: the first missing item's rule template filled with the customer's name (its `details.rule` is
 * that key, as on every other refusal), then ". Missing: …" with every missing item when there is more than one.
 */
function refuseOnboarding(name: string, missing: OnboardingItem[], extra: Partial<OnboardingRefusalDetails> = {}): never {
  const first = missing[0]!;
  const labels = missing.map((i) => i.label);
  const fieldOf = (i: OnboardingItem) => (i.rule ? ENFORCEMENT_RULES[i.rule].fields[0] ?? i.key : i.key);
  const wordsOf = (i: OnboardingItem) => (i.rule ? enforcementFieldLabels([...ENFORCEMENT_RULES[i.rule].fields]) : [i.label]);
  const head = first.rule ? enforcementMessage(first.rule, { name, fields: wordsOf(first).join(', ') }) : `${name} cannot go live yet`;
  const message = missing.length === 1 && first.rule ? head : `${head}. ${missingLine(labels)}`;
  const details: OnboardingRefusalDetails = {
    rule: first.rule ?? 'onboarding',
    missing: wordsOf(first),
    fields: [fieldOf(first)],
    items: missing.map((i) => i.key),
    allMissing: labels,
    rules: missing.map((i) => ({ rule: i.rule ?? 'onboarding', missing: wordsOf(i), fields: [fieldOf(i)] })),
    ...extra,
  };
  throw new ValidationError(message, details);
}

/** Portal users of the customer whose welcome was deferred (`preferences.welcomePending`). */
async function pendingWelcomes(tx: Tx, customerId: string) {
  return tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(and(eq(schema.users.customerId, customerId), eq(schema.users.userType, 'customer'), eq(schema.users.status, 'active'), sql`coalesce(${schema.users.preferences} -> 'welcomePending', 'false'::jsonb) = 'true'::jsonb`));
}

/** The stamp, the status move (only from Onboarding or Prospect) and the welcomes: shared by go-live and skip. */
async function stampLive(ctx: Ctx, customer: typeof schema.customers.$inferSelect, statusKey: string | null) {
  const values: Partial<typeof schema.customers.$inferInsert> = { onboardingCompletedAt: new Date(), updatedAt: new Date() };
  let movedTo: string | null = null;
  if (statusKey === 'onboarding' || statusKey === 'prospect' || statusKey === null) {
    const active = await statusOptionId(ctx.tx, 'active');
    if (active) {
      values.statusId = active;
      movedTo = 'active';
    }
  }
  await ctx.tx.update(schema.customers).set(values).where(eq(schema.customers.id, customer.id));
  let welcomed = 0;
  for (const u of await pendingWelcomes(ctx.tx, customer.id)) {
    await sendWelcomeNow(ctx, u.id);
    welcomed++;
  }
  return { movedTo, welcomed };
}

/**
 * Go-live, in one transaction: recompute the checklist; refuse with the missing list when a required item is missing;
 * activate the draft named in the body, or the sole draft when nothing covers, otherwise refuse "name the contract";
 * `assertActivatable` applies (47, 48, 60); stamp `onboarding_completed_at`; move the status to Active only from
 * Onboarding or Prospect (a status an administrator set by hand is kept); queue one `user.welcome` per pending portal
 * user with a fresh temporary password; audit. `{ skip: true }` stamps without the checks for imports and migrations.
 */
export async function completeOnboarding(ctx: Ctx, customerId: string, body: CompleteOnboardingBody = {}) {
  const [customer] = await ctx.tx.select().from(schema.customers).where(eq(schema.customers.id, customerId)).limit(1);
  if (!customer) throw new ValidationError('Customer not found');
  ctx.requireCustomer(customerId);
  ctx.require('customers:manage', customerId);
  const statusKey = await customerStatusKey(ctx.tx, customer.statusId);
  // Live means stamped and not a prospect: a stamped prospect (parked after going live, or skipped as a prospect) goes live again through the checks.
  if (isCustomerLive({ onboardingCompletedAt: customer.onboardingCompletedAt, statusKey })) throw new ValidationError(`${customer.name} is already live`, { rule: 'onboarding', missing: [], fields: [], items: [], allMissing: [], rules: [] } satisfies OnboardingRefusalDetails);
  const label = `${customer.code} ${customer.name}`;

  if (body.skip) {
    const { movedTo, welcomed } = await stampLive(ctx, customer, statusKey);
    await ctx.audit({ entityType: 'customer', entityId: customerId, entityLabel: label, action: SKIP_ACTION, customerId, metadata: { statusMovedTo: movedTo, welcomed } });
    return { activated: null, welcomed, skipped: true, statusMovedTo: movedTo };
  }

  const before = await loadOnboarding(ctx, customerId);
  // Which contract, if any, this go-live activates: the one named, or the sole draft while nothing covers.
  let toActivate: string | null = null;
  if (body.contractId) {
    const named = [...before.contracts.drafts, ...before.contracts.covering].find((k) => k.id === body.contractId);
    if (!named) throw new ValidationError('Name a draft or a live contract of this customer', { rule: 'onboarding', missing: ['an active contract'], fields: ['contractId'], items: ['contract'], allMissing: ['an active contract'], rules: [], choices: before.contracts } satisfies OnboardingRefusalDetails);
    if (before.contracts.drafts.some((d) => d.id === named.id)) toActivate = named.id;
  } else if (before.activatable) {
    toActivate = before.activatable.id;
  } else if (before.contracts.drafts.length) {
    // A covering contract beside a draft, or several drafts: go-live will not guess which proposal should go live.
    throw new ValidationError(`${customer.name} has ${before.contracts.drafts.length === 1 ? 'a draft contract beside a live one' : `${before.contracts.drafts.length} draft contracts`}; name the contract to activate (or the live one to keep)`, { rule: 'onboarding', missing: ['the contract to activate'], fields: ['contractId'], items: ['contract'], allMissing: ['the contract to activate'], rules: [], choices: before.contracts } satisfies OnboardingRefusalDetails);
  }
  // Everything missing is refused first, with the whole list; only the contract item itself is left to the activation
  // (the draft's services, SLA policy and support hours are computed on that draft and listed here too).
  const blocking = before.items.filter((i) => i.required && !i.done && !(toActivate && i.key === 'contract'));
  if (blocking.length) refuseOnboarding(customer.name, blocking);

  let activated: { contractId: string; number: string } | null = null;
  if (toActivate) {
    const contract = await activateContract(ctx, toActivate);
    activated = { contractId: contract.id, number: contract.number };
  }
  const after = toActivate ? await loadOnboarding(ctx, customerId) : before;
  const stillMissing = after.items.filter((i) => i.required && !i.done);
  if (stillMissing.length) refuseOnboarding(customer.name, stillMissing);

  const { movedTo, welcomed } = await stampLive(ctx, customer, statusKey);
  await ctx.audit({ entityType: 'customer', entityId: customerId, entityLabel: label, action: COMPLETE_ACTION, customerId, metadata: { activated, welcomed, statusMovedTo: movedTo, recommendedMissing: after.missingRecommended } });
  return { activated, welcomed, skipped: false, statusMovedTo: movedTo };
}

// ---------------------------------------------------------------- the shared guard

export interface LiveCustomer {
  id: string;
  name: string;
  isActive: boolean;
  onboardingCompletedAt: Date | string | null;
  statusKey: string | null;
}

export interface AssertLiveOptions {
  /** `staff`: a ticket raised by staff, the assistant or a script; `portal`: a customer user's mutation on the portal. */
  door: 'staff' | 'portal';
  /** Integrations and preventive-maintenance tickets are never refused (they are flagged and counted). */
  exempt?: boolean;
}

export const LIVE_RULE = 'enforcement.customer_live_before_tickets' as const satisfies EnforcementKey;

/**
 * The one guard behind `customer_live_before_tickets` (59) and the fixed inactive-customer rule, shared by `createTicket`
 * and `resolvePortalCustomer`. A deactivated customer is refused on every door. A customer still being set up (or a
 * prospect) is refused on the portal door under `portal` and `all`, on the staff door under `all` only (unless exempt);
 * under `portal` the staff ticket is created flagged (`flag: true` → the Onboarding chip and the counter). `none` refuses
 * nothing and flags nothing. Pure: the caller loads the customer once and passes the enforcement it already holds.
 */
export function assertCustomerLive(customer: LiveCustomer, enf: Enforcement, opts: AssertLiveOptions): { live: boolean; flag: boolean } {
  if (!customer.isActive) {
    if (opts.door === 'portal') throw new ValidationError("Your organisation's portal is not available; contact your provider", { rule: 'customer_inactive', customerId: customer.id });
    throw new ValidationError(`${customer.name} is deactivated; reactivate it to raise a ticket`, { rule: 'customer_inactive', customerId: customer.id });
  }
  if (isCustomerLive(customer)) return { live: true, flag: false };
  const mode = enf[LIVE_RULE];
  if (mode === 'none') return { live: false, flag: false };
  if (opts.door === 'portal') throw new ValidationError("Your organisation's portal is not live yet", { rule: LIVE_RULE, missing: ['a completed setup'], fields: ['onboardingCompletedAt'], customerId: customer.id });
  if (mode === 'all' && !opts.exempt) refuseMissing(LIVE_RULE, ['onboardingCompletedAt'], { name: customer.name });
  return { live: false, flag: true };
}

// ---------------------------------------------------------------- what the guards would do (previews)

/** The customer row the guards read, with its status key; null when the id is not visible. */
export async function loadLiveCustomer(tx: Tx, customerId: string): Promise<LiveCustomer | null> {
  const [row] = await tx
    .select({ id: schema.customers.id, name: schema.customers.name, isActive: schema.customers.isActive, onboardingCompletedAt: schema.customers.onboardingCompletedAt, statusKey: schema.configOptions.key })
    .from(schema.customers)
    .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.customers.statusId))
    .where(eq(schema.customers.id, customerId))
    .limit(1);
  return row ?? null;
}

/** The start date of the customer's earliest live contract that has not started yet (the one `customer_contract_before_tickets` names), null when there is none. */
/**
 * Whether the customer has a contract in force today: a covering status, started and not yet ended. The one test behind
 * `customer_contract_before_tickets` (44) on create and in the previews; it reads the customer, not the ticket's service
 * or site (whether the service is covered is the scope model's chargeability note, not this rule).
 */
export async function customerHasContractInTerm(tx: Tx, customerId: string, today = todayStr()): Promise<boolean> {
  const c = schema.contracts;
  const [row] = await tx
    .select({ id: c.id })
    .from(c)
    .where(and(eq(c.customerId, customerId), inArray(c.status, COVERING_STATUSES), sql`${c.startDate} <= ${today}::date`, sql`${c.endDate} >= ${today}::date`))
    .limit(1);
  return !!row;
}

export async function nextCoveringContractStart(tx: Tx, customerId: string, today = todayStr()): Promise<string | null> {
  const c = schema.contracts;
  const [row] = await tx
    .select({ startDate: c.startDate })
    .from(c)
    .where(and(eq(c.customerId, customerId), inArray(c.status, COVERING_STATUSES), sql`${c.startDate} > ${today}::date`))
    .orderBy(asc(c.startDate))
    .limit(1);
  return row?.startDate ?? null;
}

export const CONTRACT_RULE = 'enforcement.customer_contract_before_tickets' as const satisfies EnforcementKey;

/** The ticket types the contract rule (44) reads: the obligation is to log the call, so the rule names incidents and requests alone. */
export const CONTRACT_RULE_TYPES = ['incident', 'request'];

export type GuardOutcome = 'ok' | 'flag' | 'refuse';

export interface TicketGuardPreview {
  /** The customer is set up (or skipped) and not a prospect. */
  customerLive: boolean;
  customerStatusKey: string | null;
  customerActive: boolean;
  /** What `customer_live_before_tickets` does on this door for this customer: nothing, the Onboarding flag, or the refusal. */
  live: { value: Enforcement['enforcement.customer_live_before_tickets']; outcome: GuardOutcome };
  /** What `customer_contract_before_tickets` does: nothing, the "No covering contract" flag, or the refusal. */
  contract: { value: Enforcement['enforcement.customer_contract_before_tickets']; outcome: GuardOutcome; startsOn: string | null };
  /** One sentence per guard that would act, in the words the refusal or the chip uses, for the form and the assistant's preview. */
  explanations: string[];
}

/**
 * What `createTicket` would do for this customer before anything is written: the same decisions as `assertCustomerLive`
 * and the contract rule, as outcomes and sentences instead of exceptions, so the staff form (`POST /tickets/scope-preview`)
 * and the assistant's previews explain the customer's state before Create. The contract rule reads the customer
 * (`customerHasContractInTerm`); the earliest future start is read when no contract is in force.
 */
export async function ticketGuardPreview(tx: Tx, customer: LiveCustomer, enf: Enforcement, opts: { door: 'staff' | 'portal'; exempt?: boolean; type: string }): Promise<TicketGuardPreview> {
  const explanations: string[] = [];
  const liveValue = enf[LIVE_RULE];
  const contractValue = enf[CONTRACT_RULE];
  const live = isCustomerLive(customer);
  let liveOutcome: GuardOutcome = 'ok';
  if (!customer.isActive) {
    liveOutcome = 'refuse';
    explanations.push(opts.door === 'portal' ? "Your organisation's portal is not available; contact your provider" : `${customer.name} is deactivated; reactivate it to raise a ticket`);
  } else if (!live && liveValue !== 'none') {
    const state = customer.statusKey === 'prospect' ? 'a prospect' : 'still being set up';
    if (opts.door === 'portal') {
      liveOutcome = 'refuse';
      explanations.push("Your organisation's portal is not live yet");
    } else if (liveValue === 'all' && !opts.exempt) {
      liveOutcome = 'refuse';
      explanations.push(enforcementMessage(LIVE_RULE, { name: customer.name }));
    } else {
      liveOutcome = 'flag';
      explanations.push(`${customer.name} is ${state}; the ticket will carry the Onboarding chip and be counted until the customer goes live`);
    }
  }
  let contractOutcome: GuardOutcome = 'ok';
  let startsOn: string | null = null;
  if (customer.isActive && CONTRACT_RULE_TYPES.includes(opts.type) && contractValue !== 'none' && !(await customerHasContractInTerm(tx, customer.id))) {
    startsOn = await nextCoveringContractStart(tx, customer.id);
    const starts = startsOn ? `; its contract starts on ${startsOn}` : '';
    if (contractValue === 'refuse' && !opts.exempt) {
      contractOutcome = 'refuse';
      explanations.push(startsOn ? `${customer.name} has no active contract${starts}` : enforcementMessage(CONTRACT_RULE, { name: customer.name }));
    } else {
      contractOutcome = 'flag';
      explanations.push(`${customer.name} has no covering contract${starts}; the ticket will carry the No covering contract chip and be counted`);
    }
  }
  return { customerLive: live, customerStatusKey: customer.statusKey, customerActive: customer.isActive, live: { value: liveValue, outcome: liveOutcome }, contract: { value: contractValue, outcome: contractOutcome, startsOn }, explanations };
}
