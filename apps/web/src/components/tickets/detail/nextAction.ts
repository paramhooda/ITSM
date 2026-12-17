import { formatTarget, DEFAULT_WORKING_DAY_MINUTES, transitionsFor, enforcementOf, stateMissing, changeApprovalAfterTheFact, CHANGE_APPROVAL_GATED_KEYS, type Enforcement, type EnforcementKey, type StatusCategory, type TicketStateView } from '@itsm/shared';
import { fmtDate, fmtDateTime, fmtDuration } from '@/lib/format';
import type { AttentionItem } from '@/components/record/RecordAttention';
import { ticketAttention, type Clock, type TicketAttentionActions } from '@/components/record/attention';
import type { LifecycleSettings } from '@/hooks/useLookups';
import type { Approval, OptionLabel, TicketDetail, TicketType, WaitingOn } from '../types';

/**
 * The "what next" model of the ticket record: one pure function over the detail payload, the viewer and the settings
 * the record already holds, returning the state banner (tone, headline, one primary, at most two secondaries, the chip
 * row, the blocker line) and the composer's default mode. Nothing here fetches, reads the clock or touches React, so
 * every row of the table in the plan is pinned by `nextAction.test.ts` with a fixed `now`.
 *
 * The rows, in the order they are tried: an ended ticket; a pending approval (the eligible approver decides, the desk
 * reminds or withdraws); a wait (by the party waited on); an active major incident (the banner is the command strip);
 * the change lifecycle (rejected, approved, scheduled, implementing, review); a new ticket (unassigned, someone
 * else's, mine); an open ticket (mine, someone else's). A viewer who lacks every permission a row names gets the
 * headline alone.
 */

export type BannerTone = 'bad' | 'warn' | 'info' | 'good' | 'neutral';

export type ActionKey =
  | 'assign-me'
  | 'assign'
  | 'reassign'
  | 'take-over'
  | 'start'
  | 'resolve'
  | 'hold'
  | 'request-approval'
  | 'reply'
  | 'nudge'
  | 'chase'
  | 'resume'
  | 'edit-wait'
  | 'approve'
  | 'reject'
  | 'remind'
  | 'withdraw'
  | 'schedule'
  | 'start-implementing'
  | 'implemented'
  | 'failed'
  | 'close'
  | 'reopen'
  | 'post-update'
  | 'confirm-close'
  | 'call-requester'
  | 'escalate'
  | 'scope'
  | 'declare-major'
  // The remedies of a blocked move (the links after the banner's reason line): open the Details group to classify, the Affected items group's pickers, a new CI, the Tasks group.
  | 'classify'
  | 'link-items'
  | 'create-ci'
  | 'open-tasks'
  // The change plan (plans, window, CAB, review) and the problem analysis (root cause, workaround, fix): the folded section that holds the fields.
  | 'open-plan'
  // Incident command (the major incident section): the remedy of the review-before-close rule, and the chip's Confirm on a commander in place by default.
  | 'open-major'
  | 'confirm-commander';

export interface Action {
  key: ActionKey;
  label: string;
  onClick?: () => void;
  /** A router link instead of a handler. */
  to?: string;
  /** An external link instead of a handler (`tel:` for the call). */
  href?: string;
  /** Blocked by a state requirement; `reason` is the tooltip and the line under the banner. */
  disabled?: boolean;
  reason?: string;
  variant?: 'primary' | 'outline' | 'ghost' | 'danger';
}

export type BannerState =
  | 'new-unassigned'
  | 'new-other'
  | 'new-mine'
  | 'open-mine'
  | 'open-other'
  | 'pending-customer'
  | 'pending-vendor'
  | 'pending-change'
  | 'pending-agreement'
  | 'pending-internal'
  | 'approval-decide'
  | 'approval-waiting'
  | 'change-draft'
  | 'change-rejected'
  | 'change-approved'
  | 'change-scheduled'
  | 'change-implementing'
  | 'change-review'
  | 'major'
  | 'resolved'
  | 'resolved-customer'
  | 'closed'
  | 'cancelled';

export type ComposerMode = 'note' | 'reply';

export interface NextAction {
  state: BannerState;
  tone: BannerTone;
  headline: string;
  primary: Action | null;
  secondary: Action[];
  /** The attention flags and the record's own chips (known error), worst first; triage proposals are rendered beside them by the banner. */
  chips: AttentionItem[];
  /** What the primary move still needs on the ticket itself ("Missing: …"): the blocking requirements' labels, in the rules' order. */
  blockers: string[];
  /** One link per blocking requirement that has a one-click remedy (Assign…, Classify…, Link asset…, Create CI…, Tasks, Request approval…, Change plan, Problem analysis), rendered after the reason line. */
  remedies: Action[];
  /** The composer opens on Work note unless the next action is a reply (Nudge, Reply, a low rating). */
  composer: ComposerMode;
}

export interface NextActionViewer {
  id: string;
  isCustomer: boolean;
}

/** The settings the banner reads, taken from `/config/lookups` through `nextActionSettingsOf`. */
export interface NextActionSettings {
  lifecycle: LifecycleSettings;
  /** The enforcement registry (`enforcementOf` over the lookups' settings): the per-state rules `stateRequirements` greys moves for. */
  enforcement: Enforcement;
  /** `tickets.auto_close_days`: days after resolution before the job closes the ticket (0 = never). */
  autoCloseDays: number;
  /** `approvals.rejection_note_required`: who must give a note when rejecting (`all`, the shipped default: staff too). */
  rejectionNoteRequired: 'none' | 'portal' | 'all';
  /** `approvals.default_due_days`: the due date the request dialog proposes. */
  defaultDueDays: number;
}

/** Every button the banner may show, keyed, so the page wires each once and the table decides which appear. */
export type NextActionHandlers = Partial<Record<ActionKey, () => void>>;

const num = (v: unknown, fallback: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** The banner's settings from the public settings map and the lifecycle settings the page already reads. */
export function nextActionSettingsOf(settings: Record<string, unknown> | undefined, lifecycle: LifecycleSettings): NextActionSettings {
  const note = settings?.['approvals.rejection_note_required'];
  return {
    lifecycle,
    enforcement: enforcementOf(settings),
    autoCloseDays: num(settings?.['tickets.auto_close_days'], 5),
    rejectionNoteRequired: note === 'none' || note === 'portal' ? note : 'all',
    defaultDueDays: num(settings?.['approvals.default_due_days'], 3),
  };
}

/** When the auto-close job will close a resolved ticket (`tickets.auto_close_days` after `resolvedAt`); null when it never will. */
export function autoCloseAt(resolvedAt: string | null | undefined, settings: Pick<NextActionSettings, 'autoCloseDays'>): string | null {
  if (!resolvedAt || settings.autoCloseDays <= 0) return null;
  const t = new Date(resolvedAt).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + settings.autoCloseDays * 86_400_000).toISOString();
}

// ---------------------------------------------------------------- state requirements (the blocker slot)

/**
 * What a move needs: `blocking` means the ticket itself must carry it first (a greyed item in the status menu, a disabled
 * primary on the banner, the reason printed under both); otherwise the dialog asks for it with the move (a code, the notes,
 * a reason) and marks the field required.
 */
export interface StateRequirement {
  /** The `enforcement.*` key of the rule, or the lifecycle setting's own key (`pending-reason`, `cancel-comment`, `reopen-comment`, `approval-purpose`). */
  key: string;
  label: string;
  blocking: boolean;
  /** The rule behind the requirement; absent for the lifecycle settings' own rows. */
  rule?: EnforcementKey;
  /** The figure a counted rule prints (the open tasks). */
  count?: number;
  /** The engineer rule met by the dialog itself: the viewer may assign, so the resolve dialog offers *Assign to me and resolve* instead of the menu greying the move. */
  selfAssign?: boolean;
}

/**
 * The per-state rules the web greys a move for, in the shared table's order (`STATE_RULES` in `@itsm/shared`; `nextAction.test.ts`
 * pins the two lists equal): the lifecycle rows of commit 4 and the change and problem rows of commit 5 (plans, a window and
 * approval before Scheduled and Implementing, the CAB before Implementing, the implementation record to mark implemented, the
 * review before Closed, the root cause before Root Cause Identified and Known Error, the workaround before Known Error, the
 * fix before a problem is resolved) and the major-incident row of commit 6 (the post-incident review before Closed). Written as string literals so `enforcement-marks.test.ts` finds each shipped key's mark here.
 */
export const STATE_RULES: readonly EnforcementKey[] = [
  'enforcement.team_before_work',
  'enforcement.resolution_code_required',
  'enforcement.resolution_notes_required',
  'enforcement.change_implementation_notes_required',
  'enforcement.close_code_required',
  'enforcement.classification_before_resolve',
  'enforcement.ci_before_resolve',
  'enforcement.assignee_before_resolve',
  'enforcement.problem_fix_before_resolve',
  'enforcement.open_tasks_block_resolve',
  'enforcement.change_pir_required',
  'enforcement.change_plans_required',
  'enforcement.change_window_before_scheduled',
  'enforcement.change_approval_before_scheduled',
  'enforcement.change_cab_before_implementing',
  'enforcement.problem_root_cause_required',
  'enforcement.problem_workaround_required',
  'enforcement.major_review_before_close',
];

/** The rules met on the change record itself (the plan section): the remedy opens it. */
const CHANGE_RECORD_RULES: readonly (EnforcementKey | undefined)[] = ['enforcement.change_plans_required', 'enforcement.change_window_before_scheduled', 'enforcement.change_cab_before_implementing', 'enforcement.change_pir_required'];
/** The rules met on the problem record (the analysis section): the remedy opens it. */
const PROBLEM_RECORD_RULES: readonly (EnforcementKey | undefined)[] = ['enforcement.problem_root_cause_required', 'enforcement.problem_workaround_required', 'enforcement.problem_fix_before_resolve'];

/** The working status key per type (the API's `REOPEN_KEY`): where Start work, Resume and Reply-and-resume go. */
export const WORKING_KEY: Record<TicketType, string> = { incident: 'in_progress', request: 'in_fulfilment', problem: 'under_investigation', change: 'implementing' };
/** The resolved status key per type (the API's `RESOLVE_KEY`): where Resolve, Fulfil and Implemented go. */
export const RESOLVE_KEY: Record<TicketType, string> = { incident: 'resolved', request: 'fulfilled', problem: 'resolved', change: 'implemented' };
/** The customer wait every type shares. */
export const CUSTOMER_WAIT_KEY = 'pending_customer';
const APPROVAL_KEY = 'awaiting_approval';
const WAIT_BY_KEY: Record<string, WaitingOn> = { pending_customer: 'customer', pending_vendor: 'vendor', pending_change: 'change' };

const reasonRequired = (s: LifecycleSettings, waitingOn: WaitingOn | null) => s.pendingReasonRequired === 'always' || (s.pendingReasonRequired === 'customer' && waitingOn === 'customer');

/** The slice of the detail payload the per-state rules read. */
export type StateTicket = Pick<TicketDetail, 'type' | 'status' | 'pending' | 'assignedTeamId' | 'assigneeId' | 'categoryId' | 'categoryIsArea' | 'subcategoryId' | 'priority' | 'primaryCiId' | 'primaryAssetId' | 'cis' | 'assets' | 'customerHasRegister' | 'tasks' | 'approvalStatus' | 'change' | 'problem' | 'resolutionNotes' | 'resolutionCode' | 'closureCode' | 'permissions' | 'isMajor' | 'major'>;

/**
 * The ticket as the shared per-state rules read it, from the detail payload (the API builds the same view from the row and
 * its children in `loadTicketStateView`). The classification counts as an area alone when the API says the category is a
 * service area (`categoryIsArea`, the portal's "Not sure"; a parentless category is classified); a payload that does not say whether the customer keeps a register reads as if it did, so the
 * move is greyed rather than refused.
 */
export function stateViewOf(t: StateTicket): TicketStateView {
  return {
    type: t.type,
    assignedTeamId: t.assignedTeamId,
    assigneeId: t.assigneeId,
    categoryId: t.categoryId,
    categoryIsRoot: !!t.categoryId && t.categoryIsArea,
    subcategoryId: t.subcategoryId,
    priorityLevel: t.priority?.level ?? null,
    primaryCiId: t.primaryCiId,
    primaryAssetId: t.primaryAssetId,
    ciCount: t.cis.length,
    assetCount: t.assets.length,
    customerHasRegister: t.customerHasRegister ?? true,
    openTaskCount: t.tasks.filter((k) => k.status === 'open' || k.status === 'in_progress').length,
    approvalStatus: t.approvalStatus,
    changeType: t.change?.changeType ?? null,
    resolutionCodeId: t.resolutionCode?.id ?? null,
    resolutionNotes: t.resolutionNotes,
    implementationNotes: t.change?.implementationNotes ?? null,
    closureCodeId: t.closureCode?.id ?? null,
    // The change record (the CAB's decision is the current meeting's item, which the detail embeds) and the problem record, for the rows of commit 5.
    changeTemplateId: t.change?.templateId ?? null,
    riskLevel: t.change?.riskLevel ?? null,
    implementationPlan: t.change?.implementationPlan ?? null,
    testPlan: t.change?.testPlan ?? null,
    backoutPlan: t.change?.backoutPlan ?? null,
    communicationPlan: t.change?.communicationPlan ?? null,
    scheduledStart: t.change?.scheduledStart ?? null,
    scheduledEnd: t.change?.scheduledEnd ?? null,
    cabMeetingId: t.change?.cabMeetingId ?? t.change?.cabMeeting?.id ?? null,
    cabDecision: t.change?.cabMeeting?.decision ?? null,
    actualStart: t.change?.actualStart ?? null,
    actualEnd: t.change?.actualEnd ?? null,
    pirOutcome: t.change?.pirOutcome ?? null,
    pirNotes: t.change?.pirNotes ?? null,
    rootCause: t.problem?.rootCause ?? null,
    workaround: t.problem?.workaround ?? null,
    permanentFix: t.problem?.permanentFix ?? null,
    fixChangeId: t.problem?.fixChangeId ?? null,
    // The major incident record, for the row of commit 6 (the review before closing).
    isMajor: t.isMajor,
    majorReviewDone: t.major?.status === 'review_done',
  };
}

/** "2 open tasks" for the counted rule, the field's own words otherwise. */
const requirementLabel = (labels: string[], count: number | undefined) => (count !== undefined ? `${count} open task${count === 1 ? '' : 's'}` : labels.join(', '));

/**
 * What moving `ticket` to `target` needs, in the order the API refuses it: the per-state rules of the Enforcement group
 * (`stateMissing`, the same function `assertStateRequirements` runs, so the greyed item and the refusal agree word for word),
 * then the lifecycle settings' own rules (a reason on a wait, what needs approving, a comment on cancel and reopen). A rule
 * the dialog collects with the move (a code, the notes) is not blocking: the dialog marks the field. The engineer rule is
 * not blocking either when the viewer may assign: the resolve dialog offers *Assign to me and resolve*. A customer user is
 * exempt from every per-state rule (the portal keeps its own).
 */
export function stateRequirements(ticket: StateTicket, target: Pick<OptionLabel, 'key' | 'category' | 'wait'>, settings: NextActionSettings, viewer: { isCustomer: boolean } = { isCustomer: false }): StateRequirement[] {
  const out: StateRequirement[] = [];
  const from = ticket.status?.category ?? 'open';
  const ended = from === 'resolved' || from === 'closed' || from === 'cancelled';
  const canAssign = !viewer.isCustomer && ticket.permissions.assign;
  const missing = stateMissing(settings.enforcement, stateViewOf(ticket), { fromCategory: from as StatusCategory, toCategory: (target.category ?? null) as StatusCategory | null, toKey: target.key }, {}, { isCustomer: viewer.isCustomer });
  for (const m of missing) {
    // On a change the implementation notes are the resolution notes (the registry's own words): when rule 21 already asks for them, rule 3 would ask for the same text twice.
    if (m.rule === 'enforcement.resolution_notes_required' && ticket.type === 'change' && missing.some((x) => x.rule === 'enforcement.change_implementation_notes_required' && x.fields.includes('implementationNotes'))) continue;
    const selfAssign = m.rule === 'enforcement.assignee_before_resolve' && canAssign;
    out.push({ key: m.rule, rule: m.rule, label: requirementLabel(m.labels, m.count), blocking: !m.dialog && !selfAssign, ...(m.count !== undefined ? { count: m.count } : {}), ...(selfAssign ? { selfAssign: true } : {}) });
  }
  if (target.category === 'pending' && target.wait !== false) {
    const party: WaitingOn | null = WAIT_BY_KEY[target.key] ?? (target.key === 'on_hold' ? null : target.key === APPROVAL_KEY ? null : 'internal');
    if (target.key === APPROVAL_KEY) out.push({ key: 'approval-purpose', label: 'what needs approving', blocking: false });
    else if (party === null ? settings.lifecycle.pendingReasonRequired !== 'never' : reasonRequired(settings.lifecycle, party)) out.push({ key: 'pending-reason', label: 'a reason for the wait', blocking: false });
  }
  if (target.category === 'cancelled' && settings.lifecycle.cancelCommentRequired) out.push({ key: 'cancel-comment', label: 'a reason', blocking: false });
  if (ended && (target.category === 'open' || target.category === 'new') && settings.lifecycle.reopenCommentRequired) out.push({ key: 'reopen-comment', label: 'a reason', blocking: false });
  return out;
}

/** The blocking requirements of a move as one line: "Missing: a team, a resolution code". */
export const blockerLine = (reqs: StateRequirement[]) => {
  const b = reqs.filter((r) => r.blocking).map((r) => r.label);
  return b.length ? `Missing: ${b.join(', ')}` : null;
};

/** The move's status row by key, or by category when the type's key is not among the statuses. */
export const statusFor = (statuses: OptionLabel[], key: string, category?: StatusCategory): OptionLabel | null => statuses.find((s) => s.key === key) ?? (category ? statuses.find((s) => s.category === category) : undefined) ?? null;

// ---------------------------------------------------------------- reply-and-wait vocabulary

export interface WaitChoice {
  key: 'reply' | 'wait' | 'resume';
  label: string;
  /** The status the reply moves the ticket to (absent on a plain reply, which sends no `then`). */
  statusId?: string;
  /** The status is the working one: the API's `then` only enters a wait, so the page posts the reply and then the move. */
  resume?: boolean;
}

/**
 * The Reply split's choices, keyed to the ticket's state: on a working ticket *Reply* and *Reply and wait for the
 * customer*; on a ticket already waiting *Reply (keep waiting)* (no `then`: a `then` to the current wait would be a
 * rewrite that replaces the recorded reason with the reply) and *Reply and resume*; on an ended ticket *Reply* alone.
 */
export function waitChoicesFor(ticket: Pick<TicketDetail, 'type' | 'status' | 'statuses' | 'pending'>): WaitChoice[] {
  const cat = ticket.status?.category ?? 'open';
  const byKey = (key: string) => ticket.statuses.find((s) => s.key === key);
  if (cat === 'new' || cat === 'open') {
    const wait = byKey(CUSTOMER_WAIT_KEY);
    return [{ key: 'reply', label: 'Reply' }, ...(wait ? [{ key: 'wait' as const, label: 'Reply and wait for the customer', statusId: wait.id }] : [])];
  }
  if (cat === 'pending' && ticket.status?.wait !== false) {
    const working = byKey(WORKING_KEY[ticket.type]);
    return [{ key: 'reply', label: 'Reply (keep waiting)' }, ...(working ? [{ key: 'resume' as const, label: 'Reply and resume', statusId: working.id, resume: true }] : [])];
  }
  return [{ key: 'reply', label: 'Reply' }];
}

// ---------------------------------------------------------------- the table

const MINUTE = 60_000;
const ms = (now: Clock) => (typeof now === 'number' ? now : now.getTime());
const at = (iso: string) => new Date(iso).getTime();
const minutesSince = (iso: string, now: Clock) => Math.max(0, Math.round((ms(now) - at(iso)) / MINUTE));
/** "3h ago", "2d 4h ago". */
const ago = (iso: string, now: Clock) => `${fmtDuration(minutesSince(iso, now))} ago`;
const join = (parts: (string | null | undefined | false)[]) => parts.filter((p): p is string => !!p).join(' · ');
/** The words of a clock's figure in its own units ("2 bd", "9h 43m"). */
const clockWords = (minutes: number, s: { dayMinutes?: number; calendarTime?: boolean }) => formatTarget(minutes, s.dayMinutes ?? DEFAULT_WORKING_DAY_MINUTES, !!s.calendarTime);

/** The type's verb on the primary button, and the same verb inside a sentence. */
export const RESOLVE_VERB: Record<TicketType, string> = { incident: 'Resolve', request: 'Fulfil', problem: 'Resolve', change: 'Implemented' };
const RESOLVE_WORD: Record<TicketType, string> = { incident: 'resolve', request: 'fulfil', problem: 'resolve', change: 'implement' };

/** Who an approval step is addressed to, in words; the organisation's step names the customer when the name is known. */
export function approverLabel(a: Approval, customerName?: string | null): string {
  if (a.approverUser) return a.approverUser.name;
  if (a.approverTeam) return `Team ${a.approverTeam.name}`;
  const roleKey = a.approverRole?.key ?? a.approverRoleKey;
  if (roleKey === 'customer_admin' || roleKey === 'customer') return customerName ? `${customerName}'s approver` : "the customer's approver";
  if (a.approverRole) return a.approverRole.name;
  if (a.approverRoleKey) return a.approverRoleKey.replace(/_/g, ' ');
  return 'the approver';
}

/** The steps of the latest request (older batches are superseded) and the one waiting for a decision. */
export function currentApproval(approvals: Approval[]): { batch: Approval[]; pending: Approval | null } {
  const batch = approvals.filter((a) => a.status !== 'superseded');
  const pending = batch.find((a) => a.status === 'pending') ?? null;
  return { batch, pending };
}

const END_CATEGORIES = ['resolved', 'closed', 'cancelled'];

/**
 * The moves the lifecycle allows from the ticket's current status, for the viewer (the status menu's list): filtered
 * by the transition profile (`transitionsFor(tickets.transition_rules)` from the current category, the rule the API
 * applies on every path) and by the permissions (`update` for any move, `resolve` alone for the end states, a
 * customer's `reopen` on an ended ticket). Awaiting Approval is never listed: Request approval is the one door to it.
 * While an approval is pending the menu offers End only (ending the ticket withdraws the request through the API);
 * the banner's Remind / Withdraw… and the approver's Approve / Reject are the other ways out of the wait, so the
 * desk cannot take the ticket back to work from the menu and leave the steps pending.
 */
export function statusChoicesFor(ticket: Pick<TicketDetail, 'status' | 'statusId' | 'statuses' | 'permissions' | 'approvalStatus'>, lifecycle: Pick<LifecycleSettings, 'transitionRules'>, viewer: { isCustomer: boolean }): OptionLabel[] {
  const cat = (ticket.status?.category ?? 'open') as StatusCategory;
  const ended = END_CATEGORIES.includes(cat);
  const approvalPending = ticket.approvalStatus === 'pending' || ticket.status?.key === APPROVAL_KEY;
  const allowed = (transitionsFor(lifecycle.transitionRules)[cat] ?? []) as string[];
  const p = ticket.permissions;
  return ticket.statuses.filter(
    (s) =>
      s.id !== ticket.statusId &&
      s.key !== APPROVAL_KEY &&
      (!s.category || allowed.includes(s.category)) &&
      (!approvalPending || END_CATEGORIES.includes(s.category ?? '')) &&
      (p.update || (p.resolve && END_CATEGORIES.includes(s.category ?? '')) || (viewer.isCustomer && p.reopen && ended && ['open', 'new'].includes(s.category ?? ''))),
  );
}

/**
 * Triage still to do: the ticket is new, unclassified, or classified to an area only (the portal's "Not sure" stores
 * the area id in `categoryId`, so the API's `root` is then the category itself). The Details group opens on it so a
 * dispatcher sees the fields.
 */
export function needsTriage(ticket: Pick<TicketDetail, 'status' | 'categoryId' | 'root'>): boolean {
  if ((ticket.status?.category ?? 'open') === 'new') return true;
  return !ticket.categoryId || !ticket.root || ticket.root.id === ticket.categoryId;
}

export function nextAction(ticket: TicketDetail, viewer: NextActionViewer, settings: NextActionSettings, now: Clock, on: NextActionHandlers = {}): NextAction {
  const p = ticket.permissions;
  const cat = ticket.status?.category ?? 'open';
  const key = ticket.status?.key ?? '';
  const mine = !!ticket.assigneeId && ticket.assigneeId === viewer.id;
  const owner = ticket.assignee?.name ?? null;
  const canAskApproval = !viewer.isCustomer && (p.update || p.change);
  const act = (key: ActionKey, label: string, allowed: boolean, extra: Partial<Action> = {}): Action | null => (allowed ? { key, label, onClick: on[key], ...extra } : null);
  const list = (...actions: (Action | null)[]) => actions.filter((a): a is Action => !!a).slice(0, 2);
  const hold = () => act('hold', 'Put on hold…', !viewer.isCustomer && p.update, { variant: 'outline' });
  const askApproval = () => act('request-approval', 'Request approval…', canAskApproval, { variant: 'outline' });
  // The per-state rules of a move the banner offers: the blocking ones disable the button with the reason (the menu greys the same item with the same words).
  const reqsTo = (statusKey: string, category?: StatusCategory): StateRequirement[] => {
    const target = statusFor(ticket.statuses, statusKey, category);
    return target ? stateRequirements(ticket, target, settings, viewer) : [];
  };
  const blocking = (reqs: StateRequirement[]) => reqs.filter((r) => r.blocking);
  /** A secondary held back by a blocking requirement: still shown, disabled, with the reason as its tooltip. */
  const gate = (action: Action | null, reqs: StateRequirement[]): Action | null => {
    const line = blockerLine(reqs);
    return action && line ? { ...action, disabled: true, reason: line } : action;
  };
  /** The one-click remedies of the blocking requirements, in their order; a rule the viewer cannot act on offers none. */
  const remediesOf = (reqs: StateRequirement[]): Action[] => {
    const out: Action[] = [];
    for (const r of blocking(reqs)) {
      if (r.rule === 'enforcement.team_before_work') out.push(...list(act('assign', 'Assign…', !viewer.isCustomer && p.assign)));
      else if (r.rule === 'enforcement.classification_before_resolve') out.push(...list(act('classify', 'Classify…', !viewer.isCustomer && p.update)));
      else if (r.rule === 'enforcement.ci_before_resolve') out.push(...list(act('link-items', 'Link asset…', !viewer.isCustomer && p.update), act('create-ci', 'Create CI…', !viewer.isCustomer && !!on['create-ci'])));
      else if (r.rule === 'enforcement.assignee_before_resolve') out.push(...list(act('assign-me', 'Assign to me', !viewer.isCustomer && p.assign)));
      else if (r.rule === 'enforcement.open_tasks_block_resolve') out.push(...list(act('open-tasks', 'Tasks', !viewer.isCustomer)));
      else if (r.rule === 'enforcement.change_approval_before_scheduled') out.push(...list(act('request-approval', 'Request approval…', canAskApproval)));
      // The change record holds the plans, the window, the CAB row and the review; the problem record the root cause, the workaround and the fix: one link to the folded section, once.
      else if (CHANGE_RECORD_RULES.includes(r.rule) && !out.some((a) => a.key === 'open-plan')) out.push(...list(act('open-plan', 'Change plan', !viewer.isCustomer && !!on['open-plan'])));
      else if (PROBLEM_RECORD_RULES.includes(r.rule) && !out.some((a) => a.key === 'open-plan')) out.push(...list(act('open-plan', 'Problem analysis', !viewer.isCustomer && !!on['open-plan'])));
      // The post-incident review lives on the Incident command section: one link to it.
      else if (r.rule === 'enforcement.major_review_before_close') out.push(...list(act('open-major', 'Incident command', !viewer.isCustomer && !!on['open-major'])));
    }
    return out;
  };
  const chips = viewer.isCustomer
    ? []
    : ticketAttention(ticket, now, { onAssignMe: on['assign-me'], onEscalate: on.escalate, onNudge: on.nudge ?? on.reply, onScope: on.scope, onDeclareMajor: on['declare-major'], onPostUpdate: on['post-update'], onConfirmCommander: on['confirm-commander'] } satisfies TicketAttentionActions, { inBanner: true });
  // A known error with a workaround: the match arrives with the payload and reads as one chip (the Knowledge group has the detail).
  const ke = ticket.knownError;
  if (ke?.linked) {
    // The linked problem is the known error: one chip, not two.
    const dup = chips.findIndex((c) => c.key === 'problem' && c.action?.to === `/tickets/${ke.linked!.id}`);
    if (dup >= 0) chips.splice(dup, 1);
  }
  if (ke?.linked) chips.push({ key: 'known-error', tone: 'info', text: `Known error ${ke.linked.number}${ke.linked.workaround ? ' · workaround' : ''}`, action: { label: 'Open', to: `/knowledge/known-errors/${ke.linked.id}` } });
  else if (ke?.suggestions?.[0]) chips.push({ key: 'known-error', tone: 'info', text: `Known error ${ke.suggestions[0].number} may apply${ke.suggestions[0].workaround ? ' · workaround' : ''}`, action: { label: 'Open', to: `/knowledge/known-errors/${ke.suggestions[0].id}` } });
  // An emergency change that reached Scheduled or Implementing on the emergency pass of enforcement.change_approval_before_scheduled = normal: the ECAB confirms afterwards, and the record says so until it does.
  if (!viewer.isCustomer && ticket.type === 'change' && changeApprovalAfterTheFact(settings.enforcement, stateViewOf(ticket)) && (CHANGE_APPROVAL_GATED_KEYS.includes(key) || key === 'review' || cat === 'resolved' || cat === 'closed')) {
    chips.push({ key: 'approval-after-the-fact', tone: 'warn', text: 'Approval after the fact', action: canAskApproval && !END_CATEGORIES.includes(cat) && on['request-approval'] ? { label: 'Request approval…', onClick: on['request-approval'] } : undefined });
  }

  // The blocker slot: a primary whose move the per-state rules block stays visible, disabled, with the "Missing: …" line as its reason and the remedies as links after it.
  const done = (state: BannerState, tone: BannerTone, headline: string, primary: Action | null, secondary: (Action | null)[], composer: ComposerMode = 'note', reqs: StateRequirement[] = []): NextAction => {
    const blockers = blocking(reqs).map((r) => r.label);
    const blocked = blockerLine(reqs);
    return { state, tone, headline, primary: primary && blocked ? { ...primary, disabled: true, reason: blocked } : primary, secondary: list(...secondary), chips, blockers, remedies: primary && blocked ? remediesOf(reqs) : [], composer };
  };

  // ---- ended
  if (cat === 'closed' || cat === 'cancelled') {
    const when = ticket.closedAt ? fmtDate(ticket.closedAt) : null;
    const headline = cat === 'cancelled' ? join([`Cancelled${when ? ` on ${when}` : ''}`, ticket.closureCode?.label]) : join([`Closed${when ? ` on ${when}` : ''}`, ticket.closureCode?.label]);
    return done(cat, 'neutral', `${headline}.`, act('reopen', 'Reopen…', p.reopen, { variant: 'outline' }), []);
  }
  if (cat === 'resolved') {
    if (viewer.isCustomer) return done('resolved-customer', 'good', 'Resolved. Is it fixed?', act('confirm-close', 'Confirm and close', p.close), [act('reopen', 'Reopen…', p.reopen, { variant: 'outline' })]);
    const survey = ticket.survey && ticket.survey.status === 'answered' ? ticket.survey : null;
    const low = !!survey && survey.rating != null && survey.rating <= 2;
    const closes = autoCloseAt(ticket.resolvedAt, settings);
    const headline = join([`Resolved${ticket.resolvedAt ? ` ${ago(ticket.resolvedAt, now)}` : ''}`, closes ? `closes automatically on ${fmtDate(closes)}` : null, survey && survey.rating != null ? `rated ${survey.rating}/5${survey.answeredBy ? ` by ${survey.answeredBy.name}` : ''}` : null]);
    const phone = ticket.requesterContact?.phone ?? null;
    return done('resolved', low ? 'bad' : 'good', `${headline}.`, act('close', 'Close', p.close), [act('reopen', 'Reopen…', p.reopen, { variant: 'outline' }), low && phone ? { key: 'call-requester', label: 'Call the requester', href: `tel:${phone}`, variant: 'outline' } : null], low ? 'reply' : 'note', reqsTo('closed', 'closed'));
  }

  // ---- a pending approval
  if (ticket.approvalStatus === 'pending' && (key === APPROVAL_KEY || ticket.pending?.waitingOnLabel?.toLowerCase().includes('approval'))) {
    const { pending } = currentApproval(ticket.approvals);
    if (pending?.canDecide) {
      const headline = join([`Your approval is needed: ${pending.purpose ?? ticket.title}`, pending.requestedByUser ? `requested by ${pending.requestedByUser.name} ${ago(pending.createdAt, now)}` : `requested ${ago(pending.createdAt, now)}`, pending.dueAt ? `due ${fmtDate(pending.dueAt)}` : null]);
      const noteRequired = settings.rejectionNoteRequired === 'all' || (settings.rejectionNoteRequired === 'portal' && viewer.isCustomer);
      return done('approval-decide', 'info', `${headline}.`, act('approve', 'Approve', true), [act('reject', 'Reject…', true, { variant: 'outline', reason: noteRequired ? 'A note is required' : undefined })]);
    }
    const who = pending ? approverLabel(pending, ticket.customer?.name) : ticket.pending?.waitingOnLabel ?? 'the approver';
    const headline = join([`Waiting for ${who}`, pending ? `requested ${ago(pending.createdAt, now)}` : null, pending?.dueAt ? `due ${fmtDate(pending.dueAt)}` : null, pending?.remindedAt ? `reminded ${ago(pending.remindedAt, now)}` : null]);
    return done('approval-waiting', 'warn', `${headline}.`, act('remind', 'Remind', canAskApproval), [act('withdraw', 'Withdraw…', canAskApproval, { variant: 'outline' })]);
  }

  // ---- a wait
  if (cat === 'pending' && ticket.pending && ticket.status?.wait !== false) {
    const w = ticket.pending;
    const since = w.setAt ? `for ${fmtDuration(minutesSince(w.setAt, now))}` : null;
    const said = w.reason ? w.reason.trim().replace(/[.\s]+$/, '') : null;
    const reason = said ? (w.reasonVisible ? said : `${said} (internal)`) : null;
    const expected = w.expectedAt ? `expected ${fmtDate(w.expectedAt)}` : null;
    const pausedClocks = ticket.slas.filter((s) => s.state === 'paused').map((s) => s.label.toLowerCase());
    const pausedLine = w.slaPausedSince ? `${pausedClocks.length ? pausedClocks.map((l) => `${l[0]!.toUpperCase()}${l.slice(1)}`).join(' and ') : 'Resolution'} ${pausedClocks.length > 1 ? 'clocks' : 'clock'} paused since ${fmtDateTime(w.slaPausedSince)}.` : null;
    const working = reqsTo(WORKING_KEY[ticket.type]);
    const resume = gate(act('resume', 'Resume', p.update, { variant: 'outline' }), working);
    const edit = act('edit-wait', 'Edit wait…', p.update, { variant: 'outline' });
    if (w.waitingOn === 'customer') {
      const headline = `${join([`Waiting on the customer${since ? ` ${since}` : ''}`, reason, expected])}.${pausedLine ? ` ${pausedLine}` : ''}`;
      return done('pending-customer', 'warn', headline, act('nudge', 'Nudge', p.comment), [resume, edit], 'reply');
    }
    if (w.waitingOn === 'vendor' || w.waitingOn === 'change') {
      const ref = w.reference ? `ref ${w.reference}` : null;
      const headline = `${join([w.waitingOn === 'vendor' ? 'Waiting on a supplier or third party' : 'Waiting for a scheduled change', ref, reason, expected])}.${pausedLine ? ` ${pausedLine}` : ''}`;
      return done(w.waitingOn === 'vendor' ? 'pending-vendor' : 'pending-change', 'warn', headline, act('chase', 'Chase', p.workNote), [resume, edit]);
    }
    if (w.waitingOn === 'agreement') {
      const headline = `${join([`On hold as agreed with the customer${since ? ` ${since}` : ''}`, reason, expected])}.${pausedLine ? ` ${pausedLine}` : ''}`;
      return done('pending-agreement', 'info', headline, act('resume', 'Resume', p.update), [edit], 'note', working);
    }
    return done('pending-internal', 'info', `${join([`On hold (internal)${since ? ` ${since}` : ''}`, reason, expected])}. Clocks keep running.`, act('resume', 'Resume', p.update), [edit], 'note', working);
  }

  // ---- a major incident in flight: the banner is the command strip
  if (ticket.isMajor && ticket.major?.status === 'active' && (cat === 'new' || cat === 'open' || cat === 'pending')) {
    const due = ticket.major.nextUpdateDueAt;
    const overdueBy = due ? Math.round((ms(now) - at(due)) / MINUTE) : 0;
    const headline = due ? (overdueBy > 0 ? `Major incident · stakeholder update overdue by ${fmtDuration(overdueBy)}.` : `Major incident · next update due in ${fmtDuration(-overdueBy)}.`) : 'Major incident.';
    return done('major', 'bad', headline, act('post-update', 'Post update', p.major), [gate(act('resolve', RESOLVE_VERB[ticket.type], p.resolve, { variant: 'outline' }), reqsTo(RESOLVE_KEY[ticket.type], 'resolved'))]);
  }

  // ---- the change lifecycle
  if (ticket.type === 'change' && (cat === 'new' || cat === 'open' || (cat === 'pending' && ticket.status?.wait === false))) {
    if (ticket.approvalStatus === 'rejected' && (cat === 'new' || key === 'draft')) {
      const decided = currentApproval(ticket.approvals).batch.find((a) => a.status === 'rejected');
      const headline = decided ? `Rejected by ${decided.decidedByUser?.name ?? 'the approver'}${decided.comment ? `: ${decided.comment}` : ''}. Revise the plans and ask again.` : 'Rejected. Revise the plans and ask again.';
      return done('change-rejected', 'warn', headline, act('request-approval', 'Request approval…', p.change), [hold()]);
    }
    if (key === 'draft') {
      const unassigned = !ticket.assigneeId;
      return done('change-draft', 'info', 'Draft. Ask for approval when the plans are ready.', act('request-approval', 'Request approval…', p.change), [unassigned ? act('assign-me', 'Assign to me', p.assign, { variant: 'outline' }) : null, hold()]);
    }
    if (key === 'approved') return done('change-approved', 'good', 'Approved. Schedule the window.', act('schedule', 'Schedule…', p.change), []);
    if (key === 'scheduled') {
      const c = ticket.change;
      const window = c?.scheduledStart ? `${fmtDateTime(c.scheduledStart)}${c.scheduledEnd ? ` – ${fmtDateTime(c.scheduledEnd)}` : ''}` : 'no window set';
      return done('change-scheduled', 'neutral', `Scheduled for ${window}.`, act('start-implementing', 'Start implementing', p.update || p.change), [hold()], 'note', reqsTo('implementing'));
    }
    if (key === 'implementing') {
      const started = ticket.change?.actualStart;
      return done('change-implementing', 'neutral', started ? `Implementing since ${fmtDateTime(started)}.` : 'Implementing.', act('implemented', 'Implemented', p.resolve), [gate(act('failed', 'Failed…', p.resolve, { variant: 'outline' }), reqsTo('failed', 'resolved'))], 'note', reqsTo('implemented', 'resolved'));
    }
    if (key === 'review') return done('change-review', 'info', 'Record the post-implementation review.', act('close', 'Close', p.close), [act('reopen', 'Reopen…', p.reopen, { variant: 'outline' })], 'note', reqsTo('closed', 'closed'));
  }

  // ---- new, or open without an owner: somebody has to take it
  if (!ticket.assigneeId && (cat === 'new' || cat === 'open')) {
    return done('new-unassigned', 'warn', 'Nobody owns this yet.', act('assign-me', 'Assign to me', !viewer.isCustomer && p.assign), [act('assign', 'Assign…', !viewer.isCustomer && p.assign, { variant: 'outline' }), hold()]);
  }
  if (cat === 'new') {
    if (mine) return done('new-mine', 'info', 'Yours to start.', act('start', 'Start work', p.update), [hold()], 'note', reqsTo(WORKING_KEY[ticket.type]));
    return done('new-other', 'info', `Waiting for ${owner ?? 'the owner'} to start.`, act('reassign', 'Reassign…', !viewer.isCustomer && p.assign), [act('reply', 'Reply', p.comment, { variant: 'outline' })]);
  }

  // ---- open
  if (mine) {
    const breached = ticket.slas.find((s) => (s.metric === 'resolution' || s.metric === 'restoration') && (s.state === 'breached' || (s.state === 'running' && s.remainingMinutes < 0)));
    const headline = breached ? `${breached.label} SLA breached ${breached.breachedAt ? ago(breached.breachedAt, now) : `${clockWords(-breached.remainingMinutes, breached)} ago`}. Escalate, or ${RESOLVE_WORD[ticket.type]} it.` : 'You are working on this.';
    return done('open-mine', breached ? 'bad' : 'neutral', headline, act('resolve', RESOLVE_VERB[ticket.type], p.resolve), [hold(), askApproval()], 'note', reqsTo(RESOLVE_KEY[ticket.type], 'resolved'));
  }
  return done('open-other', 'neutral', `${owner ?? 'Someone'} is working on this.`, act('reply', 'Reply', p.comment), [act('reassign', 'Reassign…', !viewer.isCustomer && p.assign, { variant: 'outline' })], 'reply');
}
