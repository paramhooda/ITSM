import { ticketListPath } from '@itsm/shared';
/**
 * "Needs attention" rules for record pages, as pure functions over the detail payload each
 * page already loads: nothing here fetches, reads the clock or touches React, so the rules
 * are unit-testable with a fixed `now`. Each function returns `AttentionItem`s for
 * `RecordAttention`; a record with nothing wrong gets an empty list (and no strip).
 *
 * Rules only use fields the payload really carries. Where a signal is missing from the API
 * (for example the priority of a CI's open tickets) the rule is left out rather than guessed.
 */
import type { AttentionItem } from './RecordAttention';
import { fmtDate, fmtDuration, titleCase } from '@/lib/format';
import type { TicketDetail } from '@/components/tickets/types';
import type { VisitDetail } from '@/components/field/types';
import type { Contact, CustomerDetail, CustomerOverview, Site } from '@/components/customers/types';
import type { ContractDetail } from '@/components/contracts/types';
import type { Coverage } from '@/components/assets/CoverageBadge';

export type Clock = Date | number;
type Action = NonNullable<AttentionItem['action']>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ms = (now: Clock) => (typeof now === 'number' ? now : now.getTime());
const at = (iso: string) => new Date(iso).getTime();
/** Whole minutes from `iso` up to `now`, never negative. */
const minutesSince = (iso: string, now: Clock) => Math.max(0, Math.round((ms(now) - at(iso)) / MINUTE));
/** "3h ago", "2d 4h ago". */
const ago = (iso: string, now: Clock) => `${fmtDuration(minutesSince(iso, now))} ago`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const call = (label: string, fn?: () => void): Action | undefined => (fn ? { label, onClick: fn } : undefined);

const OPEN_CATEGORIES = new Set(['new', 'open', 'pending']);
/** Status key the API uses for "waiting on the customer" (apps/api/src/modules/tickets/status.ts). */
const AWAITING_CUSTOMER_KEY = 'pending_customer';

// ---------------------------------------------------------------- ticket

export interface TicketAttentionActions {
  /** The page's assign-to-me mutation; omit when the viewer cannot assign. */
  onAssignMe?: () => void;
  /** Opens the escalate dialog; omit when the viewer cannot escalate. */
  onEscalate?: () => void;
  /** Focuses the reply composer; omit when the viewer cannot comment. */
  onNudge?: () => void;
  /** Opens the scope dialog; omit when the viewer cannot classify scope. */
  onScope?: () => void;
  /** Opens the declare-major dialog; omit when the viewer cannot declare or the ticket is not an open incident. */
  onDeclareMajor?: () => void;
  /** Focuses the major incident panel's update composer; omit when the viewer cannot run the major incident. */
  onPostUpdate?: () => void;
  /** Confirms the commander the API put in command by default (sends the same id back); omit when the viewer cannot run the major incident. */
  onConfirmCommander?: () => void;
}

export interface TicketAttentionOptions {
  /**
   * The chips sit inside the ticket state banner, whose headline and primary already say what the ticket waits for:
   * the flags the banner restates (waiting on the customer, unassigned, approval pending) are left out, and the
   * major incident chip carries no tab link (the banner is the command strip).
   */
  inBanner?: boolean;
}

/** A satisfaction rating of 2 or less: the one flag an ended ticket carries, with the call as its remedy. */
export const LOW_RATING_MAX = 2;

/**
 * Flags for an MSP engineer opening a ticket. Resolved, closed and cancelled tickets have nothing pending, so they get
 * none, except a low satisfaction rating, which is the loudest fact on an ended ticket and asks for a call.
 */
export function ticketAttention(t: TicketDetail, now: Clock, act: TicketAttentionActions = {}, opts: TicketAttentionOptions = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const survey = t.survey && t.survey.status === 'answered' ? t.survey : null;
  if (survey && survey.rating != null && survey.rating <= LOW_RATING_MAX) {
    const phone = t.requesterContact?.phone ?? null;
    items.push({ key: 'low-rating', tone: 'bad', text: `Rated ${survey.rating}/5${survey.answeredBy ? ` by ${survey.answeredBy.name}` : ''}`, action: phone ? { label: 'Call the requester', href: `tel:${phone}` } : undefined });
  }
  if (!OPEN_CATEGORIES.has(t.status?.category ?? 'open')) return items;

  // SLA clocks: every breached metric (the engine may not have swept a running clock that is already past due),
  // then the nearest running clock that is at risk (< 25 % left, or the policy's own warn threshold).
  const breached = t.slas.filter((s) => s.state === 'breached' || (s.state === 'running' && s.remainingMinutes < 0));
  for (const s of breached) {
    const primary = s.metric === 'resolution' || s.metric === 'restoration';
    items.push({ key: `sla-breached-${s.metric}`, tone: primary ? 'bad' : 'warn', text: `${s.label} SLA breached ${ago(s.breachedAt ?? s.dueAt, now)}`, action: primary ? call('Escalate', act.onEscalate) : undefined });
  }
  const atRisk = t.slas
    .filter((s) => s.state === 'running' && s.remainingMinutes >= 0 && (s.warned || s.remainingMinutes < s.targetMinutes * 0.25))
    .sort((a, b) => a.remainingMinutes - b.remainingMinutes)[0];
  if (atRisk) items.push({ key: 'sla-at-risk', tone: 'warn', text: `${atRisk.label} SLA at risk · ${fmtDuration(atRisk.remainingMinutes)} left` });
  // The forecast: the risk job rates the ticket likely to breach although no clock says so yet (a breached or at-risk clock already says it louder).
  if (t.breachRisk?.level === 'high' && !breached.length && !atRisk) items.push({ key: 'breach-risk', tone: 'warn', text: `Likely to breach · ${t.breachRisk.reason}`, action: call('Escalate', act.onEscalate) });
  // The customer's mood: an unhappy last comment deserves a reply before anything else on the ticket.
  if (t.lastSentiment && (t.lastSentiment.sentiment === 'negative' || t.lastSentiment.sentiment === 'angry')) {
    items.push({ key: 'sentiment', tone: t.lastSentiment.sentiment === 'angry' ? 'bad' : 'warn', text: `The customer sounded ${t.lastSentiment.sentiment === 'angry' ? 'angry' : 'unhappy'}${t.lastSentiment.at ? ` ${ago(t.lastSentiment.at, now)}` : ''}`, action: call('Reply', act.onNudge) });
  }

  // Major incident: the stakeholder update cadence is the promise the team made; say when it slips.
  if (t.isMajor) {
    const due = t.major?.status === 'active' ? t.major.nextUpdateDueAt : null;
    const overdueBy = due ? Math.round((ms(now) - at(due)) / MINUTE) : 0;
    // In the banner the major chip has no tab to open (the banner is the command strip and the panel sits below); elsewhere the chip opens the Major incident tab.
    const command = (label: string) => (opts.inBanner ? call(label, act.onPostUpdate) : { label, to: '?tab=major' });
    if (due && overdueBy > 0) items.push({ key: 'major', tone: 'bad', text: `Major incident · stakeholder update overdue by ${fmtDuration(overdueBy)}`, action: command('Post update') });
    else if (due) items.push({ key: 'major', tone: 'bad', text: `Major incident · next update due in ${fmtDuration(-overdueBy)}`, action: command('Incident command') });
    else items.push({ key: 'major', tone: 'bad', text: 'Major incident', action: command('Incident command') });
    // Created with the major flag, the incident opened with the assignee in command (the form has no commander field): say so until someone confirms or changes them.
    if (t.major?.commanderDefaulted && t.major.status !== 'demoted') items.push({ key: 'commander-default', tone: 'info', text: `Commander: ${t.major.commanderName ?? 'the assignee'} (by default; confirm)`, action: call('Confirm', act.onConfirmCommander) });
  } else if (t.type === 'incident' && (t.priority?.level ?? 99) === 1 && act.onDeclareMajor) {
    items.push({ key: 'p1-not-major', tone: 'info', text: 'P1 incident not declared major', action: call('Declare major', act.onDeclareMajor) });
  }

  if (!t.assigneeId && !opts.inBanner) {
    const mins = minutesSince(t.createdAt, now);
    items.push({ key: 'unassigned', tone: 'warn', text: mins < 60 ? 'Unassigned' : `Unassigned for ${fmtDuration(mins)}`, action: call('Assign to me', act.onAssignMe) });
  }

  // Waiting on the customer: said from the first minute (the pending block says since when, else the paused clock, else the last activity); the banner says it itself.
  const awaitingCustomer = t.pending?.waitingOn === 'customer' || (!t.pending && t.status?.key === AWAITING_CUSTOMER_KEY);
  if (awaitingCustomer) {
    const since = t.pending?.setAt ?? t.pending?.slaPausedSince ?? t.slas.find((s) => s.state === 'paused' && s.pausedAt)?.pausedAt ?? t.lastActivityAt;
    if (!opts.inBanner) items.push({ key: 'awaiting-customer', tone: 'warn', text: `Awaiting customer for ${fmtDuration(minutesSince(since, now))}`, action: call('Nudge customer', act.onNudge) });
  } else if (ms(now) - at(t.lastActivityAt) > 3 * DAY) {
    items.push({ key: 'stale', tone: 'warn', text: `No activity for ${fmtDuration(minutesSince(t.lastActivityAt, now))}` });
  }

  if (t.approvalStatus === 'pending' && !opts.inBanner) items.push({ key: 'approval', tone: 'info', text: 'Approval pending', action: { label: 'Approvals', to: '?tab=approvals' } });
  // The onboarding guards' flags (commit 7): raised while the customer was still being set up, or with no covering contract; both stay with the ticket.
  if (t.customFields?.onboarding === true) items.push({ key: 'onboarding', tone: 'info', text: 'Raised while the customer was still being set up', action: { label: 'Customer', to: `/customers/${t.customerId}` } });
  if (t.customFields?.noCoveringContract === true) items.push({ key: 'no-covering-contract', tone: 'warn', text: 'No covering contract when raised', action: { label: 'Contracts', to: `/customers/${t.customerId}?tab=contracts` } });
  // A change the questionnaire rates high that nobody has approved yet.
  if (t.type === 'change' && t.change?.riskLevel === 'high' && t.approvalStatus !== 'approved' && t.approvalStatus !== 'not_required') items.push({ key: 'change-risk', tone: 'warn', text: `High-risk change${t.change.riskScore != null ? ` (${t.change.riskScore}/100)` : ''} not yet approved`, action: { label: 'Plan', to: '?tab=plan' } });
  // Scheduling: the live clashes of the window (a blackout is the louder one), an unscored window, and the CAB slot.
  if (t.type === 'change' && t.change?.conflicts?.length) {
    const blackout = t.change.conflicts.find((c) => c.kind === 'blackout');
    if (blackout?.blackout) items.push({ key: 'change-blackout', tone: 'bad', text: `Scheduled inside the blackout window "${blackout.blackout.name}"`, action: { label: 'Plan', to: '?tab=plan' } });
    const clashes = t.change.conflicts.filter((c) => c.kind !== 'blackout').length;
    if (clashes) items.push({ key: 'change-conflict', tone: 'warn', text: `Clashes with ${plural(clashes, 'other change')} (shared systems or the same service)`, action: { label: 'Plan', to: '?tab=plan' } });
  }
  if (t.type === 'change' && t.change?.scheduledStart && t.change.riskLevel == null) items.push({ key: 'change-unassessed', tone: 'info', text: 'Risk not assessed', action: { label: 'Plan', to: '?tab=plan' } });
  if (t.type === 'change' && t.change?.cabMeeting && t.change.cabMeeting.status !== 'cancelled') items.push({ key: 'change-cab', tone: 'info', text: `On the CAB agenda: ${t.change.cabMeeting.title} · ${fmtDate(t.change.cabMeeting.scheduledAt)}${t.change.cabMeeting.decision !== 'pending' ? ` · ${titleCase(t.change.cabMeeting.decision)}` : ''}`, action: { label: 'Meeting', to: `/operations/cab/${t.change.cabMeeting.id}` } });
  if (t.scopeStatus === 'out_of_scope') items.push({ key: 'scope', tone: 'warn', text: 'Out of contract scope', action: call('Scope', act.onScope) });
  if (t.reopenCount > 0) items.push({ key: 'reopened', tone: 'info', text: `Reopened ${t.reopenCount}×` });

  const problem = t.type === 'problem' ? undefined : t.links.find((l) => l.ticket.type === 'problem');
  if (problem) items.push({ key: 'problem', tone: 'info', text: `Linked to problem ${problem.ticket.number}`, action: { label: 'Open', to: `/tickets/${problem.ticket.id}` } });

  return items;
}

// ---------------------------------------------------------------- configuration item

/** The slice of the CI detail payload the rules read (the page's `CiDetail` satisfies it structurally). */
export interface CiAttentionInput {
  status: string;
  environment?: string | null;
  ownerTeamId?: string | null;
  relationshipCount: number;
  discoverySource?: string | null;
  discoveredAt?: string | null;
  lastSeenAt?: string | null;
  openTickets: { id: string }[];
}

/**
 * Flags for a CI. The payload's open tickets carry no priority, so "critical CI with an open P1"
 * is deliberately not derived here.
 */
export function ciAttention(ci: CiAttentionInput, now: Clock, act: { onEdit?: () => void } = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const edit = call('Edit', act.onEdit);
  const open = ci.openTickets.length;
  const parked = ci.status === 'retired' || ci.status === 'inactive';

  if (parked && open > 0) items.push({ key: 'parked-open', tone: 'bad', text: `${titleCase(ci.status)} with ${plural(open, 'open ticket')}`, action: { label: 'Tickets', to: '?tab=tickets' } });
  // The twin of `enforcement.ci_owner_required`: a hand-made item is refused without an owner (warn); a discovered one is exempt and only noted (info); a retired one is past owning.
  if (!ci.ownerTeamId && ci.status !== 'retired') items.push({ key: 'no-owner', tone: ci.discoverySource ? 'info' : 'warn', text: ci.discoverySource ? 'No owner team (discovered; set one)' : 'No owner team', action: edit });
  if (ci.discoverySource) {
    if (!ci.lastSeenAt) items.push({ key: 'never-seen', tone: 'warn', text: ci.discoveredAt ? `Not seen by discovery since ${fmtDate(ci.discoveredAt)}` : 'Never seen by discovery' });
    else if (ms(now) - at(ci.lastSeenAt) > 30 * DAY) items.push({ key: 'stale', tone: 'warn', text: `Not seen by discovery for ${fmtDuration(minutesSince(ci.lastSeenAt, now))}` });
  }
  if (ci.relationshipCount === 0 && ci.status !== 'retired') items.push({ key: 'no-relationships', tone: 'info', text: 'No relationships mapped', action: { label: 'Relationships', to: '?tab=relationships' } });
  if (!ci.environment) items.push({ key: 'no-environment', tone: 'info', text: 'Environment not set', action: edit });

  return items;
}

// ---------------------------------------------------------------- team and catalog item (the configuration twins)

/** The slice of a team row the rule reads (the roster's `Team` and the admin page's row both satisfy it). */
export interface TeamAttentionInput {
  isActive?: boolean;
  managerUserId?: string | null;
  manager?: { id: string } | null;
}

/**
 * The record-side twin of `enforcement.team_manager_required`: an active team without a manager reads "No manager"
 * with *Edit* (the admin form, where the mark sits); the Overview counts the same rows.
 */
export function teamAttention(t: TeamAttentionInput, act: { onEdit?: () => void; editTo?: string } = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const edit: Action | undefined = act.onEdit ? { label: 'Edit', onClick: act.onEdit } : act.editTo ? { label: 'Edit', to: act.editTo } : undefined;
  const manager = t.managerUserId ?? t.manager?.id ?? null;
  if (t.isActive !== false && !manager) items.push({ key: 'no-manager', tone: 'warn', text: 'No manager', action: edit });
  return items;
}

/** The slice of a catalog item the rules read. */
export interface CatalogItemAttentionInput {
  isActive: boolean;
  teamId: string | null;
  ticketCategoryId: string | null;
}

/**
 * The record-side twins of the catalog rules (`catalog_item_team_required`, `catalog_item_category_required`): an
 * active item without a fulfilment team or a ticket category, each with *Edit* (the field in the drawer).
 */
export function catalogItemAttention(i: CatalogItemAttentionInput, act: { onEdit?: () => void } = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (!i.isActive) return items;
  const edit = call('Edit', act.onEdit);
  if (!i.teamId) items.push({ key: 'no-team', tone: 'warn', text: 'No fulfilment team', action: edit });
  if (!i.ticketCategoryId) items.push({ key: 'no-category', tone: 'warn', text: 'No ticket category', action: edit });
  return items;
}

// ---------------------------------------------------------------- asset

/** The slice of the asset detail payload the rules read (the page's `AssetDetail` satisfies it structurally). */
export interface AssetAttentionInput {
  lifecycleStage: string;
  /** Config-option key of the asset status (`in_use`, `in_stock`, `retired`, …). */
  statusKey?: string | null;
  warranty: Coverage;
  amc: Coverage;
  eol: Coverage;
  ci: { id: string } | null;
  amcContract: { id: string } | null;
}

/** Expired coverage is bad; coverage ending within 30 days is a warning; anything else is quiet. */
function coverageFlag(key: string, label: string, c: Coverage, action?: Action): AttentionItem | null {
  if (c.status === 'expired') return { key, tone: 'bad', text: `${label} expired ${Math.abs(c.days ?? 0)}d ago`, action };
  if (c.status === 'expiring' && c.days !== null && c.days <= 30) return { key, tone: 'warn', text: c.days === 0 ? `${label} expires today` : `${label} expires in ${c.days}d`, action };
  return null;
}

export function assetAttention(a: AssetAttentionInput, act: { onLinkCi?: () => void } = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const gone = a.lifecycleStage === 'retired' || a.lifecycleStage === 'disposed';

  const warranty = coverageFlag('warranty', 'Warranty', a.warranty);
  if (warranty) items.push(warranty);
  const amc = coverageFlag('amc', 'AMC', a.amc, a.amcContract ? { label: 'Contract', to: `/contracts/${a.amcContract.id}` } : undefined);
  if (amc) items.push(amc);

  if (gone && a.statusKey === 'in_use') items.push({ key: 'lifecycle-status', tone: 'warn', text: `${titleCase(a.lifecycleStage)} but status is still In Use` });
  if (a.eol.status === 'expired' && a.lifecycleStage === 'deployed') items.push({ key: 'eol-deployed', tone: 'warn', text: `Past end of life (${fmtDate(a.eol.end)}) but still deployed` });
  if (!a.ci && !gone) items.push({ key: 'no-ci', tone: 'info', text: 'No linked configuration item', action: act.onLinkCi ? { label: 'Link CI', onClick: act.onLinkCi } : { label: 'CMDB', to: '/cmdb/cis' } });

  return items;
}

// ---------------------------------------------------------------- customer

/**
 * Flags for an account. `overview`, `sites` and `contacts` are the page's separate queries;
 * pass `undefined` while they load and the rules that need them stay silent.
 */
export function customerAttention(c: CustomerDetail, overview: CustomerOverview | undefined, sites: Site[] | undefined, contacts: Contact[] | undefined, opts: { live?: boolean } = {}): AttentionItem[] {
  const items: AttentionItem[] = [];

  if (overview) {
    // ticketsByPriority counts open tickets only (status category new/open/pending).
    const p1 = overview.ticketsByPriority.find((p) => p.level === 1);
    if (p1 && p1.count > 0) items.push({ key: 'p1', tone: 'bad', text: plural(p1.count, 'open P1 ticket'), action: { label: 'Tickets', to: `/tickets?customerId=${c.id}${p1.priorityId ? `&priorityId=${p1.priorityId}` : ''}` } });

    const live = overview.contracts.filter((k) => k.status === 'active' || k.status === 'expiring');
    for (const k of live.filter((k) => k.daysToExpiry < 0)) items.push({ key: `contract-overdue-${k.id}`, tone: 'bad', text: `${k.number} past its end date but still ${k.statusLabel.toLowerCase()}`, action: { label: 'Contract', to: `/contracts/${k.id}` } });
    const expiring = live.filter((k) => k.daysToExpiry >= 0 && k.daysToExpiry <= 60);
    if (expiring.length === 1) items.push({ key: 'contract-expiring', tone: 'warn', text: expiring[0]!.daysToExpiry === 0 ? `${expiring[0]!.number} expires today` : `${expiring[0]!.number} expires in ${expiring[0]!.daysToExpiry}d`, action: { label: 'Contracts', to: '?tab=contracts' } });
    else if (expiring.length > 1) items.push({ key: 'contract-expiring', tone: 'warn', text: `${expiring.length} contracts expire within 60 days`, action: { label: 'Contracts', to: '?tab=contracts' } });

    const hot = overview.entitlements.filter((e) => e.isActive && (e.utilization.exhausted || e.utilization.overThreshold));
    if (hot.length === 1) {
      const e = hot[0]!;
      items.push({ key: 'entitlements', tone: 'warn', text: e.utilization.exhausted ? `${e.name} exhausted` : `${e.name} at ${Math.round(e.utilization.pct)}%`, action: { label: 'Entitlements', to: `/contracts/${e.contractId}?tab=entitlements` } });
    } else if (hot.length > 1) {
      const exhausted = hot.filter((e) => e.utilization.exhausted).length;
      items.push({ key: 'entitlements', tone: 'warn', text: exhausted ? `${plural(exhausted, 'entitlement')} exhausted, ${hot.length - exhausted} near limit` : `${hot.length} entitlements near limit`, action: { label: 'Contracts', to: '?tab=contracts' } });
    }

    // The same 30 whole days the record's compliance helper counted: the door opens the tickets whose resolution clock breached in that window (resolved ones included).
    if (overview.sla30d.breached > 0) items.push({ key: 'sla-30d', tone: 'warn', text: `${plural(overview.sla30d.breached, 'SLA breach', 'SLA breaches')} in the last 30 days`, action: { label: 'Tickets', to: ticketListPath({ customerId: c.id, status: 'any', slaOutcome: 'breached', slaEndedFrom: overview.sla30d.period.from, slaEndedTo: overview.sla30d.period.to }) } });
  }

  // While the customer is still being set up the Setup strip owns these gaps (commit 7); the chips return once it is live.
  if (opts.live !== false) {
    if (sites && !sites.some((s) => s.isPrimary && s.isActive)) items.push({ key: 'no-primary-site', tone: 'info', text: 'No primary site', action: { label: 'Sites', to: '?tab=sites' } });
    if (contacts && !contacts.some((x) => x.isPrimary && x.isActive)) items.push({ key: 'no-primary-contact', tone: 'info', text: 'No primary contact', action: { label: 'Contacts', to: '?tab=contacts' } });
  }

  return items;
}

// ---------------------------------------------------------------- field visit

export interface VisitAttentionActions {
  /** Opens the schedule / re-assign dialog; omit when the viewer cannot schedule. */
  onAssign?: () => void;
  /** Opens the reschedule dialog; omit when the viewer cannot reschedule. */
  onReschedule?: () => void;
  /** Opens the acknowledgement dialog; omit when the viewer cannot record it. */
  onAcknowledge?: () => void;
}

/**
 * Flags for a field visit. The payload has no part status and no SLA on the linked ticket,
 * so "parts pending" and "linked ticket breached" are deliberately not derived here.
 */
export function visitAttention(v: VisitDetail, now: Clock, act: VisitAttentionActions = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const pending = v.status === 'requested' || v.status === 'scheduled';

  if (v.status === 'scheduled' && v.scheduledStart && at(v.scheduledStart) < ms(now)) items.push({ key: 'overdue', tone: 'bad', text: `Scheduled start passed ${ago(v.scheduledStart, now)}`, action: call('Reschedule', act.onReschedule) });
  if (!v.engineerId && pending) items.push({ key: 'no-engineer', tone: 'warn', text: 'No engineer assigned', action: call('Assign', act.onAssign) });
  if (v.status === 'in_progress' && v.actualStart && ms(now) - at(v.actualStart) > 8 * HOUR) items.push({ key: 'long-visit', tone: 'warn', text: `On site for ${fmtDuration(minutesSince(v.actualStart, now))}` });
  if (v.status === 'completed' && !v.customerAckAt) items.push({ key: 'no-ack', tone: 'info', text: 'Completed, awaiting customer acknowledgement', action: call('Record', act.onAcknowledge) });

  return items;
}

// ---------------------------------------------------------------- software licence

/** The slice of the licence detail payload the rules read (the page's `SoftwareLicenceDetail` satisfies it structurally). */
export interface LicenceAttentionInput {
  status: string;
  daysLeft: number | null;
  endDate: string | null;
  successor: { id: string; name: string } | null;
  compliance: { position: string; installed: number; entitled: number | null } | null;
}

export interface LicenceAttentionActions {
  /** Opens the renew dialog; omit when the viewer cannot renew or a successor exists. */
  onRenew?: () => void;
  /** Number of proof-of-purchase files; omit while loading. */
  attachments?: number | null;
  /** Link to the compliance list filtered to this customer and title. */
  complianceTo?: string;
}

/**
 * Flags for a licence: expired or ending within 30 days (unless a successor already continues it),
 * a title that is over-deployed or unlicensed, the renewal lineage, and a missing proof of purchase.
 */
export function licenceAttention(l: LicenceAttentionInput, now: Clock, act: LicenceAttentionActions = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const renew = call('Renew', act.onRenew);
  const days = l.daysLeft ?? (l.endDate ? Math.round((new Date(`${l.endDate}T00:00:00`).getTime() - ms(now)) / DAY) : null);

  if (l.successor) items.push({ key: 'renewed', tone: 'info', text: `Renewed as ${l.successor.name}`, action: { label: 'Open', to: `/assets/software/licences/${l.successor.id}` } });
  else if (l.status === 'expired' && days !== null) items.push({ key: 'expired', tone: 'bad', text: `Expired ${Math.abs(days)}d ago`, action: renew });
  else if ((l.status === 'expiring' || l.status === 'active') && days !== null && days <= 30) items.push({ key: 'expiring', tone: 'warn', text: days === 0 ? 'Ends today' : `Ends in ${days}d`, action: renew });

  const pos = l.compliance;
  if (pos && (pos.position === 'over_deployed' || pos.position === 'unlicensed')) {
    const text = pos.position === 'unlicensed' ? `Unlicensed: ${plural(pos.installed, 'installation')} and no licence in term` : `Over-deployed: ${pos.installed} installed against ${pos.entitled ?? 0} licensed`;
    items.push({ key: 'position', tone: 'bad', text, action: act.complianceTo ? { label: 'Compliance', to: act.complianceTo } : undefined });
  }
  if (act.attachments === 0) items.push({ key: 'no-proof', tone: 'info', text: 'No proof of purchase on file', action: { label: 'Documents', to: '?tab=documents' } });

  return items;
}

// ---------------------------------------------------------------- contract

export function contractAttention(c: ContractDetail, act: { onRenew?: () => void; onEdit?: () => void } = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const live = c.status === 'active' || c.status === 'expiring';
  const current = live || c.status === 'draft';
  const renew = call('Renew', act.onRenew);

  if (c.status === 'expired') items.push({ key: 'expired', tone: 'bad', text: `Expired ${Math.abs(c.daysToExpiry)}d ago`, action: renew });
  else if (live && c.daysToExpiry < 0) items.push({ key: 'expired', tone: 'bad', text: `Past end date (${fmtDate(c.endDate)}) but still ${c.status}`, action: renew });
  else if (live && (c.status === 'expiring' || c.daysToExpiry <= 60)) items.push({ key: 'expiring', tone: 'warn', text: c.daysToExpiry === 0 ? 'Expires today' : `Expires in ${c.daysToExpiry}d`, action: renew });

  // A contract policy is only missing when some covered service would fall back to the platform default.
  const covered = c.services.length > 0 && c.services.every((s) => !!s.effectiveSlaPolicyId);
  if (current && !c.slaPolicyId && !covered) items.push({ key: 'no-sla', tone: 'warn', text: 'No SLA policy (platform default applies)', action: call('Edit', act.onEdit) });
  if (current && c.services.length === 0) items.push({ key: 'no-services', tone: 'info', text: 'No covered services', action: { label: 'Services', to: '?tab=services' } });
  if (live && !c.documents.signedAgreement) items.push({ key: 'no-agreement', tone: 'warn', text: 'No signed agreement on file', action: { label: 'Documents', to: '?tab=documents' } });

  const exhausted = c.entitlements.filter((e) => e.isActive && e.utilization.exhausted);
  if (exhausted.length === 1) items.push({ key: 'exhausted', tone: 'warn', text: `${exhausted[0]!.name} exhausted`, action: { label: 'Entitlements', to: '?tab=entitlements' } });
  else if (exhausted.length > 1) items.push({ key: 'exhausted', tone: 'warn', text: `${exhausted.length} entitlements exhausted`, action: { label: 'Entitlements', to: '?tab=entitlements' } });

  return items;
}
