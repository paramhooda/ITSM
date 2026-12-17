import { eq, and, or, inArray, asc, desc, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Enforcement, Permission } from '@itsm/shared';
import { schema, type Tx } from '@/db/client';
import type { Ctx } from '@/core/context';
import { ForbiddenError, NotFoundError, ValidationError } from '@/core/errors';
import { assertCustomerEntities, createTicket, customerPendingView, getTicket, reopenTicket } from '@/modules/tickets/service';
import { countTickets, listTickets, ticketStats, TILE_KEYS } from '@/modules/tickets/list';
import type { StatsQuery } from '@/modules/tickets/schemas';
import { addComment, timeline } from '@/modules/tickets/activity';
import * as approvalsSvc from '@/modules/tickets/approvals';
import { changeStatusCore, statusByKey, REOPEN_KEY } from '@/modules/tickets/status';
import { ORG_APPROVERS_KEY, loadTicket, optionById, optionByKey, optionsOfType, requireAction, toLabel } from '@/modules/tickets/common';
import { visibleAnnouncements, majorIncidentBanners } from '@/modules/status/announcements';
import { listItems as listCatalogItems, effectiveFormSchema } from '@/modules/catalog/service';
import { listAttachments } from '@/modules/attachments/service';
import { customerEntitlements } from '@/modules/contracts/entitlements';
import { customerScope, selectContractForTicket } from '@/modules/contracts/scope';
import { classifyScope, contractForTicket } from '@/modules/tickets/scope';
import { loadEnforcement } from '@/modules/config/enforcement';
import { assertCustomerLive, isCustomerLive, loadLiveCustomer, LIVE_RULE, type LiveCustomer } from '@/modules/customers/onboarding';
import { assignmentPreview } from '@/modules/tickets/assignment';
import { selectPolicy, resolveCalendar } from '@/modules/sla/select';
import { fulfilmentClassColumns, fulfilmentClassOf, fulfilmentMinutes, type FulfilmentClass } from '@/modules/sla/engine';
import { workingDayMinutes, formatTarget, fulfilmentWords } from '@/lib/calendar';
import { daysToExpiry, optionLabels, todayStr, addDays } from '@/modules/contracts/common';
import { COVERING_STATUSES } from '@/modules/contracts/schemas';
import { listAssetsFull } from '@/modules/assets/service';
import { assetsOverviewCore } from '@/modules/assets/overview';
import { listCisFull } from '@/modules/cmdb/service';
import { complianceFor, licenceStatus, licenceStatusCond, loadSoftwareSettings } from '@/modules/software/service';
import { searchFts } from '@/core/query';
import { todayStr as civilToday, addDays as addCivilDays, daysBetween } from '@/core/overview';
import { slaCompliance, resolveTargets } from '@/modules/sla/policies';
import { resolutionCompliance } from '@/modules/sla/compliance';
import { custCond, socCond } from '@/modules/dashboards/common';
import * as iam from '@/modules/iam/service';
import { acknowledgeVisit } from '@/modules/field/service';
import { revokeNumber } from '@/modules/whatsapp/link';
import { plannedChangeBuckets, upcomingVisitCond, upcomingOccurrenceCond, visitWindowCond, occurrenceWindowCond, occurrenceStandaloneCond, upcomingHorizon } from './upcoming';
import type { PortalKnownError } from '@/modules/known-errors/service';
import { surveyRowFor, surveyView } from '@/modules/surveys/service';
import { effectivePolicy, voluntaryRatingOpen } from '@/modules/surveys/policy';
import { APPROVER_ROLE_KEY, PORTAL_ROLE_KEYS, type AcknowledgeBody, type AssetListQuery, type CiListQuery, type ClassificationQuery, type CreateTicketBody, type CreateUserBody, type PlannedChangesQuery, type PortalInstallationQuery, type PortalLicenceQuery, type PortalRoleKey, type PortalTicketStatsQuery, type PreviewBody, type TicketListQuery, type UpdateUserBody, type UserListQuery } from './schemas';
import { assertPortalCategory, customerPathLabels, portalClassification, type PortalCoverage } from './classification';
import { SHOW_ASSIGNED_TEAM_KEY, issueFormMissing, issueFormSettingsAsRows, loadIssueFormSettings, missingWords, siteRequiredFor } from './issue-form';

/**
 * Customer portal: a thin, customer-safe facade over the module services.
 *
 * Every function first resolves the customer the call is about through
 * `resolvePortalCustomer` and then forces that id into the underlying
 * service call; a customerId supplied by a customer user is never trusted.
 * Responses are shaped explicitly so internal data (work notes, internal
 * activities, hidden attachments, MSP user e-mails) never leaves the MSP side.
 */

const PORTAL_PERMISSIONS: Permission[] = ['portal:access', 'portal:tickets', 'portal:approve', 'portal:assets', 'portal:contracts', 'portal:reports', 'portal:manage_users', 'portal:status', 'portal:kedb', 'portal:software'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_CATEGORIES = ['new', 'open', 'pending'];
const CLOSE_CONFIRM_CODE = 'resolved_confirmed';

export interface PortalScope {
  customerId: string;
  /** True when an MSP user previews the portal of a customer (read-only). */
  preview: boolean;
}

/** The customer row the portal gate reads, loaded once per request (one select, whichever portal functions the request chains). */
const portalCustomerCache = new WeakMap<Ctx, Map<string, Promise<{ customer: LiveCustomer | null; enforcement: Enforcement }>>>();
function portalCustomerOf(ctx: Ctx, customerId: string) {
  let perCustomer = portalCustomerCache.get(ctx);
  if (!perCustomer) {
    perCustomer = new Map();
    portalCustomerCache.set(ctx, perCustomer);
  }
  let p = perCustomer.get(customerId);
  if (!p) {
    p = Promise.all([loadLiveCustomer(ctx.tx, customerId), loadEnforcement(ctx.tx)]).then(([customer, enforcement]) => ({ customer, enforcement }));
    perCustomer.set(customerId, p);
  }
  return p;
}

/**
 * Which customer is this portal call about?
 * - Customer users: always their own customer; `perm` must be held for it. The organisation's state gates the call
 *   (`assertCustomerLive`): a deactivated organisation is refused on every call ("Your organisation's portal is not
 *   available; contact your provider"); one still being set up, or a prospect, is refused on mutations alone under
 *   `enforcement.customer_live_before_tickets` = `portal` or `all` ("Your organisation's portal is not live yet"), while
 *   reads (knowledge, status, the shell, which says so from `me().onboarding`) pass. `login` is untouched.
 * - MSP users holding `tenant:all` (and customers:read) may preview a customer's
 *   portal read-only with `?customerId=` for support purposes. Mutations are refused.
 */
export async function resolvePortalCustomer(ctx: Ctx, perm: Permission, requested?: string | null, opts: { mutation?: boolean } = {}): Promise<PortalScope> {
  if (ctx.user.userType === 'customer') {
    const customerId = ctx.user.customerId;
    if (!customerId) throw new ForbiddenError('Your account is not linked to a customer organisation');
    if (!ctx.can('portal:access', customerId)) throw new ForbiddenError('Missing permission: portal:access');
    if (!ctx.can(perm, customerId)) throw new ForbiddenError(`Missing permission: ${perm}`);
    const { customer, enforcement } = await portalCustomerOf(ctx, customerId);
    if (!customer) throw new NotFoundError('Customer');
    // Reads of a not-live organisation pass: only the inactive refusal applies to them (a relaxed `none` still refuses an inactive organisation).
    if (opts.mutation || !customer.isActive) assertCustomerLive(customer, enforcement, { door: 'portal' });
    return { customerId, preview: false };
  }
  if (opts.mutation) throw new ForbiddenError('Portal actions are only available to customer users');
  if (!ctx.can('tenant:all') || !ctx.can('customers:read')) throw new ForbiddenError('Previewing a customer portal requires MSP-wide visibility');
  if (!requested) throw new ValidationError('customerId is required to preview a customer portal');
  ctx.requireCustomer(requested);
  return { customerId: requested, preview: true };
}

/** `me().onboarding`: whether the organisation is live, for the shell's "not live yet" line (reads pass, so the shell can say it). */
export async function portalOnboardingOf(ctx: Ctx, customerId: string): Promise<{ live: boolean; status: 'live' | 'onboarding' | 'prospect' | 'inactive'; mutationsRefused: boolean }> {
  const { customer, enforcement } = await portalCustomerOf(ctx, customerId);
  if (!customer) throw new NotFoundError('Customer');
  const live = isCustomerLive(customer);
  const status = !customer.isActive ? 'inactive' : live ? 'live' : customer.statusKey === 'prospect' ? 'prospect' : 'onboarding';
  return { live, status, mutationsRefused: !customer.isActive || (!live && enforcement[LIVE_RULE] !== 'none') };
}

const isPortalUser = (ctx: Ctx) => ctx.user.userType === 'customer';

async function userNamesOnly(ctx: Ctx, ids: (string | null | undefined)[]) {
  const clean = [...new Set(ids.filter((x): x is string => !!x))];
  if (!clean.length) return new Map<string, string>();
  const rows = await ctx.tx.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, clean));
  return new Map(rows.map((r) => [r.id, r.name]));
}

const firstName = (name: string | null | undefined) => (name ? name.trim().split(/\s+/)[0] ?? name : null);

// ---------------------------------------------------------------- me

export async function me(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:access', requested);
  const cid = scope.customerId;
  const [customer] = await ctx.tx.select({ id: schema.customers.id, code: schema.customers.code, name: schema.customers.name, timezone: schema.customers.timezone, accountManagerId: schema.customers.accountManagerId, isActive: schema.customers.isActive }).from(schema.customers).where(eq(schema.customers.id, cid)).limit(1);
  if (!customer) throw new NotFoundError('Customer');
  const sites = await ctx.tx
    .select({ id: schema.sites.id, code: schema.sites.code, name: schema.sites.name, isPrimary: schema.sites.isPrimary, address: schema.sites.address, phone: schema.sites.phone, timezone: schema.sites.timezone })
    .from(schema.sites)
    .where(and(eq(schema.sites.customerId, cid), eq(schema.sites.isActive, true)))
    .orderBy(desc(schema.sites.isPrimary), asc(schema.sites.name));

  // Primary MSP contacts: the account manager (named contact) and the service desk team mailbox.
  const [am] = customer.accountManagerId ? await ctx.tx.select({ name: schema.users.name, email: schema.users.email, phone: schema.users.phone, title: schema.users.title, status: schema.users.status }).from(schema.users).where(eq(schema.users.id, customer.accountManagerId)).limit(1) : [];
  let [desk] = await ctx.tx.select({ name: schema.teams.name, email: schema.teams.email }).from(schema.teams).where(and(eq(schema.teams.isActive, true), or(eq(schema.teams.key, 'service_desk'), eq(schema.teams.teamType, 'service_desk')))).orderBy(asc(schema.teams.name)).limit(1);
  if (!desk) {
    [desk] = await ctx.tx.select({ name: schema.teams.name, email: schema.teams.email }).from(schema.customerTeams).innerJoin(schema.teams, eq(schema.teams.id, schema.customerTeams.teamId)).where(and(eq(schema.customerTeams.customerId, cid), eq(schema.teams.isActive, true))).orderBy(asc(schema.teams.name)).limit(1);
  }
  const assignedTeams = await ctx.tx.select({ id: schema.teams.id, name: schema.teams.name, teamType: schema.teams.teamType }).from(schema.customerTeams).innerJoin(schema.teams, eq(schema.teams.id, schema.customerTeams.teamId)).where(and(eq(schema.customerTeams.customerId, cid), eq(schema.teams.isActive, true))).orderBy(asc(schema.teams.name));

  // The navigator badges read the same numbers as the list's tiles and chips (one function, one vocabulary).
  const stats = scope.preview || ctx.can('portal:tickets', cid) ? await portalTicketStats(ctx, { customerId: scope.preview ? cid : undefined }) : null;
  const pendingApprovals = scope.preview ? 0 : (await approvalsSvc.listMine(ctx)).items.filter((a) => a.customerId === cid).length;
  // The visits badge is the maintenance page's upcoming-visits list over the home's horizon (one predicate, `portal/upcoming.ts`).
  const today = todayStr();
  const horizon = upcomingHorizon(today);
  const vcols = { status: schema.fieldVisits.status, scheduledStart: schema.fieldVisits.scheduledStart, createdAt: schema.fieldVisits.createdAt };
  const [visits] = await ctx.tx
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.fieldVisits)
    .where(and(eq(schema.fieldVisits.customerId, cid), upcomingVisitCond(today, vcols), visitWindowCond(horizon.from, horizon.to, vcols)));
  const permissions = scope.preview ? PORTAL_PERMISSIONS : PORTAL_PERMISSIONS.filter((p) => ctx.can(p, cid));

  return {
    user: { id: ctx.user.id, name: ctx.user.name, email: ctx.user.email, phone: ctx.user.phone, timezone: ctx.user.timezone, roles: ctx.user.roles.filter((r) => !r.customerId || r.customerId === cid).map((r) => ({ key: r.key, name: r.name })) },
    customer: { id: customer.id, code: customer.code, name: customer.name, timezone: customer.timezone, isActive: customer.isActive },
    /** The organisation's onboarding state: `live` false while it is being set up or parked as a prospect (the shell says "not live yet"; mutations are refused while `mutationsRefused`). */
    onboarding: await portalOnboardingOf(ctx, cid),
    sites,
    serviceTeam: {
      accountManager: am && am.status === 'active' ? { name: am.name, email: am.email, phone: am.phone, title: am.title } : null,
      serviceDesk: desk ? { name: desk.name, email: desk.email } : null,
      teams: assignedTeams.map((t) => ({ id: t.id, name: t.name, teamType: t.teamType })),
    },
    permissions,
    counts: { open: stats?.open ?? 0, awaiting: stats?.awaiting ?? 0, resolved: stats?.resolved ?? 0, closed: stats?.closed ?? 0, toRate: stats?.toRate ?? 0, all: stats?.all ?? 0, pendingApprovals, upcomingVisits: visits?.count ?? 0 },
    preview: scope.preview,
  };
}

// ---------------------------------------------------------------- tickets

const T = schema.tickets;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
/** The portal strips `csat` and `waitingOn` from the tile scope as well: there `csat=pending` is the To rate tile and `waitingOn=customer` the Waiting on you tile, not base-scope pills. */
const PORTAL_TILE_KEYS: readonly (keyof StatsQuery)[] = [...TILE_KEYS, 'csat', 'waitingOn'];

type WorkingStatus = NonNullable<ReturnType<typeof toLabel>>;
type StatusLike = { id: string; key: string | null; label: string | null; color: string | null };
/** The status a portal row reads: the ticket's own, except that an internal hold reads as the type's working status (the customer sees no wait). */
export type PortalStatusOf = <S extends StatusLike>(row: { type: string; pendingWaitingOn: string | null }, status: S) => S | WorkingStatus;

/**
 * The fence on the status word: an internal hold (`pending_waiting_on = 'internal'`)
 * is the desk's business, so on every portal surface (the list rows, the detail,
 * the inbox row, the brief's items) the ticket reads as the type's working
 * status (`REOPEN_KEY`: In Progress, In Fulfilment, Under Investigation,
 * Implementing) with no pending block. The working statuses are loaded once per
 * request; a type whose working status is not configured keeps its own label.
 * Only the words change: the portal's category counts still count the hold
 * under `pending`, which is what the list reproduces.
 */
export async function portalStatusOf(ctx: Ctx): Promise<PortalStatusOf> {
  const all = await optionsOfType(ctx.tx, 'ticket_status');
  const working = new Map<string, WorkingStatus>();
  for (const [type, key] of Object.entries(REOPEN_KEY)) {
    const opt = all.find((o) => o.key === key && o.isActive);
    if (opt) working.set(type, toLabel(opt)!);
  }
  return (row, status) => (row.pendingWaitingOn === 'internal' ? working.get(row.type) ?? status : status);
}

/**
 * The staff list parameters a portal query resolves to: the organisation
 * pinned, the portal aliases mapped (`status` chip → `statusCategory` /
 * `waitingOn` / `csat`; `priority` key → `priorityId`; `mine` → requester = me),
 * the explicit staff keys layered on top (an explicit `statusCategory=any` lifts
 * the status filter; without any status key the open categories apply) and
 * every staff-only flag left unset. `listPortalTickets`, `countPortalTickets`
 * and `portalTicketStats` all go through it, so the rows, the count a link
 * reproduces and the tiles are one vocabulary.
 */
export async function portalListParams(ctx: Ctx, q: PortalTicketStatsQuery): Promise<StatsQuery> {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', q.customerId);
  const cid = scope.customerId;
  let statusCategory: string | undefined;
  let statusId: string | undefined;
  let csat: 'pending' | undefined;
  if (q.status === 'open') statusCategory = OPEN_CATEGORIES.join(',');
  else if (q.status === 'resolved') statusCategory = 'resolved';
  else if (q.status === 'closed') statusCategory = 'closed,cancelled';
  else if (q.status === 'rate') {
    statusCategory = 'resolved,closed';
    csat = 'pending';
  }
  // The Waiting on you chip (and its alias `status=awaiting`): one word, one predicate, `pending_waiting_on = 'customer'` on the open categories.
  const waitingOn: 'customer' | undefined = q.waitingOn ?? (q.status === 'awaiting' ? 'customer' : undefined);
  if (q.statusCategory) statusCategory = q.statusCategory === 'any' ? undefined : q.statusCategory;
  if (q.statusId) statusId = q.statusId;
  if (q.csat) csat = q.csat;
  // Without any status key the open categories apply, except that `csat=pending` on its own is the To rate door: a pending survey lives on a
  // resolved or closed ticket, so the open categories would hide every one of them while the To rate chip still showed its count.
  if ((q.status === undefined || q.status === 'awaiting') && q.statusCategory === undefined && q.statusId === undefined) statusCategory = csat === 'pending' ? 'resolved,closed' : OPEN_CATEGORIES.join(',');
  let priorityId: string | undefined;
  if (q.priority) {
    const prio = UUID_RE.test(q.priority) ? { id: q.priority } : await optionByKey(ctx.tx, 'ticket_priority', q.priority.toLowerCase());
    priorityId = prio?.id ?? NIL_UUID;
  }
  if (q.priorityId) priorityId = q.priorityId;
  return {
    customerId: cid,
    type: q.type,
    statusCategory,
    statusId,
    waitingOn,
    priorityId,
    siteId: q.siteId,
    serviceId: q.serviceId,
    slaState: q.slaState,
    createdFrom: q.createdFrom,
    createdTo: q.createdTo,
    resolvedFrom: q.resolvedFrom,
    resolvedTo: q.resolvedTo,
    slaOutcome: q.slaOutcome,
    slaEndedFrom: q.slaEndedFrom,
    slaEndedTo: q.slaEndedTo,
    q: q.q,
    csat,
    requesterUserId: q.mine ? ctx.user.id : undefined,
    // boolean flags of the staff list (never set from the portal)
    unassigned: undefined,
    mine: undefined,
    watching: undefined,
    isMajor: undefined,
    open: undefined,
    knownError: undefined,
    openTasks: undefined,
    pirMissing: undefined,
    majorReviewMissing: undefined,
    unclassified: undefined,
    onboarding: undefined,
    noCoveringContract: undefined,
    other: undefined,
  };
}

/** The number the portal list shows for a query: the list's own predicates, so a dashboard door reproduces exactly. */
export async function countPortalTickets(ctx: Ctx, q: PortalTicketStatsQuery): Promise<number> {
  return countTickets(ctx, await portalListParams(ctx, q));
}

/**
 * The portal list's tiles, chips and pills under the list's scope: `total` is
 * the list's own count; `open`, `awaiting`, `breached`, `atRisk`, `toRate` and
 * the chips (`resolved`, `closed`, `all`, `byStatusCategory`) are computed with
 * the status and tile dimensions stripped (`csat` included), so a chip or a
 * tile never moves another; `byType` and `allTypes` also ignore the type.
 * Nothing staff-only leaves here (no teams, assignees, risk or mood).
 */
export async function portalTicketStats(ctx: Ctx, q: PortalTicketStatsQuery) {
  const s = await ticketStats(ctx, await portalListParams(ctx, q), { tileKeys: PORTAL_TILE_KEYS });
  const cat = (k: string) => s.byStatusCategory[k] ?? 0;
  return {
    total: s.total,
    open: s.open,
    awaiting: s.awaitingCustomer,
    breached: s.breached,
    atRisk: s.atRisk,
    toRate: s.surveyPending,
    resolved: cat('resolved'),
    closed: cat('closed') + cat('cancelled'),
    all: Object.values(s.byStatusCategory).reduce((n, v) => n + v, 0),
    byStatusCategory: s.byStatusCategory,
    byType: s.byType,
    allTypes: s.allTypes,
    series: s.series,
  };
}

export async function listPortalTickets(ctx: Ctx, q: TicketListQuery) {
  const { page, pageSize, sort, order, ...filters } = q;
  const params = await portalListParams(ctx, filters);
  const res = await listTickets(ctx, {
    ...params,
    page,
    pageSize,
    sort: sort ?? 'lastActivityAt',
    order: order ?? 'desc',
    unassigned: undefined,
    mine: undefined,
    watching: undefined,
    isMajor: undefined,
    open: undefined,
    knownError: undefined,
    openTasks: undefined,
    pirMissing: undefined,
    majorReviewMissing: undefined,
    unclassified: undefined,
    onboarding: undefined,
    noCoveringContract: undefined,
    other: undefined,
    areaOnly: undefined,
  });
  const requesterNames = await userNamesOnly(ctx, res.items.map((r) => r.requesterUserId));
  const statusOf = await portalStatusOf(ctx);
  const [paths, showTeam] = [await customerPathLabels(ctx.tx, res.items), await showAssignedTeam(ctx.tx)];
  const items = res.items.map((r, i) => ({
    id: r.id,
    number: r.number,
    type: r.type,
    typeLabel: r.typeLabel,
    title: r.title,
    status: statusOf({ type: r.type, pendingWaitingOn: r.waitingOn }, r.status),
    priority: r.priority,
    siteId: r.siteId,
    siteName: r.siteName,
    serviceName: r.serviceName,
    categoryLabel: r.categoryLabel,
    /** "Area › Category" in the customer's words (the same helper as the issue form and the ticket page), so "Firewall Incident" never appears without its area. */
    pathLabel: paths[i] ?? null,
    requesterUserId: r.requesterUserId,
    requesterName: r.requesterUserId ? requesterNames.get(r.requesterUserId) ?? null : null,
    isMine: r.requesterUserId === ctx.user.id,
    assigneeName: firstName(r.assigneeName),
    teamName: showTeam ? r.teamName : null,
    approvalStatus: r.approvalStatus,
    // One word for what waits on the organisation (a reply or an approval); the party in the customer's vocabulary, never an internal hold.
    awaitingCustomer: r.waitingOn === 'customer',
    waitingOn: r.waitingOn && r.waitingOn !== 'internal' ? r.waitingOn : null,
    dueAt: r.dueAt,
    resolvedAt: r.resolvedAt,
    closedAt: r.closedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastActivityAt: r.lastActivityAt,
    sla: r.sla,
    csatRating: r.csatRating,
    surveyPending: r.surveyStatus === 'pending',
  }));
  const counts = await portalTicketStats(ctx, filters);
  return { items, total: res.total, page: res.page, pageSize: res.pageSize, counts };
}

function scopeLabel(status: string, contract: { number: string; name: string } | null) {
  if (status === 'in_scope') return contract ? `Covered by contract ${contract.number} (${contract.name})` : 'Covered by your contract';
  if (status === 'out_of_scope') return 'Outside contract scope — the MSP will advise';
  return 'Being assessed';
}

async function reopenWindowDays(ctx: Ctx) {
  const [row] = await ctx.tx.select({ value: schema.systemSettings.value }).from(schema.systemSettings).where(eq(schema.systemSettings.key, 'tickets.reopen_window_days')).limit(1);
  const n = Number(row?.value ?? 14);
  return isNaN(n) ? 14 : n;
}

type ApprovalView = Awaited<ReturnType<typeof approvalsSvc.listForTicket>>['items'][number];

function approvalLabel(a: ApprovalView) {
  if (a.approverUser) return a.approverUser.name;
  if (a.approverTeam) return `Team ${a.approverTeam.name}`;
  if (a.approverRole) return a.approverRole.name;
  return 'Approver';
}

const safeApproval = (a: ApprovalView) => ({
  id: a.id,
  ticketId: a.ticketId,
  step: a.step,
  stepName: a.stepName,
  status: a.status,
  approverLabel: approvalLabel(a),
  decidedByName: a.decidedByUser?.name ?? null,
  decidedAt: a.decidedAt,
  comment: a.comment,
  createdAt: a.createdAt,
  canDecide: a.canDecide,
  /** What needs approving, by when, and who asked (the names of staff are what the customer already sees on the ticket). */
  purpose: a.purpose,
  dueAt: a.dueAt,
  requestedByName: a.requestedByUser?.name ?? null,
});

export async function getPortalTicket(ctx: Ctx, id: string, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', requested);
  const t = await getTicket(ctx, id);
  if (t.customerId !== scope.customerId) throw new NotFoundError('Ticket');
  const raw = await loadTicket(ctx, t.id);
  const statusOf = await portalStatusOf(ctx);
  const [tl, att, appr, windowDays] = [await timeline(ctx, t.id), await listAttachments(ctx, 'ticket', t.id), await approvalsSvc.listForTicket(ctx, t.id), await reopenWindowDays(ctx)];
  // Customer users already get a filtered timeline / attachment list; filter again for MSP previews.
  const timelineItems = tl.items.filter((i) => !i.isInternal && i.customerVisible).map(({ minutesSpent: _m, ...rest }) => rest);
  const attachments = att.items.filter((a) => a.customerVisible || !scope.preview).map((a) => ({ id: a.id, filename: a.filename, title: a.title, contentType: a.contentType, size: a.size, uploadedByName: a.uploadedByName, createdAt: a.createdAt, canDelete: a.canDelete && !scope.preview }));
  // Only the steps addressed to the organisation: an internal approver (the CAB, a manager, a team) is the desk's business.
  const latestApprovals = appr.items.filter((a) => a.status !== 'superseded' && a.customerParty).map(safeApproval);
  const cat = t.status?.category ?? 'open';
  const ref = t.closedAt ?? t.resolvedAt;
  const withinWindow = !ref || Date.now() - new Date(ref).getTime() <= windowDays * 86_400_000;
  const canAct = !scope.preview && ctx.can('portal:tickets', t.customerId);
  const policy = await effectivePolicy(ctx.tx, { customerId: t.customerId, contractId: t.contractId });
  const survey = await surveyView(ctx, await surveyRowFor(ctx.tx, t.id));
  const scopeContract = t.scopeContract ?? (t.contract ? { id: t.contract.id, number: t.contract.number, name: t.contract.name } : null);
  const [customerPath] = await customerPathLabels(ctx.tx, [{ categoryId: raw.categoryId, subcategoryId: raw.subcategoryId }]);
  const showTeam = await showAssignedTeam(ctx.tx);
  // The item's form, or the implicit Details field a form-less item asks; values outside the schema (an item whose form changed since) keep their keys as labels.
  const formSchema = t.catalogItem ? (effectiveFormSchema(t.catalogItem.formSchema) as { key: string; label?: string; type?: string }[]) : [];
  const form = t.catalogItem
    ? [
        ...formSchema.map((f) => ({ key: f.key, label: f.label ?? f.key, type: f.type ?? 'text', value: t.formData?.[f.key] ?? null })),
        ...Object.entries(t.formData ?? {}).filter(([k]) => !formSchema.some((f) => f.key === k)).map(([k, v]) => ({ key: k, label: k, type: 'text', value: v })),
      ]
    : [];

  return {
    id: t.id,
    number: t.number,
    type: t.type,
    typeLabel: t.typeLabel,
    title: t.title,
    description: t.description,
    // An internal hold reads as the working status (the fence; `pending` below is null for it).
    status: t.status ? statusOf(raw, t.status) : t.status,
    priority: t.priority,
    impact: t.impact,
    urgency: t.urgency,
    category: t.category,
    /** The classification in the customer's words ("Network, Wi-Fi & VPN › VPN"), as the form and the list print it; the area alone when the requester was not sure of the category. */
    pathLabel: customerPath ?? null,
    /** True when the ticket is classified to its area only (the desk or triage still picks the category). */
    areaOnly: !!t.category && t.root?.id === t.category.id,
    site: t.site,
    service: t.service,
    requester: t.requester ? { id: t.requester.id, name: t.requester.name } : null,
    requesterContact: t.requesterContact ? { name: t.requesterContact.name } : null,
    isMine: t.requesterUserId === ctx.user.id,
    assignee: t.assignee ? { name: t.assignee.name, firstName: firstName(t.assignee.name) } : null,
    team: showTeam && t.team ? { id: t.team.id, name: t.team.name } : null,
    /** "Handled by …" on the confirmation: the team by name under `portal.show_assigned_team`, else the service (never the engineer until assigned). */
    handledBy: handledByLabel(showTeam ? t.team?.name ?? null : null, t.service?.name ?? null),
    catalogItem: t.catalogItem ? { id: t.catalogItem.id, name: t.catalogItem.name } : null,
    form,
    cis: t.cis.map((c) => ({ id: c.id, name: c.name, hostname: c.hostname, ipAddress: c.ipAddress, role: c.role })),
    assets: t.assets.map((a) => ({ id: a.id, tag: a.tag, name: a.name, serialNumber: a.serialNumber })),
    scope: { status: t.scopeStatus, label: scopeLabel(t.scopeStatus, scopeContract), contract: scopeContract },
    contract: t.contract ? { id: t.contract.id, number: t.contract.number, name: t.contract.name, slaPolicyName: t.contract.slaPolicyName, endDate: t.contract.endDate } : null,
    slaPolicy: t.slaPolicy,
    isMajor: t.isMajor,
    slas: t.slas,
    sla: t.sla,
    // A request from a classed catalog item: the class and the resolution clock it set, for the header line and the SLA card.
    fulfilment: t.fulfilment,
    resolutionNotes: cat === 'resolved' || cat === 'closed' ? t.resolutionNotes : null,
    resolutionCode: t.resolutionCode,
    closureCode: t.closureCode,
    approvalStatus: t.approvalStatus,
    // The wait in the customer's words (exactly waitingOn, waitingOnLabel, reason when shown, expectedAt; null for an internal hold).
    pending: customerPendingView(raw, await optionById(ctx.tx, raw.statusId), { canApprove: ctx.user.userType === 'customer' && ctx.can('portal:approve', t.customerId) }),
    approvals: latestApprovals,
    pendingForMe: latestApprovals.filter((a) => a.status === 'pending' && a.canDecide),
    reopenCount: t.reopenCount,
    firstResponseAt: t.firstResponseAt,
    resolvedAt: t.resolvedAt,
    closedAt: t.closedAt,
    dueAt: t.dueAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    lastActivityAt: t.lastActivityAt,
    // The planned window of a change; nothing else of the change (plans, risk, CAB, conflicts) reaches the portal.
    change: t.change ? { changeType: t.change.changeType, scheduledStart: t.change.scheduledStart, scheduledEnd: t.change.scheduledEnd, actualStart: t.change.actualStart, actualEnd: t.change.actualEnd, downtimeExpectedMinutes: t.change.downtimeExpectedMinutes } : null,
    // The published known error this incident is linked to (customer wording only) or published matches; never the internal workaround.
    knownError: await portalKnownErrorOf(ctx, t, scope),
    // The satisfaction survey: the customer's own answer or the prompt; never the recipient's email or the internal send history.
    survey: survey ? { id: survey.id, status: survey.status, question: survey.question, commentPrompt: survey.commentPrompt, rating: survey.rating, comment: survey.comment, answeredAt: survey.answeredAt, answeredBy: survey.answeredBy, channel: survey.channel, requestedAt: survey.requestedAt, expiresAt: survey.expiresAt, canAnswer: survey.canAnswer } : { status: 'none' as const, question: policy.question, commentPrompt: policy.commentPrompt || null },
    timeline: timelineItems,
    attachments: { items: attachments, canUpload: canAct },
    actions: {
      comment: canAct,
      reopen: canAct && (cat === 'resolved' || cat === 'closed') && withinWindow,
      confirmClose: canAct && cat === 'resolved',
      approve: !scope.preview && ctx.can('portal:approve', t.customerId) && latestApprovals.some((a) => a.status === 'pending' && a.canDecide),
      reopenWindowDays: windowDays,
      rate: canAct && (cat === 'resolved' || cat === 'closed') && (survey ? survey.canAnswer : voluntaryRatingOpen(policy, t)),
    },
  };
}

/**
 * The known-error block of a portal ticket. A customer ctx already received the
 * portal shape from the ticket read (or null without portal:kedb); a staff
 * preview carries the staff shape, so it is recomputed from the published entry
 * alone and the matches are dropped.
 */
async function portalKnownErrorOf(ctx: Ctx, t: { type: string; knownError: { linked: { id: string } | null; suggestions: unknown[] } | null }, scope: PortalScope): Promise<{ linked: PortalKnownError | null; suggestions: PortalKnownError[] } | null> {
  if (t.type !== 'incident') return null;
  if (!scope.preview) return (t.knownError as { linked: PortalKnownError | null; suggestions: PortalKnownError[] } | null) ?? null;
  if (!t.knownError?.linked) return { linked: null, suggestions: [] };
  const { getPortalKnownError } = await import('@/modules/known-errors/service');
  try {
    return { linked: await getPortalKnownError(ctx, t.knownError.linked.id, scope.customerId), suggestions: [] };
  } catch (err) {
    if (err instanceof NotFoundError) return { linked: null, suggestions: [] };
    throw err;
  }
}

const PORTAL_CUSTOM_FIELD_KEYS = { affectedUsers: 'affectedUsers', contactPhone: 'contactPhone', areaOther: 'areaOther' } as const;

/** `portal.show_assigned_team`: customers see the handling team by name (the shipped default); off, the service stands in. */
export async function showAssignedTeam(tx: Tx): Promise<boolean> {
  const [row] = await tx.select({ value: schema.systemSettings.value }).from(schema.systemSettings).where(eq(schema.systemSettings.key, SHOW_ASSIGNED_TEAM_KEY)).limit(1);
  return row ? row.value !== false && row.value !== 'false' : true;
}

const handledByLabel = (teamName: string | null, serviceName: string | null) => teamName ?? (serviceName ? `our ${serviceName} team` : 'our service desk');

const activeSiteCount = async (tx: Tx, customerId: string) => {
  const [row] = await tx.select({ count: sql<number>`count(*)::int` }).from(schema.sites).where(and(eq(schema.sites.customerId, customerId), eq(schema.sites.isActive, true)));
  return row?.count ?? 0;
};

/** The services the organisation's covering contracts name (id → name): the fence on `serviceId` and the issue form's Service select. */
const coveredServicesOf = (coverage: PortalCoverage) => {
  const out = new Map<string, string>();
  for (const c of coverage) for (const s of c.services) if (!out.has(s.serviceId)) out.set(s.serviceId, s.serviceName);
  return out;
};

/**
 * The fence on a portal `serviceId`: one of the covered services, or (on the request
 * path) the item's own service, which `createTicket` would take anyway. A foreign or
 * unknown id is refused as a 422 instead of an out-of-scope ticket or a database error.
 */
async function assertCoveredService(tx: Tx, covered: Map<string, string>, serviceId: string | null | undefined, catalogItemId?: string | null) {
  if (!serviceId || covered.has(serviceId)) return;
  if (catalogItemId) {
    const [item] = await tx.select({ serviceId: schema.catalogItems.serviceId }).from(schema.catalogItems).where(eq(schema.catalogItems.id, catalogItemId)).limit(1);
    if (item?.serviceId === serviceId) return;
  }
  throw new ValidationError('Service not covered by your contracts', { field: 'serviceId' });
}

/**
 * The form's rules applied on the server, so a stale or scripted client cannot skip
 * them: for an incident the area (or Something else), the details, who is affected
 * and how urgent per `portal.issue_form.*`, the site when the organisation has
 * several, the category and the device when the settings say so; the chosen area or
 * category must be one of the list the organisation is served; the service one of the
 * covered services. The refusal names the missing fields in the customer's words
 * (`details.missing`), the same words the form prints under Submit. The request
 * path meets the site rule and the service fence only; its form is the item's.
 */
export async function createPortalTicket(ctx: Ctx, input: CreateTicketBody) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', null, { mutation: true });
  const cid = scope.customerId;
  if (input.type === 'request' && !input.catalogItemId && !input.title) throw new ValidationError('Pick a request type or give the request a title');
  const [settings, siteCount, coverage] = [await loadIssueFormSettings(ctx.tx), await activeSiteCount(ctx.tx, cid), await customerScope(ctx, cid)];
  const covered = coveredServicesOf(coverage);
  let categoryId: string | null = null;
  const customFields: Record<string, unknown> = {};
  if (input.type === 'incident') {
    const node = input.categoryId ? await assertPortalCategory(ctx, cid, input.categoryId, { settings, coverage }) : null;
    const areaOther = !node && !!input.areaOther;
    const missing = issueFormMissing({ ...input, categoryIsRoot: node?.isRoot ?? false, areaOther }, settings, siteCount);
    if (missing.length) {
      const words = missingWords(missing);
      throw new ValidationError(`Required fields missing: ${words.join(', ')}`, { missing: words, fields: missing });
    }
    categoryId = node?.id ?? null;
    if (areaOther) customFields[PORTAL_CUSTOM_FIELD_KEYS.areaOther] = true;
    if (settings.askAffectedUsers && input.affectedUsers) customFields[PORTAL_CUSTOM_FIELD_KEYS.affectedUsers] = input.affectedUsers;
    if (settings.askContactPhone && input.contactPhone?.trim()) customFields[PORTAL_CUSTOM_FIELD_KEYS.contactPhone] = input.contactPhone.trim();
  } else if (siteRequiredFor(settings, siteCount) && !input.siteId) {
    const words = missingWords(['site']);
    throw new ValidationError(`Required fields missing: ${words.join(', ')}`, { missing: words, fields: ['site'] });
  }
  await assertCoveredService(ctx.tx, covered, input.serviceId, input.type === 'request' ? input.catalogItemId : null);
  const ticket = await createTicket(ctx, {
    type: input.type,
    customerId: cid,
    siteId: input.siteId ?? null,
    serviceId: input.serviceId ?? null,
    title: input.title,
    description: input.description ?? null,
    categoryId,
    impactId: input.impactId ?? null,
    urgencyId: input.urgencyId ?? null,
    catalogItemId: input.type === 'request' ? (input.catalogItemId ?? null) : null,
    formData: input.type === 'request' ? (input.formData ?? {}) : {},
    primaryCiId: input.ciId ?? null,
    ciIds: input.ciId ? [input.ciId] : [],
    primaryAssetId: input.assetId ?? null,
    assetIds: input.assetId ? [input.assetId] : [],
    customFields,
    requesterUserId: ctx.user.id,
  });
  return getPortalTicket(ctx, ticket.id);
}

/** `GET /portal/classification`: the customer-safe areas and categories, ordered and annotated by the organisation's scope (a staff preview reads it too). */
export async function portalClassificationFor(ctx: Ctx, q: ClassificationQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', q.customerId);
  return portalClassification(ctx, scope.customerId, { type: q.type });
}

const optionLite = (o: { id: string; key: string; label: string; level: number | null; color: string | null; isDefault: boolean }) => ({ id: o.id, key: o.key, label: o.label, level: o.level, color: o.color, isDefault: o.isDefault });

/**
 * `GET /portal/options`: what the issue form needs beside the classification, and
 * nothing a customer should not see: the active impact, urgency and priority
 * options, the priority matrix, the covered services (id and name), the organisation's
 * site count with the site the form should start on (the viewer's own site when a
 * contact links them, else the primary site), the `portal.issue_form.*` rules, and
 * the configuration item types by name (the inventory's Type pill; the lookups no
 * longer carry them for a customer).
 */
export async function portalOptions(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', requested);
  const cid = scope.customerId;
  const active = (rows: OptionRowLite[]) => rows.filter((o) => o.isActive).map(optionLite);
  const [impacts, urgencies, priorities, matrix, coverage, settings] = [
    active(await optionsOfType(ctx.tx, 'ticket_impact')),
    active(await optionsOfType(ctx.tx, 'ticket_urgency')),
    active(await optionsOfType(ctx.tx, 'ticket_priority')),
    await ctx.tx.select({ impactId: schema.priorityMatrix.impactId, urgencyId: schema.priorityMatrix.urgencyId, priorityId: schema.priorityMatrix.priorityId }).from(schema.priorityMatrix),
    await customerScope(ctx, cid),
    await loadIssueFormSettings(ctx.tx),
  ];
  const services = [...coveredServicesOf(coverage).entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  const sites = await ctx.tx.select({ id: schema.sites.id, isPrimary: schema.sites.isPrimary }).from(schema.sites).where(and(eq(schema.sites.customerId, cid), eq(schema.sites.isActive, true))).orderBy(desc(schema.sites.isPrimary), asc(schema.sites.name));
  // The requester's own site when a contact row links the viewer (the onboarding stepper writes that link), else the primary site, else the only or first one.
  const [contact] = scope.preview ? [] : await ctx.tx.select({ siteId: schema.contacts.siteId }).from(schema.contacts).where(and(eq(schema.contacts.customerId, cid), eq(schema.contacts.userId, ctx.user.id))).limit(1);
  const contactSite = contact?.siteId && sites.some((s) => s.id === contact.siteId) ? contact.siteId : null;
  const defaultSiteId = contactSite ?? sites.find((s) => s.isPrimary)?.id ?? sites[0]?.id ?? null;
  const ciTypes = await ctx.tx.select({ id: schema.ciTypes.id, key: schema.ciTypes.key, name: schema.ciTypes.name }).from(schema.ciTypes).where(eq(schema.ciTypes.isActive, true)).orderBy(asc(schema.ciTypes.sortOrder), asc(schema.ciTypes.name));
  return { impacts, urgencies, priorities, matrix, services, sites: { count: sites.length, defaultSiteId, required: siteRequiredFor(settings, sites.length) }, settings: issueFormSettingsAsRows(settings), ciTypes, preview: scope.preview };
}

type OptionRowLite = Awaited<ReturnType<typeof optionsOfType>>[number];

/**
 * `POST /portal/tickets/preview`: what the ticket being typed would get, computed the
 * way `createTicket` and `applySlas` compute it (the matrix priority, the contract
 * `contractForTicket` picks, the scope, the policy `selectPolicy` resolves and its
 * targets for the priority in the words of the policy's calendar, the team the
 * routing would choose), and the required fields still missing. Customer users only;
 * nothing is stored. The chosen area and service meet the same fences as creation.
 */
export async function portalTicketPreview(ctx: Ctx, body: PreviewBody) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', null, { mutation: true });
  const cid = scope.customerId;
  const [settings, coverage, siteCount] = [await loadIssueFormSettings(ctx.tx), await customerScope(ctx, cid), await activeSiteCount(ctx.tx, cid)];
  const covered = coveredServicesOf(coverage);
  const node = body.categoryId ? await assertPortalCategory(ctx, cid, body.categoryId, { settings, coverage }) : null;
  await assertCoveredService(ctx.tx, covered, body.serviceId);
  // The same ownership fence creation runs: a foreign site, device or system is refused, never silently steering the scope.
  await assertCustomerEntities(ctx, cid, { siteId: body.siteId, primaryCiId: body.ciId, primaryAssetId: body.assetId });
  const categoryId = node?.id ?? null;
  const serviceId = body.serviceId ?? null;
  const siteId = body.siteId ?? null;
  const missing = issueFormMissing({ ...body, categoryIsRoot: node?.isRoot ?? false, areaOther: !node && !!body.areaOther }, settings, siteCount, { includeSummary: true });

  // Priority: the matrix cell when both inputs are given (a customer's own priority is never honoured).
  const [cell] = body.impactId && body.urgencyId ? await ctx.tx.select({ priorityId: schema.priorityMatrix.priorityId }).from(schema.priorityMatrix).where(and(eq(schema.priorityMatrix.impactId, body.impactId), eq(schema.priorityMatrix.urgencyId, body.urgencyId))).limit(1) : [];
  const priorityRow = cell ? await optionById(ctx.tx, cell.priorityId) : null;
  const priority = priorityRow ? { id: priorityRow.id, key: priorityRow.key, label: priorityRow.label, level: priorityRow.level } : null;

  const [scopeEval, contractSel] = [await classifyScope(ctx.tx, { customerId: cid, serviceId, siteId, ticketCategoryId: categoryId, primaryCiId: body.ciId ?? null }), await contractForTicket(ctx.tx, { customerId: cid, serviceId, siteId })];
  const contractId = contractSel?.contractId ?? scopeEval.contractId ?? null;
  const [contractRow] = contractId ? await ctx.tx.select({ id: schema.contracts.id, number: schema.contracts.number, name: schema.contracts.name }).from(schema.contracts).where(eq(schema.contracts.id, contractId)).limit(1) : [];
  const sel = await selectPolicy(ctx.tx, { ticketType: 'incident', customerId: cid, serviceId, contractId });
  const [policy] = sel ? await ctx.tx.select({ id: schema.slaPolicies.id, name: schema.slaPolicies.name, calendarId: schema.slaPolicies.calendarId, holidayCalendarId: schema.slaPolicies.holidayCalendarId }).from(schema.slaPolicies).where(eq(schema.slaPolicies.id, sel.policyId)).limit(1) : [];
  const targets: { metric: string; minutes: number; words: string; calendarTime: boolean; dayMinutes: number }[] = [];
  if (policy) {
    const rows = await ctx.tx.select({ ticketType: schema.slaTargets.ticketType, priorityId: schema.slaTargets.priorityId, metric: schema.slaTargets.metric, minutes: schema.slaTargets.minutes, calendarTime: schema.slaTargets.calendarTime }).from(schema.slaTargets).where(eq(schema.slaTargets.policyId, policy.id));
    for (const t of resolveTargets(rows, 'incident', priority?.id ?? null)) {
      const cal = await resolveCalendar(ctx.tx, { policy, contractId, serviceId, calendarTime: t.calendarTime });
      const dayMinutes = workingDayMinutes(cal);
      targets.push({ metric: t.metric, minutes: t.minutes, words: formatTarget(t.minutes, dayMinutes, t.calendarTime), calendarTime: t.calendarTime, dayMinutes });
    }
  }
  const sourceId = (await optionByKey(ctx.tx, 'ticket_source', 'portal'))?.id ?? null;
  const routed = await assignmentPreview(ctx.tx, { ticketType: 'incident', customerId: cid, categoryId, serviceId, siteId, priorityId: priority?.id ?? null, sourceId });
  const showTeam = await showAssignedTeam(ctx.tx);
  const serviceName = serviceId ? covered.get(serviceId) ?? null : null;
  return {
    priority,
    scope: { status: scopeEval.status, label: scopeLabel(scopeEval.status, contractRow ? { number: contractRow.number, name: contractRow.name } : null), note: node?.covered === false ? node.note : null },
    contract: contractRow ? { number: contractRow.number, name: contractRow.name, slaPolicyName: policy?.name ?? null } : null,
    targets,
    team: showTeam && routed.teamName ? { name: routed.teamName } : null,
    handledBy: handledByLabel(showTeam ? routed.teamName : null, serviceName),
    missing: missingWords(missing),
  };
}

export async function commentOnTicket(ctx: Ctx, id: string, body: string) {
  await resolvePortalCustomer(ctx, 'portal:tickets', null, { mutation: true });
  const comment = await addComment(ctx, id, { kind: 'comment', body });
  return { id: comment.id, body: comment.body, createdAt: comment.createdAt, authorName: comment.authorName };
}

export async function reopenPortalTicket(ctx: Ctx, id: string, reason: string) {
  await resolvePortalCustomer(ctx, 'portal:tickets', null, { mutation: true });
  await reopenTicket(ctx, id, { comment: reason });
  return getPortalTicket(ctx, id);
}

/** Customer confirms a resolution: the ticket closes with the `resolved_confirmed` closure code. */
export async function confirmResolution(ctx: Ctx, id: string, comment?: string | null) {
  await resolvePortalCustomer(ctx, 'portal:tickets', null, { mutation: true });
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:resolve', 'portal:tickets');
  const [current] = await ctx.tx.select({ statusCategory: schema.configOptions.statusCategory }).from(schema.configOptions).where(eq(schema.configOptions.id, t.statusId)).limit(1);
  if (current?.statusCategory !== 'resolved') throw new ValidationError('Only resolved tickets can be confirmed and closed');
  const closed = await statusByKey(ctx, 'closed', t.type);
  const code = await optionByKey(ctx.tx, 'closure_code', CLOSE_CONFIRM_CODE);
  await changeStatusCore(ctx, t, closed, { closureCodeId: code?.id ?? undefined, comment: comment || `Resolution confirmed by ${ctx.user.name}`, action: 'close' });
  return getPortalTicket(ctx, id);
}

export async function portalTicketAttachments(ctx: Ctx, id: string, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', requested);
  const t = await loadTicket(ctx, id);
  if (t.customerId !== scope.customerId) throw new NotFoundError('Ticket');
  const res = await listAttachments(ctx, 'ticket', t.id);
  return { items: res.items.filter((a) => a.customerVisible || !scope.preview), access: { canUpload: res.access.canUpload && !scope.preview } };
}

// ---------------------------------------------------------------- approvals

export async function listPortalApprovals(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:approve', requested);
  const cid = scope.customerId;
  let rows: { approval: typeof schema.approvals.$inferSelect; ticket: { id: string; number: string; title: string; type: string; priorityId: string | null; statusId: string; createdAt: Date; requesterUserId: string | null; description: string | null; catalogItemId: string | null; formData: Record<string, unknown>; pendingWaitingOn: string | null } }[];
  if (scope.preview) {
    // Pending steps addressed to the customer's portal roles.
    rows = await ctx.tx
      .select({ approval: schema.approvals, ticket: { id: T.id, number: T.number, title: T.title, type: T.type, priorityId: T.priorityId, statusId: T.statusId, createdAt: T.createdAt, requesterUserId: T.requesterUserId, description: T.description, catalogItemId: T.catalogItemId, formData: T.formData, pendingWaitingOn: T.pendingWaitingOn } })
      .from(schema.approvals)
      .innerJoin(T, eq(T.id, schema.approvals.ticketId))
      .where(and(eq(schema.approvals.customerId, cid), eq(schema.approvals.status, 'pending'), eq(schema.approvals.approverRoleKey, ORG_APPROVERS_KEY)))
      .orderBy(asc(schema.approvals.createdAt));
  } else {
    const mine = await approvalsSvc.listMine(ctx);
    const ticketIds = [...new Set(mine.items.filter((a) => a.customerId === cid).map((a) => a.ticketId))];
    const extra = ticketIds.length ? await ctx.tx.select({ id: T.id, catalogItemId: T.catalogItemId, formData: T.formData, pendingWaitingOn: T.pendingWaitingOn }).from(T).where(inArray(T.id, ticketIds)) : [];
    rows = mine.items
      .filter((a) => a.customerId === cid)
      .map(({ ticket, ...approval }) => {
        const x = extra.find((e) => e.id === ticket.id);
        return { approval: approval as typeof schema.approvals.$inferSelect, ticket: { ...ticket, catalogItemId: x?.catalogItemId ?? null, formData: x?.formData ?? {}, pendingWaitingOn: x?.pendingWaitingOn ?? null } };
      });
  }
  const statusOf = await portalStatusOf(ctx);
  const optIds = rows.flatMap((r) => [r.ticket.priorityId, r.ticket.statusId]);
  const labels = await optionLabels(ctx.tx, optIds);
  const names = await userNamesOnly(ctx, rows.flatMap((r) => [r.ticket.requesterUserId, r.approval.requestedBy]));
  const catalogIds = [...new Set(rows.map((r) => r.ticket.catalogItemId).filter((x): x is string => !!x))];
  const catalog = catalogIds.length ? await ctx.tx.select({ id: schema.catalogItems.id, name: schema.catalogItems.name, formSchema: schema.catalogItems.formSchema }).from(schema.catalogItems).where(inArray(schema.catalogItems.id, catalogIds)) : [];
  const items = rows.map(({ approval: a, ticket: t }) => {
    const item = t.catalogItemId ? catalog.find((c) => c.id === t.catalogItemId) : undefined;
    const fields = item ? (effectiveFormSchema(item.formSchema) as { key: string; label?: string }[]) : [];
    const form = fields.length ? fields.map((f) => ({ label: f.label ?? f.key, value: t.formData?.[f.key] ?? null })) : Object.entries(t.formData ?? {}).map(([k, v]) => ({ label: k, value: v }));
    const pr = t.priorityId ? labels.get(t.priorityId) : undefined;
    const stt0 = labels.get(t.statusId);
    // The inbox row's status through the same fence as every portal row (an internal hold on the ticket reads as the working status).
    const stt = stt0 ? statusOf(t, { id: stt0.id, key: stt0.key, label: stt0.label, color: stt0.color }) : undefined;
    return {
      id: a.id,
      step: a.step,
      stepName: a.stepName,
      status: a.status,
      createdAt: a.createdAt,
      purpose: a.purpose,
      dueAt: a.dueAt,
      requestedByName: a.requestedBy ? names.get(a.requestedBy) ?? null : null,
      ticket: {
        id: t.id,
        number: t.number,
        title: t.title,
        type: t.type,
        description: t.description,
        createdAt: t.createdAt,
        requesterName: t.requesterUserId ? names.get(t.requesterUserId) ?? null : null,
        priority: pr ? { id: pr.id, key: pr.key, label: pr.label, color: pr.color } : null,
        status: stt ? { id: stt.id, key: stt.key, label: stt.label, color: stt.color } : null,
        catalogItemName: item?.name ?? null,
        form,
      },
    };
  });
  return { items, total: items.length };
}

export async function decidePortalApproval(ctx: Ctx, ticketId: string, approvalId: string, decision: 'approved' | 'rejected', comment?: string | null) {
  await resolvePortalCustomer(ctx, 'portal:approve', null, { mutation: true });
  const res = await approvalsSvc.decide(ctx, ticketId, approvalId, decision, comment);
  return { items: res.items.filter((a) => a.status !== 'superseded' && a.customerParty).map(safeApproval), approvalStatus: res.approvalStatus };
}

// ---------------------------------------------------------------- services & contracts

export async function portalServices(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:contracts', requested);
  const cid = scope.customerId;
  const [coverage, entitlements] = [await customerScope(ctx, cid), await customerEntitlements(ctx, cid)];
  const contractIds = coverage.map((c) => c.contract.id);
  const rows = contractIds.length
    ? await ctx.tx
        .select({ id: schema.contracts.id, typeId: schema.contracts.typeId, renewalDate: schema.contracts.renewalDate, autoRenew: schema.contracts.autoRenew, supportHoursCalendarId: schema.contracts.supportHoursCalendarId, slaPolicyId: schema.contracts.slaPolicyId, escalationMatrix: schema.contracts.escalationMatrix, responseCommitment: schema.contracts.responseCommitment, resolutionCommitment: schema.contracts.resolutionCommitment, exclusions: schema.contracts.exclusions, description: schema.contracts.description })
        .from(schema.contracts)
        .where(inArray(schema.contracts.id, contractIds))
    : [];
  const typeLabels = await optionLabels(ctx.tx, rows.map((r) => r.typeId));
  const calendars = new Map((await ctx.tx.select({ id: schema.businessCalendars.id, name: schema.businessCalendars.name, timezone: schema.businessCalendars.timezone, is24x7: schema.businessCalendars.is24x7, hours: schema.businessCalendars.hours, isDefault: schema.businessCalendars.isDefault }).from(schema.businessCalendars)).map((c) => [c.id, c]));
  const [defaultPolicy] = await ctx.tx.select({ id: schema.slaPolicies.id, name: schema.slaPolicies.name, calendarId: schema.slaPolicies.calendarId }).from(schema.slaPolicies).where(and(eq(schema.slaPolicies.isDefault, true), eq(schema.slaPolicies.isActive, true))).limit(1);
  const policyIds = [...new Set([...rows.map((r) => r.slaPolicyId), ...coverage.flatMap((c) => c.services.map((s) => s.effectiveSlaPolicyId)), defaultPolicy?.id].filter((x): x is string => !!x))];
  const policies = policyIds.length ? await ctx.tx.select({ id: schema.slaPolicies.id, name: schema.slaPolicies.name, calendarId: schema.slaPolicies.calendarId }).from(schema.slaPolicies).where(inArray(schema.slaPolicies.id, policyIds)) : [];
  const prio = alias(schema.configOptions, 'portal_prio');
  const targets = policyIds.length
    ? await ctx.tx
        .select({ policyId: schema.slaTargets.policyId, ticketType: schema.slaTargets.ticketType, priorityId: schema.slaTargets.priorityId, priorityKey: prio.key, priorityLabel: prio.label, priorityLevel: prio.level, priorityColor: prio.color, metric: schema.slaTargets.metric, minutes: schema.slaTargets.minutes, calendarTime: schema.slaTargets.calendarTime })
        .from(schema.slaTargets)
        .leftJoin(prio, eq(prio.id, schema.slaTargets.priorityId))
        .where(inArray(schema.slaTargets.policyId, policyIds))
        .orderBy(asc(prio.level), asc(schema.slaTargets.metric))
    : [];
  const matrixContactIds = rows.flatMap((r) => ((r.escalationMatrix ?? []) as { contactId?: string | null }[]).map((m) => m.contactId).filter((x): x is string => !!x));
  const contacts = matrixContactIds.length ? await ctx.tx.select({ id: schema.contacts.id, name: schema.contacts.name, email: schema.contacts.email, phone: schema.contacts.phone, mobile: schema.contacts.mobile, title: schema.contacts.title }).from(schema.contacts).where(and(inArray(schema.contacts.id, matrixContactIds), eq(schema.contacts.customerId, cid))) : [];
  const matrixUserNames = await userNamesOnly(ctx, rows.flatMap((r) => ((r.escalationMatrix ?? []) as { userId?: string | null }[]).map((m) => m.userId)));
  const docs = contractIds.length
    ? await ctx.tx
        .select({ id: schema.attachments.id, entityId: schema.attachments.entityId, filename: schema.attachments.filename, title: schema.attachments.title, docType: schema.attachments.docType, contentType: schema.attachments.contentType, size: schema.attachments.size, createdAt: schema.attachments.createdAt })
        .from(schema.attachments)
        .where(and(eq(schema.attachments.entityType, 'contract'), inArray(schema.attachments.entityId, contractIds), eq(schema.attachments.customerVisible, true)))
        .orderBy(desc(schema.attachments.createdAt))
    : [];

  const policyView = (policyId: string | null) => {
    const p = policyId ? policies.find((x) => x.id === policyId) : undefined;
    if (!p) return null;
    const cal = p.calendarId ? calendars.get(p.calendarId) : undefined;
    // The working day the policy's own calendar converts "business day" with; the table prefers the contract's support hours when it has them.
    const dayMinutes = cal ? workingDayMinutes({ is24x7: cal.is24x7, hours: cal.hours ?? {} }) : defaultCalendar ? workingDayMinutes({ is24x7: defaultCalendar.is24x7, hours: defaultCalendar.hours ?? {} }) : 1440;
    return { id: p.id, name: p.name, calendarName: cal?.name ?? null, dayMinutes, targets: targets.filter((t) => t.policyId === p.id).map(({ policyId: _p, ...t }) => t) };
  };

  const defaultCalendar = [...calendars.values()].find((c) => c.isDefault) ?? null;
  const contracts = coverage.map((c) => {
    const row = rows.find((r) => r.id === c.contract.id);
    const effectivePolicyId = c.contract.slaPolicyId ?? defaultPolicy?.id ?? null;
    const policyCalendarId = policies.find((p) => p.id === effectivePolicyId)?.calendarId ?? null;
    // Support hours: the contract's calendar, else the SLA policy's calendar, else the platform default.
    const cal = (row?.supportHoursCalendarId ? calendars.get(row.supportHoursCalendarId) : undefined) ?? (policyCalendarId ? calendars.get(policyCalendarId) : undefined) ?? defaultCalendar ?? undefined;
    const matrix = ((row?.escalationMatrix ?? []) as { level?: number; name?: string; contactId?: string | null; userId?: string | null; afterMinutes?: number | null }[]).map((m) => {
      const contact = m.contactId ? contacts.find((x) => x.id === m.contactId) : undefined;
      return {
        level: m.level ?? null,
        name: m.name ?? null,
        afterMinutes: m.afterMinutes ?? null,
        // Customer-side contact (their own people) with details; MSP-side escalation point by name only.
        contact: contact ? { name: contact.name, title: contact.title, email: contact.email, phone: contact.mobile ?? contact.phone } : null,
        mspContactName: m.userId ? matrixUserNames.get(m.userId) ?? null : null,
      };
    });
    return {
      id: c.contract.id,
      number: c.contract.number,
      name: c.contract.name,
      status: c.contract.status,
      typeLabel: row?.typeId ? typeLabels.get(row.typeId)?.label ?? null : null,
      startDate: c.contract.startDate,
      endDate: c.contract.endDate,
      renewalDate: row?.renewalDate ?? null,
      autoRenew: row?.autoRenew ?? false,
      daysToExpiry: daysToExpiry(c.contract.endDate),
      supportHours: cal ? { name: cal.name, timezone: cal.timezone, is24x7: cal.is24x7, hours: cal.hours, dayMinutes: workingDayMinutes({ is24x7: cal.is24x7, hours: cal.hours ?? {} }) } : null,
      slaPolicyName: policies.find((p) => p.id === effectivePolicyId)?.name ?? null,
      description: row?.description ?? null,
      responseCommitment: row?.responseCommitment ?? null,
      resolutionCommitment: row?.resolutionCommitment ?? null,
      exclusions: row?.exclusions ?? null,
      slaPolicy: policyView(effectivePolicyId),
      services: c.services.map((s) => ({ id: s.serviceId, name: s.serviceName, domain: s.domain, teamName: s.teamName, slaPolicyName: s.effectiveSlaPolicyName, supportHoursCalendarName: s.supportHoursCalendarName })),
      sites: c.sites,
      allSites: c.sites.length === 0,
      scopeGroups: c.groups.map((g) => ({
        headerId: g.headerId,
        headerLabel: g.headerLabel,
        items: g.items.map((i) => ({ id: i.id, name: i.name, description: i.description, classification: i.classification, serviceName: i.serviceName, siteName: i.siteName, ciTypeName: i.ciTypeName, ticketCategoryLabel: i.ticketCategoryLabel, categoryLabel: i.categoryLabel, typeLabel: i.typeLabel })),
      })),
      escalationMatrix: matrix,
      documents: docs.filter((d) => d.entityId === c.contract.id).map(({ entityId: _e, ...d }) => d),
    };
  });

  const serviceIds = [...new Set(coverage.flatMap((c) => c.services.map((s) => s.serviceId)))];
  const serviceRows = serviceIds.length ? await ctx.tx.select({ id: schema.services.id, name: schema.services.name, description: schema.services.description, domain: schema.services.domain }).from(schema.services).where(inArray(schema.services.id, serviceIds)).orderBy(asc(schema.services.name)) : [];
  const coveredServices = serviceRows.map((s) => {
    const via = coverage.flatMap((c) => c.services.filter((x) => x.serviceId === s.id).map((x) => ({ contractNumber: c.contract.number, teamName: x.teamName, slaPolicyName: x.effectiveSlaPolicyName ?? contracts.find((k) => k.id === c.contract.id)?.slaPolicyName ?? null })));
    return { id: s.id, name: s.name, description: s.description, domain: s.domain, teamName: via.find((v) => v.teamName)?.teamName ?? null, slaPolicyName: via.find((v) => v.slaPolicyName)?.slaPolicyName ?? null, contractNumbers: [...new Set(via.map((v) => v.contractNumber))] };
  });

  return {
    contracts,
    services: coveredServices,
    entitlements: entitlements.map((e) => ({ id: e.id, name: e.name, typeLabel: e.typeLabel, unit: e.unit, period: e.period, quantity: e.quantity, serviceName: e.serviceName, contractNumber: e.contractNumber, contractName: e.contractName, utilization: e.utilization })),
    preview: scope.preview,
  };
}

/**
 * The portal SLA page: `resolution` is the dashboard figure (resolution
 * clocks that ended in the last N whole days, the one helper the home shows,
 * so the two agree; met and breached are doors through the portal list),
 * `byMetric`/`byPriority` are the policy tables (clocks started in the
 * period, every metric: figures by name). A staff preview is fenced like the
 * customer dashboard (the organisation and the caller's security fence).
 */
export async function portalSla(ctx: Ctx, q: { customerId?: string; days: number }) {
  const scope = await resolvePortalCustomer(ctx, 'portal:contracts', q.customerId);
  const from = new Date(Date.now() - q.days * 86_400_000).toISOString();
  const [byMetric, byPriority] = [await slaCompliance(ctx, { customerId: scope.customerId, from, groupBy: 'metric' }), await slaCompliance(ctx, { customerId: scope.customerId, from, groupBy: 'priority' })];
  const today = todayStr();
  const period = { days: q.days, from: addDays(today, -(q.days - 1)), to: today };
  const resolution = await resolutionCompliance(ctx, { from: period.from, to: period.to, fence: sql`${custCond(scope.customerId)} ${socCond(ctx)}` });
  return { days: q.days, from, period, resolution, totals: byMetric.totals, byMetric: byMetric.groups, byPriority: byPriority.groups };
}

// ---------------------------------------------------------------- assets & CIs

export async function portalAssets(ctx: Ctx, q: AssetListQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:assets', q.customerId);
  const coverage: Partial<Parameters<typeof listAssetsFull>[1]> =
    q.expiring === 'warranty30' ? { warrantyExpiringDays: 30 }
    : q.expiring === 'warranty90' ? { warrantyExpiringDays: 90 }
    : q.expiring === 'amc30' ? { amcExpiringDays: 30 }
    : q.expiring === 'amc90' ? { amcExpiringDays: 90 }
    : q.expiring === 'expired' ? { expired: 'any' }
    : {};
  const res = await listAssetsFull(ctx, { page: q.page, pageSize: q.pageSize, customerId: scope.customerId, siteId: q.siteId, categoryId: q.categoryId, lifecycleStage: q.lifecycleStage, q: q.q, sort: q.sort ?? 'tag', order: q.order ?? 'asc', ...coverage });
  return {
    items: res.items.map((a) => ({ id: a.id, tag: a.tag, name: a.name, categoryLabel: a.categoryLabel, siteId: a.siteId, siteName: a.siteName, manufacturer: a.manufacturer, model: a.model, serialNumber: a.serialNumber, location: a.location, statusLabel: a.statusLabel, statusColor: a.statusColor, lifecycleStage: a.lifecycleStage, warrantyEnd: a.warrantyEnd, warranty: a.warranty, amcEnd: a.amcEnd, amc: a.amc, ciName: a.ciName })),
    total: res.total,
    page: res.page,
    pageSize: res.pageSize,
  };
}

/** GET /portal/assets/overview: the customer's own fleet (never another customer's) for the portal assets page. */
export async function portalAssetsOverview(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:assets', requested);
  const o = await assetsOverviewCore(ctx, eq(schema.assets.customerId, scope.customerId));
  return {
    total: o.total,
    byCategory: o.byCategory,
    byLifecycle: o.byLifecycle,
    bySite: o.bySite,
    warranty: o.warranty,
    amc: o.amc,
    expiringSoon: o.expiringSoon.map(({ customerName: _c, ...e }) => e),
    preview: scope.preview,
  };
}

export async function portalCis(ctx: Ctx, q: CiListQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:assets', q.customerId);
  const res = await listCisFull(ctx, { page: q.page, pageSize: q.pageSize, customerId: scope.customerId, siteId: q.siteId, typeId: q.typeId, status: q.status as never, criticality: q.criticality as never, q: q.q, sort: q.sort ?? 'name', order: q.order ?? 'asc' });
  return {
    items: res.items.map((c) => ({ id: c.id, name: c.name, typeName: c.typeName, typeKey: c.typeKey, typeColor: c.typeColor, hostname: c.hostname, ipAddress: c.ipAddress, siteId: c.siteId, siteName: c.siteName, status: c.status, criticality: c.criticality, environment: c.environment, manufacturer: c.manufacturer, model: c.model, serialNumber: c.serialNumber, assetTag: c.assetTag })),
    total: res.total,
    page: res.page,
    pageSize: res.pageSize,
  };
}

// ---------------------------------------------------------------- software and licences (customer administrators)

export interface PortalPosition {
  productId: string;
  publisher: string;
  name: string;
  versionFamily: string | null;
  categoryLabel: string | null;
  metric: string;
  installed: number;
  entitled: number | null;
  unused: number | null;
  utilisationPct: number | null;
  position: string;
  nextEndDate: string | null;
}

/**
 * The organisation's titles and their licence position. Pinned to the
 * caller's customer and built from `complianceFor` with plain selects: never
 * through the staff lists, which need software:read, and never with cost,
 * keys, paperwork, owners, notes or another customer's rows.
 */
export async function portalSoftware(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:software', requested);
  const cid = scope.customerId;
  const today = civilToday();
  const rows = await complianceFor(ctx, { customerId: cid });
  const positions: PortalPosition[] = rows.map((r) => ({ productId: r.productId, publisher: r.publisher, name: r.name, versionFamily: r.versionFamily, categoryLabel: r.categoryLabel, metric: r.metric, installed: r.installed, entitled: r.entitled, unused: r.unused, utilisationPct: r.utilisationPct, position: r.position, nextEndDate: r.nextEndDate }));
  const [installs] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(schema.softwareInstallations).where(eq(schema.softwareInstallations.customerId, cid));
  const l = schema.softwareLicences;
  const [expiring] = await ctx.tx
    .select({ n: sql<number>`count(*)::int` })
    .from(l)
    .where(and(eq(l.customerId, cid), eq(l.isActive, true), sql`${l.successorId} IS NULL`, sql`${l.endDate} >= ${today}::date`, sql`${l.endDate} <= ${addCivilDays(today, 90)}::date`));
  return {
    totals: {
      titles: positions.length,
      installations: installs?.n ?? 0,
      overDeployed: positions.filter((p) => p.position === 'over_deployed').length,
      unlicensed: positions.filter((p) => p.position === 'unlicensed').length,
      expiring90: expiring?.n ?? 0,
    },
    positions,
    preview: scope.preview,
  };
}

export async function portalSoftwareLicences(ctx: Ctx, q: PortalLicenceQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:software', q.customerId);
  const cid = scope.customerId;
  const settings = await loadSoftwareSettings(ctx.tx);
  const today = civilToday();
  const l = schema.softwareLicences;
  const p = schema.softwareProducts;
  const conds: SQL[] = [eq(l.customerId, cid)];
  if (q.productId) conds.push(eq(l.productId, q.productId));
  if (q.status) conds.push(licenceStatusCond(q.status, today, Math.max(0, ...settings.noticeDays)));
  if (q.q) conds.push(or(sql`${l.name} ILIKE ${`%${q.q.replace(/[%_]/g, (m) => `\\${m}`)}%`}`, searchFts(q.q, p.searchVector, p.name, p.publisher)!)!);
  const where = and(...conds);
  const [{ count }] = await ctx.tx.select({ count: sql<number>`count(*)::int` }).from(l).innerJoin(p, eq(p.id, l.productId)).where(where);
  const rows = await ctx.tx
    .select({ id: l.id, name: l.name, productId: l.productId, publisher: p.publisher, product: p.name, versionFamily: p.versionFamily, metric: l.metric, term: l.term, quantity: l.quantity, startDate: l.startDate, endDate: l.endDate, renewalDate: l.renewalDate, autoRenew: l.autoRenew, isActive: l.isActive, successorId: l.successorId, contractNumber: schema.contracts.number })
    .from(l)
    .innerJoin(p, eq(p.id, l.productId))
    .leftJoin(schema.contracts, eq(schema.contracts.id, l.contractId))
    .where(where)
    .orderBy(sql`${l.endDate} ASC NULLS LAST`, asc(l.name))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize);
  const positions = rows.length ? await complianceFor(ctx, { customerId: cid }) : [];
  const posOf = new Map(positions.map((x) => [x.productId, x]));
  return {
    items: rows.map((r) => ({
      id: r.id, name: r.name, productId: r.productId, publisher: r.publisher, product: r.product, versionFamily: r.versionFamily, metric: r.metric, term: r.term, quantity: Number(r.quantity),
      startDate: r.startDate, endDate: r.endDate, renewalDate: r.renewalDate, autoRenew: r.autoRenew,
      status: licenceStatus(r, settings.noticeDays, today), daysLeft: r.endDate ? daysBetween(today, r.endDate) : null,
      installed: posOf.get(r.productId)?.installed ?? 0, contractNumber: r.contractNumber,
    })),
    total: count,
    page: q.page,
    pageSize: q.pageSize,
    preview: scope.preview,
  };
}

export async function portalSoftwareInstallations(ctx: Ctx, q: PortalInstallationQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:software', q.customerId);
  const cid = scope.customerId;
  const i = schema.softwareInstallations;
  const p = schema.softwareProducts;
  const conds: SQL[] = [eq(i.customerId, cid)];
  if (q.productId) conds.push(eq(i.productId, q.productId));
  if (q.q) conds.push(searchFts(q.q, p.searchVector, p.name, i.hostName, i.assignedUser)!);
  const where = and(...conds);
  const [{ count }] = await ctx.tx.select({ count: sql<number>`count(*)::int` }).from(i).innerJoin(p, eq(p.id, i.productId)).where(where);
  const rows = await ctx.tx
    .select({ id: i.id, productId: i.productId, publisher: p.publisher, product: p.name, versionFamily: p.versionFamily, version: i.version, edition: i.edition, host: sql<string | null>`coalesce(${schema.cis.name}, ${schema.assets.tag}, ${i.hostName})`, assignedUser: i.assignedUser, source: i.source, lastSeenAt: i.lastSeenAt })
    .from(i)
    .innerJoin(p, eq(p.id, i.productId))
    .leftJoin(schema.cis, eq(schema.cis.id, i.ciId))
    .leftJoin(schema.assets, eq(schema.assets.id, i.assetId))
    .where(where)
    .orderBy(asc(p.publisher), asc(p.name), sql`coalesce(${schema.cis.name}, ${schema.assets.tag}, ${i.hostName}, ${i.assignedUser}) ASC`)
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize);
  return { items: rows, total: count, page: q.page, pageSize: q.pageSize, preview: scope.preview };
}

// ---------------------------------------------------------------- planned changes

/**
 * Changes scheduled on the organisation's services: the next
 * `changes.portal_horizon_days` days and the last 30. Each item carries the
 * window, a customer-facing state and the services touched, nothing of the
 * plan, the risk, the CAB or the clashes.
 */
export async function portalPlannedChanges(ctx: Ctx, q: PlannedChangesQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:status', q.customerId);
  // The buckets and their counts are the home's "N changes" (one function, `portal/upcoming.ts`).
  const { window, all, counts } = await plannedChangeBuckets(ctx, scope.customerId, { serviceId: q.serviceId, preview: scope.preview });
  const items = (q.state === 'all' ? all : all.filter((x) => x.bucket === q.state)).map((x) => x.item);
  return { window, items, counts, preview: scope.preview };
}

// ---------------------------------------------------------------- maintenance & visits

export async function portalMaintenance(ctx: Ctx, q: { customerId?: string; pastDays: number; futureDays: number }) {
  const scope = await resolvePortalCustomer(ctx, 'portal:access', q.customerId);
  const cid = scope.customerId;
  const today = todayStr();
  const fromDay = addDays(today, -q.pastDays);
  const toDay = addDays(today, q.futureDays);
  const o = schema.pmOccurrences;
  const p = schema.pmPrograms;
  const engineer = alias(schema.users, 'portal_pm_engineer');
  // The window and the `upcoming` flag are the predicates the home and the navigator count with (`portal/upcoming.ts`).
  const ocols = { status: o.status, scheduledDate: o.scheduledDate, plannedDate: o.plannedDate };
  const occDate = sql<string>`coalesce(${o.scheduledDate}, ${o.plannedDate})`;
  const occurrences = await ctx.tx
    .select({ id: o.id, programId: o.programId, programName: p.name, description: p.description, frequency: p.frequency, siteId: p.siteId, siteName: schema.sites.name, plannedDate: o.plannedDate, scheduledDate: o.scheduledDate, status: o.status, completedAt: o.completedAt, fieldVisitId: o.fieldVisitId, engineerName: engineer.name, requiresSiteVisit: p.requiresSiteVisit, upcoming: sql<boolean>`(${upcomingOccurrenceCond(today, ocols)})`, standalone: sql<boolean>`(${occurrenceStandaloneCond(today, toDay, o.fieldVisitId)})` })
    .from(o)
    .innerJoin(p, eq(p.id, o.programId))
    .leftJoin(schema.sites, eq(schema.sites.id, p.siteId))
    .leftJoin(engineer, eq(engineer.id, sql`coalesce(${o.engineerId}, ${p.assignedEngineerId})`))
    .where(and(eq(o.customerId, cid), occurrenceWindowCond(fromDay, toDay, ocols)))
    .orderBy(asc(occDate));

  const v = schema.fieldVisits;
  const veng = alias(schema.users, 'portal_visit_engineer');
  const vtype = alias(schema.configOptions, 'portal_visit_type');
  const vcols = { status: v.status, scheduledStart: v.scheduledStart, createdAt: v.createdAt };
  const visitDate = sql`coalesce(${v.scheduledStart}, ${v.createdAt})`;
  const visitRows = await ctx.tx
    .select({ id: v.id, number: v.number, title: v.title, purpose: v.purpose, status: v.status, typeLabel: vtype.label, siteId: v.siteId, siteName: schema.sites.name, scheduledStart: v.scheduledStart, scheduledEnd: v.scheduledEnd, actualStart: v.actualStart, actualEnd: v.actualEnd, engineerName: veng.name, ticketId: v.ticketId, ticketNumber: T.number, pmOccurrenceId: v.pmOccurrenceId, workSummary: v.workSummary, recommendations: v.recommendations, customerAckAt: v.customerAckAt, customerAckName: v.customerAckName, customerRating: v.customerRating, reportGeneratedAt: v.reportGeneratedAt, createdAt: v.createdAt, upcoming: sql<boolean>`(${upcomingVisitCond(today, vcols)})` })
    .from(v)
    .leftJoin(veng, eq(veng.id, v.engineerId))
    .leftJoin(vtype, eq(vtype.id, v.typeId))
    .leftJoin(schema.sites, eq(schema.sites.id, v.siteId))
    .leftJoin(T, eq(T.id, v.ticketId))
    .where(and(eq(v.customerId, cid), visitWindowCond(fromDay, toDay, vcols)))
    .orderBy(asc(visitDate));
  const visitIds = visitRows.map((r) => r.id);
  const reports = visitIds.length
    ? await ctx.tx
        .select({ id: schema.attachments.id, entityId: schema.attachments.entityId, filename: schema.attachments.filename, docType: schema.attachments.docType, createdAt: schema.attachments.createdAt })
        .from(schema.attachments)
        .where(and(eq(schema.attachments.entityType, 'field_visit'), inArray(schema.attachments.entityId, visitIds), eq(schema.attachments.customerVisible, true)))
        .orderBy(desc(schema.attachments.createdAt))
    : [];
  const reportFor = (visitId: string) => {
    const mine = reports.filter((r) => r.entityId === visitId);
    return mine.find((r) => r.docType === 'report') ?? mine[0] ?? null;
  };
  const visits = visitRows.map((r) => {
    const report = reportFor(r.id);
    return {
      id: r.id,
      number: r.number,
      title: r.title,
      purpose: r.purpose,
      type: r.typeLabel,
      status: r.status,
      siteId: r.siteId,
      siteName: r.siteName,
      scheduledStart: r.scheduledStart,
      scheduledEnd: r.scheduledEnd,
      actualStart: r.actualStart,
      actualEnd: r.actualEnd,
      engineerName: r.engineerName,
      ticket: r.ticketId ? { id: r.ticketId, number: r.ticketNumber } : null,
      pmOccurrenceId: r.pmOccurrenceId,
      workSummary: r.status === 'completed' ? r.workSummary : null,
      recommendations: r.status === 'completed' ? r.recommendations : null,
      acknowledged: !!r.customerAckAt,
      acknowledgedAt: r.customerAckAt,
      acknowledgedBy: r.customerAckName,
      rating: r.customerRating,
      reportAttachmentId: report?.id ?? null,
      reportFilename: report?.filename ?? null,
      canAcknowledge: !scope.preview && r.status === 'completed' && !r.customerAckAt,
      upcoming: r.upcoming === true,
    };
  });
  const pm = occurrences.map((r) => ({
    id: r.id,
    programId: r.programId,
    programName: r.programName,
    description: r.description,
    frequency: r.frequency,
    siteId: r.siteId,
    siteName: r.siteName,
    plannedDate: r.plannedDate,
    scheduledDate: r.scheduledDate,
    date: r.scheduledDate ?? r.plannedDate,
    status: r.status,
    completedAt: r.completedAt,
    fieldVisitId: r.fieldVisitId,
    engineerName: r.engineerName,
    requiresSiteVisit: r.requiresSiteVisit,
    upcoming: r.upcoming === true,
    standalone: r.standalone === true,
  }));
  // An upcoming occurrence with an upcoming visit booked for it is listed as that visit (one row, one count on the home).
  return {
    window: { from: fromDay, to: toDay },
    upcoming: { occurrences: pm.filter((x) => x.upcoming && x.standalone).map(({ standalone: _s, ...x }) => x), visits: visits.filter((x) => x.upcoming) },
    past: { occurrences: pm.filter((x) => !x.upcoming).map(({ standalone: _s, ...x }) => x).reverse(), visits: visits.filter((x) => !x.upcoming).reverse() },
    preview: scope.preview,
  };
}

export async function acknowledgePortalVisit(ctx: Ctx, visitId: string, input: AcknowledgeBody) {
  const scope = await resolvePortalCustomer(ctx, 'portal:access', null, { mutation: true });
  const [visit] = await ctx.tx.select({ id: schema.fieldVisits.id, customerId: schema.fieldVisits.customerId }).from(schema.fieldVisits).where(eq(schema.fieldVisits.id, visitId)).limit(1);
  if (!visit || visit.customerId !== scope.customerId) throw new NotFoundError('Visit');
  await acknowledgeVisit(ctx, visitId, { name: input.name, title: input.title ?? undefined, notes: input.notes ?? undefined, rating: input.rating ?? undefined });
  const view = await portalMaintenance(ctx, { pastDays: 365, futureDays: 365 });
  return [...view.past.visits, ...view.upcoming.visits].find((x) => x.id === visitId) ?? { id: visitId, acknowledged: true };
}

// ---------------------------------------------------------------- reports

export async function portalReports(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:reports', requested);
  const r = schema.reportRuns;
  const rows = await ctx.tx
    .select({ id: r.id, name: r.name, reportKey: r.reportKey, parameters: r.parameters, format: r.format, status: r.status, attachmentId: r.attachmentId, rowCount: r.rowCount, startedAt: r.startedAt, finishedAt: r.finishedAt, createdAt: r.createdAt, filename: schema.attachments.filename, size: schema.attachments.size })
    .from(r)
    .leftJoin(schema.attachments, eq(schema.attachments.id, r.attachmentId))
    .where(and(eq(r.customerId, scope.customerId), eq(r.portalVisible, true)))
    .orderBy(desc(r.createdAt))
    .limit(200);
  return { items: rows.map((x) => ({ ...x, generatedAt: x.finishedAt ?? x.createdAt })), total: rows.length };
}

// ---------------------------------------------------------------- catalog

/** How far back the portal counts an organisation's requests for the "Frequently requested" strip, and how many items it names. */
export const FREQUENT_ITEMS_DAYS = 90;
export const FREQUENT_ITEMS_LIMIT = 8;

type PortalCatalogRow = Awaited<ReturnType<typeof listCatalogItems>>['items'][number];

/** One catalog item as the portal shows it on a card: identity, path, class, target and the shape of its form (the fields themselves come with `portalCatalogItem`). */
function portalCatalogCard(i: PortalCatalogRow, target: PortalFulfilmentTarget | null) {
  return {
    id: i.id,
    key: i.key,
    name: i.name,
    description: i.description,
    icon: i.icon,
    categoryId: i.categoryId,
    categoryLabel: i.categoryLabel,
    serviceId: i.serviceId,
    serviceName: i.serviceName,
    ticketCategoryId: i.ticketCategoryId,
    rootId: i.rootId,
    rootLabel: i.rootLabel,
    subLabel: i.ticketCategoryLabel,
    defaultPriorityId: i.defaultPriorityId,
    defaultPriorityLabel: i.defaultPriorityLabel,
    requiresApproval: !!i.approvalWorkflowId,
    slaPolicyName: i.slaPolicyName,
    fulfilmentClassLabel: i.fulfilmentClassLabel,
    fulfilmentTarget: target,
    // The form is fetched when the item is picked (`GET /portal/catalog/:id`); the list says how many fields it asks and whether they are the item's own or the one Details field.
    formFieldCount: i.effectiveFormSchema.length,
    hasOwnForm: (i.formSchema ?? []).length > 0,
    sortOrder: i.sortOrder,
  };
}

/**
 * The request catalog as the portal browses it: every visible item with its
 * path (`rootLabel` › `subLabel`, the Main → Sub grouping), the class and the
 * target a request would start for the organisation, the shape of its form,
 * and `frequentItemIds`: the organisation's most-requested visible items over
 * the last 90 days, most requested first, empty until requests exist. The
 * forms themselves are not in the list (five hundred items would carry three
 * hundred copies of nine forms): `portalCatalogItem` gives one item with its
 * fields when the requester picks it.
 */
export async function portalCatalog(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', requested);
  const res = await listCatalogItems(ctx, scope.preview ? { portal: true, customerId: scope.customerId } : {});
  const targets = await fulfilmentTargetsFor(ctx, scope.customerId, res.items);
  const visible = new Set(res.items.map((i) => i.id));
  const since = new Date(Date.now() - FREQUENT_ITEMS_DAYS * 86_400_000);
  const frequent = await ctx.tx
    .select({ id: schema.tickets.catalogItemId, n: sql<number>`count(*)::int` })
    .from(schema.tickets)
    .where(and(eq(schema.tickets.customerId, scope.customerId), eq(schema.tickets.type, 'request'), sql`${schema.tickets.catalogItemId} IS NOT NULL`, sql`${schema.tickets.createdAt} >= ${since.toISOString()}::timestamptz`))
    .groupBy(schema.tickets.catalogItemId)
    .orderBy(desc(sql`count(*)`), asc(schema.tickets.catalogItemId));
  const frequentItemIds = frequent.map((r) => r.id).filter((id): id is string => !!id && visible.has(id)).slice(0, FREQUENT_ITEMS_LIMIT);
  return { items: res.items.map((i) => portalCatalogCard(i, targets.get(i.id) ?? null)), frequentItemIds };
}

/**
 * One catalog item for the requester who picked it: the card plus `formSchema`,
 * the fields the request must fill (the item's own form, or the one required
 * Details field when it has none). Fenced as the list is: an inactive, hidden
 * or not-offered item reads as not found.
 */
export async function portalCatalogItem(ctx: Ctx, id: string, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:tickets', requested);
  // The same fence as the list, narrowed to the one row: a hidden, inactive or not-offered item is simply not in it.
  const res = await listCatalogItems(ctx, { ...(scope.preview ? { portal: true, customerId: scope.customerId } : {}), ids: [id] });
  const item = res.items[0];
  if (!item) throw new NotFoundError('Catalog item');
  const targets = await fulfilmentTargetsFor(ctx, scope.customerId, [item]);
  return { ...portalCatalogCard(item, targets.get(item.id) ?? null), formSchema: item.effectiveFormSchema };
}

/** What a requester reads under a catalog item: the class and the clock it would start for their organisation. */
export interface PortalFulfilmentTarget {
  classKey: string;
  classLabel: string;
  minutes: number;
  calendarTime: boolean;
  dayMinutes: number;
  /** The target through `formatTarget` ("2 bd", "2 days"). */
  label: string;
  /** The class in words ("2 business days", "2 days, 24x7"). */
  words: string;
  agreedDate: boolean;
}

/**
 * The resolution clock a request from each classed item would start for the
 * organisation, computed the way `applySlas` would: the contract the request
 * would fall under (`selectContractForTicket`), the policy that contract, the
 * item or the platform default gives, the 24x7 flag of that policy's request
 * resolution row, and the working day of the calendar that flag resolves to
 * (the contract's support hours or the policy calendar; 1,440 on calendar
 * time). One policy resolution per distinct service and item policy, so the
 * whole catalog costs a handful of queries.
 */
async function fulfilmentTargetsFor(ctx: Ctx, customerId: string, items: { id: string; serviceId: string | null; slaPolicyId: string | null; defaultPriorityId: string | null; fulfilmentClassId: string | null }[]) {
  const out = new Map<string, PortalFulfilmentTarget>();
  const classIds = [...new Set(items.map((i) => i.fulfilmentClassId).filter((x): x is string => !!x))];
  if (!classIds.length) return out;
  const classRows = await ctx.tx.select(fulfilmentClassColumns()).from(schema.configOptions).where(inArray(schema.configOptions.id, classIds));
  const classes = new Map<string, FulfilmentClass>();
  for (const row of classRows) {
    const cls = fulfilmentClassOf(row);
    if (cls) classes.set(cls.id, cls);
  }
  const contexts = new Map<string, Promise<{ calendarTime: boolean; dayMinutes: number } | null>>();
  const contextFor = (item: (typeof items)[number]) => {
    const key = `${item.serviceId ?? ''}|${item.slaPolicyId ?? ''}|${item.defaultPriorityId ?? ''}`;
    let p = contexts.get(key);
    if (!p) {
      p = (async () => {
        const contract = await selectContractForTicket(ctx.tx, { customerId, serviceId: item.serviceId });
        const sel = await selectPolicy(ctx.tx, { ticketType: 'request', customerId, serviceId: item.serviceId, contractId: contract?.contractId ?? null, explicitPolicyId: item.slaPolicyId });
        if (!sel) return null;
        const [policy] = await ctx.tx.select({ id: schema.slaPolicies.id, calendarId: schema.slaPolicies.calendarId, holidayCalendarId: schema.slaPolicies.holidayCalendarId }).from(schema.slaPolicies).where(eq(schema.slaPolicies.id, sel.policyId)).limit(1);
        if (!policy) return null;
        const rows = await ctx.tx.select({ ticketType: schema.slaTargets.ticketType, priorityId: schema.slaTargets.priorityId, metric: schema.slaTargets.metric, calendarTime: schema.slaTargets.calendarTime }).from(schema.slaTargets).where(eq(schema.slaTargets.policyId, policy.id));
        const calendarTime = resolveTargets(rows, 'request', item.defaultPriorityId).find((t) => t.metric === 'resolution')?.calendarTime ?? false;
        const cal = await resolveCalendar(ctx.tx, { policy, contractId: contract?.contractId ?? null, serviceId: item.serviceId, calendarTime });
        return { calendarTime, dayMinutes: workingDayMinutes(cal) };
      })();
      contexts.set(key, p);
    }
    return p;
  };
  for (const item of items) {
    const cls = item.fulfilmentClassId ? classes.get(item.fulfilmentClassId) : undefined;
    if (!cls) continue;
    const c = await contextFor(item);
    if (!c) continue;
    const minutes = fulfilmentMinutes(cls, c.dayMinutes);
    out.set(item.id, { classKey: cls.key, classLabel: cls.label, minutes, calendarTime: c.calendarTime, dayMinutes: c.dayMinutes, label: formatTarget(minutes, c.dayMinutes, c.calendarTime), words: fulfilmentWords(cls, c.calendarTime), agreedDate: cls.agreedDate });
  }
  return out;
}

// ---------------------------------------------------------------- users

type IamUser = Awaited<ReturnType<typeof iam.getUser>>;
type IamListUser = Awaited<ReturnType<typeof iam.listUsers>>['items'][number];

function portalRoleOf(roles: { key: string }[]): PortalRoleKey | null {
  if (roles.some((r) => r.key === 'customer_admin')) return 'customer_admin';
  if (roles.some((r) => r.key === 'customer_user')) return 'customer_user';
  return null;
}

/** May approve on behalf of the organisation: an administrator by role, any other user through the customer approver role. */
const canApproveOf = (roles: { key: string }[]) => roles.some((r) => r.key === 'customer_admin' || r.key === APPROVER_ROLE_KEY);

function safeUser(ctx: Ctx, u: IamUser | IamListUser) {
  return { id: u.id, email: u.email, name: u.name, phone: u.phone, whatsappOptIn: u.whatsappOptIn, whatsappVerifiedAt: u.whatsappVerifiedAt, assistantOn: u.assistantOn === true, title: u.title, status: u.status, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt, role: portalRoleOf(u.roles), roleName: u.roles.find((r) => r.key === portalRoleOf(u.roles))?.name ?? null, canApprove: canApproveOf(u.roles), isSelf: u.id === ctx.user.id };
}

async function portalRole(ctx: Ctx, key: string) {
  if (!(PORTAL_ROLE_KEYS as readonly string[]).includes(key)) throw new ValidationError(`Portal users can only hold the ${PORTAL_ROLE_KEYS.join(' or ')} role`);
  const [role] = await ctx.tx.select({ id: schema.roles.id, key: schema.roles.key, userType: schema.roles.userType }).from(schema.roles).where(eq(schema.roles.key, key)).limit(1);
  if (!role || role.userType !== 'customer') throw new ValidationError('Portal role is not configured');
  return role;
}

/**
 * The full role list of a portal user, written in one `setUserRoles` call (it deletes and re-inserts): the base role,
 * plus the customer approver role when the right is wanted and the base role does not already hold it (an administrator
 * approves by role, so `canApprove` is a no-op for one). Every assignment is scoped to the user's own organisation.
 */
async function portalRoleList(ctx: Ctx, customerId: string, baseKey: string, approver: boolean) {
  const base = await portalRole(ctx, baseKey);
  const list = [{ roleId: base.id, customerId }];
  if (approver && base.key !== 'customer_admin') {
    const [role] = await ctx.tx.select({ id: schema.roles.id, userType: schema.roles.userType }).from(schema.roles).where(eq(schema.roles.key, APPROVER_ROLE_KEY)).limit(1);
    if (!role || role.userType !== 'customer') throw new ValidationError('The customer approver role is not configured');
    list.push({ roleId: role.id, customerId });
  }
  return list;
}

async function loadOwnUser(ctx: Ctx, customerId: string, id: string) {
  const [u] = await ctx.tx.select({ id: schema.users.id, userType: schema.users.userType, customerId: schema.users.customerId }).from(schema.users).where(eq(schema.users.id, id)).limit(1);
  if (!u || u.userType !== 'customer' || u.customerId !== customerId) throw new NotFoundError('User');
  return u;
}

export async function listPortalUsers(ctx: Ctx, q: UserListQuery) {
  const scope = await resolvePortalCustomer(ctx, 'portal:manage_users', q.customerId);
  const res = await iam.listUsers(ctx, { page: q.page, pageSize: q.pageSize, q: q.q, status: q.status, userType: 'customer', customerId: scope.customerId, sort: 'name', order: 'asc' });
  return { items: res.items.map((u) => safeUser(ctx, u)), total: res.total, page: res.page, pageSize: res.pageSize };
}

export async function createPortalUser(ctx: Ctx, input: CreateUserBody) {
  const scope = await resolvePortalCustomer(ctx, 'portal:manage_users', null, { mutation: true });
  const res = await iam.createUser(ctx, {
    email: input.email,
    name: input.name,
    phone: input.phone ?? undefined,
    title: input.title ?? undefined,
    userType: 'customer',
    customerId: scope.customerId,
    roleIds: await portalRoleList(ctx, scope.customerId, input.role, input.canApprove === true),
    teamIds: [],
    customerAccess: [],
    sendWelcome: true,
  });
  return { user: safeUser(ctx, res.user), temporaryPassword: res.temporaryPassword ?? null };
}

/**
 * Edits a user of the administrator's own organisation (`loadOwnUser`: a user of another organisation is not found, whatever
 * the patch). A role or approval-right change is refused on oneself and written as one full role list (the base role, kept
 * or changed, plus the approver role when the right is kept or granted), so a role edit never drops the approval right.
 */
export async function updatePortalUser(ctx: Ctx, id: string, patch: UpdateUserBody) {
  const scope = await resolvePortalCustomer(ctx, 'portal:manage_users', null, { mutation: true });
  await loadOwnUser(ctx, scope.customerId, id);
  const fields: Parameters<typeof iam.updateUser>[2] = {};
  if (patch.name !== undefined) fields.name = patch.name;
  if (patch.phone !== undefined) fields.phone = patch.phone ?? undefined;
  if (patch.title !== undefined) fields.title = patch.title ?? undefined;
  if (patch.status !== undefined) fields.status = patch.status;
  if (patch.whatsappOptIn !== undefined) fields.whatsappOptIn = patch.whatsappOptIn;
  if (Object.keys(fields).length) await iam.updateUser(ctx, id, fields);
  if (patch.role !== undefined || patch.canApprove !== undefined) {
    if (id === ctx.user.id) throw new ValidationError('You cannot change your own role');
    const current = await iam.getUser(ctx, id);
    // The base role is kept unless the patch names one; a user without a portal role (staff gave them the approver role alone) is not silently given one.
    const baseKey = patch.role ?? portalRoleOf(current.roles);
    if (!baseKey) throw new ValidationError('The user has no portal role; set the role first');
    // The right is kept unless the patch says: an administrator demoted to User by role alone keeps it as the approver role.
    const approver = patch.canApprove ?? canApproveOf(current.roles);
    await iam.setUserRoles(ctx, id, await portalRoleList(ctx, scope.customerId, baseKey, approver));
  }
  return safeUser(ctx, await iam.getUser(ctx, id));
}

export async function resetPortalUserPassword(ctx: Ctx, id: string) {
  const scope = await resolvePortalCustomer(ctx, 'portal:manage_users', null, { mutation: true });
  await loadOwnUser(ctx, scope.customerId, id);
  const res = await iam.adminResetPassword(ctx, id);
  return { temporaryPassword: res.temporaryPassword ?? null };
}

/** A customer administrator revokes a user's WhatsApp number (chat off and verification cleared); a user of another organisation is not found. */
export async function unlinkPortalUserWhatsApp(ctx: Ctx, id: string) {
  const scope = await resolvePortalCustomer(ctx, 'portal:manage_users', null, { mutation: true });
  await loadOwnUser(ctx, scope.customerId, id);
  return revokeNumber(ctx, id, { by: 'portal_admin' });
}

export { COVERING_STATUSES, isPortalUser };

// ---------------------------------------------------------------- banners

/**
 * What the portal shows above every page: active major incidents the service desk chose to
 * announce (portal banner on, with the latest stakeholder update) and the announcements aimed
 * at this organisation or at everyone. Row-level security already limits the rows to the
 * caller's customer; the scope check keeps previews honest.
 */
export async function portalBanners(ctx: Ctx, requested?: string | null) {
  const scope = await resolvePortalCustomer(ctx, 'portal:access', requested);
  const incidents = await majorIncidentBanners(ctx.tx, scope.customerId);
  const announcements = await visibleAnnouncements(ctx.tx, { staff: false, customerId: scope.customerId });
  return { items: [...incidents, ...announcements.map((a) => ({ kind: 'announcement' as const, ...a }))] };
}
