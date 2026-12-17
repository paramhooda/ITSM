import { syncMajorOnStatus } from './major';
import { cancelPages } from '@/modules/oncall/paging';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { WAITING_ON, WORKING_STATUS_KEYS, CHANGE_APPROVAL_GATED_KEYS, PROBLEM_ROOT_CAUSE_GATED_KEYS, KNOWN_ERROR_STATUS_KEY, stateMissing, transitionsFor, waitingOnLabels, type Enforcement, type StatusCategory, type TicketStateView, type TicketType, type WaitingOn } from '@itsm/shared';
import { schema, type Tx } from '@/db/client';
import type { Ctx } from '@/core/context';
import { ValidationError } from '@/core/errors';
import { loadEnforcement, refuseRules } from '@/modules/config/enforcement';
import { onStatusChange } from '@/modules/sla/engine';
import { type TicketRow, type OptionRow, actorOf, addActivity, defaultStatusFor, isCustomerUser, isWait, optionById, optionByKey, optionsOfType, reloadTicket, requireOption, statusApplies, userIdOf } from './common';
import { notifyTicketEvent } from './notify';
import { loadLifecycleSettings, reasonRequired, type LifecycleSettings } from './settings';
import { onTicketEnded, onTicketReopened } from '@/modules/surveys/service';

/** Why a wait ended (the words of the "Resumed" line and the customer-facing notification). */
export type ResumeTrigger = 'customer_reply' | 'approval' | 'rejection' | 'withdrawal' | 'manual' | 'expiry';

export interface StatusChangeOptions {
  resolutionCodeId?: string | null;
  resolutionNotes?: string | null;
  closureCodeId?: string | null;
  /** A change's *Mark implemented* or *Failed* gives what was done and the actual times with the move; written onto the change record. */
  implementationNotes?: string | null;
  actualStart?: Date | null;
  actualEnd?: Date | null;
  comment?: string | null;
  /** Activity/audit label for the action (status, resolve, close, reopen, cancel, approval). */
  action?: string;
  /** Skip the ticket.status_changed / ticket.pending / ticket.resumed notification (caller sends a more specific one). */
  silent?: boolean;
  /** Replaces the default "Status changed from X to Y" activity line. */
  summary?: string;
  /** Entering a wait: what is being waited for (required when `tickets.pending_reason_required` says so; by default for a customer wait). */
  pendingReason?: string | null;
  /** Entering a wait: who is waited on. Derived from the status key when not given; `on_hold` must say agreement or internal. */
  waitingOn?: WaitingOn | null;
  /** When the wait is expected to end. */
  expectedAt?: Date | null;
  /** The supplier's or third party's reference, the change number (staff only). */
  pendingReference?: string | null;
  /** Post the reason as a reply the customer can read (default: a customer wait yes, anything else no; an internal hold never). */
  tellCustomer?: boolean;
  /** Post the reason as a comment at all (the composer passes false: its own reply is the reason). */
  postReason?: boolean;
  /** Leaving a wait: why (the "Resumed · …" line). */
  trigger?: ResumeTrigger;
  /**
   * The move is the system's own, not a person's: the approvals service's (into the approval wait, a step re-pointed,
   * the outcome of a decision, a return to Draft, the resubmission reopen), the CAB's no-step rejection, the customer's
   * reply resuming a wait, or the integration pipeline's recovery auto-resolve. Exempt from the transition profile and
   * from the per-state rules (`assertStateRequirements`). An explicit flag, passed by those callers only; never
   * inferred from the action or the status keys. The Awaiting Approval guard still holds (`action === 'approval'`).
   */
  flowSet?: boolean;
  /** The lifecycle settings, when the caller already loaded them (one select per request). */
  settings?: LifecycleSettings;
  /** The enforcement registry's values, when the caller already loaded them (one select per request). */
  enforcement?: Enforcement;
}

const WAIT_BY_KEY: Record<string, WaitingOn> = { pending_customer: 'customer', pending_vendor: 'vendor', pending_change: 'change' };
const APPROVAL_KEY = 'awaiting_approval';

/** Status option by key, validated for the ticket type. */
export async function statusByKey(ctx: Ctx, key: string, type: TicketType): Promise<OptionRow> {
  const opt = await optionByKey(ctx.tx, 'ticket_status', key);
  if (!opt || !opt.isActive) throw new ValidationError(`Status "${key}" is not configured`);
  if (!statusApplies(opt, type)) throw new ValidationError(`Status "${opt.label}" does not apply to ${type} tickets`);
  return opt;
}

/** Statuses applicable to a ticket type (for the status dropdown). */
export async function applicableStatuses(ctx: Ctx, type: TicketType) {
  const all = await optionsOfType(ctx.tx, 'ticket_status');
  return all.filter((o) => o.isActive && statusApplies(o, type));
}

export const RESOLVE_KEY: Record<TicketType, string> = { incident: 'resolved', request: 'fulfilled', problem: 'resolved', change: 'implemented' };
export const REOPEN_KEY: Record<TicketType, string> = { incident: 'in_progress', request: 'in_fulfilment', problem: 'under_investigation', change: 'implementing' };
/** Where a ticket goes when its approval completes: the working status, except a change that is now approved. */
export const AFTER_APPROVAL_KEY: Record<TicketType, string> = { incident: 'in_progress', request: 'in_fulfilment', problem: 'under_investigation', change: 'approved' };
/**
 * What a rejection does per type under `approvals.rejected_change = rejected`: request fulfilment and change
 * enablement end as Rejected; an incident or problem returns to the engineer with the note. Kept as the table of
 * that profile; `afterRejection` reads the setting.
 */
export const AFTER_REJECTION: Record<TicketType, 'rejected' | 'working'> = { incident: 'working', request: 'rejected', problem: 'working', change: 'rejected' };
/** Where a rejected ticket returns under `approvals.rejected_change = return`: a change to Draft (ServiceNow's New), to be revised and resubmitted; the other types never return this way. */
export const REJECTED_RETURN_KEY: Partial<Record<TicketType, string>> = { change: 'draft' };
export type RejectionOutcome = 'rejected' | 'working' | 'return';
/** The rejection path of a type under the settings: a change returns to Draft by default, ends as Rejected when the setting says so. */
export function afterRejection(type: TicketType, settings: Pick<LifecycleSettings, 'rejectedChange'>): RejectionOutcome {
  if (type === 'change' && settings.rejectedChange === 'return') return 'return';
  return AFTER_REJECTION[type];
}

/**
 * The transition table of the profile (`tickets.transition_rules`) by category: a `ValidationError` naming both
 * statuses when the move is not one the lifecycle allows. The approvals service's own moves (`flowSet`) are exempt:
 * a rejected change returns to Draft under every profile. A person's moves obey the profile on every path.
 */
export function assertTransition(ticket: Pick<TicketRow, 'number'>, from: OptionRow | null, to: OptionRow, profile: string | null | undefined, opts: Pick<StatusChangeOptions, 'flowSet'> = {}) {
  if (opts.flowSet) return;
  if (!from || from.id === to.id) return;
  const fromCat = from.statusCategory as StatusCategory | null;
  const toCat = to.statusCategory as StatusCategory | null;
  if (!fromCat || !toCat) return;
  if (!transitionsFor(profile)[fromCat].includes(toCat)) throw new ValidationError(`${ticket.number} cannot move from ${from.label} to ${to.label}`);
}

/**
 * The party a wait is waiting on: the caller's choice, else derived from the status key.
 * `on_hold` has no default (agreed with the customer, or an internal hold: the clocks differ);
 * Awaiting Approval is set by the approvals service from the step's addressee.
 */
export function deriveWaitingOn(to: OptionRow, opts: Pick<StatusChangeOptions, 'waitingOn' | 'action'>): WaitingOn {
  if (opts.waitingOn) {
    if (!(WAITING_ON as readonly string[]).includes(opts.waitingOn)) throw new ValidationError(`Unknown party "${opts.waitingOn}"`);
    return opts.waitingOn;
  }
  if (WAIT_BY_KEY[to.key]) return WAIT_BY_KEY[to.key]!;
  if (to.key === 'on_hold') throw new ValidationError('Say who the hold waits on: agreed with the customer, or internal');
  // Awaiting Approval (the approvals service always names the party) and any custom wait: internal unless told otherwise.
  return 'internal';
}

/**
 * The rules of entering a wait, shared with the assistant's preview: the profile's transitions, the approval guard,
 * the party (always recorded) and the reason (required only when `tickets.pending_reason_required` says so for the
 * party; null otherwise).
 */
export function assertWaitEntry(ticket: Pick<TicketRow, 'number' | 'pendingReason' | 'pendingWaitingOn'>, from: OptionRow | null, to: OptionRow, opts: StatusChangeOptions, settings: LifecycleSettings): { toWait: boolean; waitingOn: WaitingOn | null; reason: string | null } {
  if (to.key === APPROVAL_KEY && opts.action !== 'approval') throw new ValidationError('Use Request approval to move a ticket to Awaiting Approval');
  assertTransition(ticket, from, to, settings.transitionRules, opts);
  const toWait = isWait(to);
  if (!toWait) return { toWait, waitingOn: null, reason: null };
  const waitingOn = deriveWaitingOn(to, opts);
  // A rewrite of the same wait (the date, the reference or the party edited) that gives no reason keeps the stored one; an explicit null clears it.
  const rewrite = !!from && from.id === to.id && isWait(from) && !!ticket.pendingWaitingOn;
  const reason = opts.pendingReason === undefined && rewrite ? (ticket.pendingReason?.trim() || null) : opts.pendingReason?.trim() || null;
  if (!reason && reasonRequired(settings, waitingOn)) throw new ValidationError(`A reason is required to put ${ticket.number} on hold (${to.label})`);
  return { toWait, waitingOn, reason };
}

/** Whether the customer has any configuration item or asset: the CI rule bites only where a register exists (a customer without one is counted on Administration → Overview). */
export async function customerHasRegister(tx: Tx, customerId: string): Promise<boolean> {
  const res = await tx.execute(sql`select (exists (select 1 from ${schema.cis} where ${schema.cis.customerId} = ${customerId}) or exists (select 1 from ${schema.assets} where ${schema.assets.customerId} = ${customerId})) as has`);
  return !!(res.rows[0] as { has?: boolean } | undefined)?.has;
}

/** Whether a move's target is one the per-state rules read at all (the view is loaded only then). */
export const stateRulesMayApply = (to: Pick<OptionRow, 'statusCategory' | 'key'>) => to.statusCategory === 'resolved' || to.statusCategory === 'closed' || to.statusCategory === 'cancelled' || WORKING_STATUS_KEYS.includes(to.key) || CHANGE_APPROVAL_GATED_KEYS.includes(to.key) || PROBLEM_ROOT_CAUSE_GATED_KEYS.includes(to.key);

/**
 * What the per-state rules read of a ticket, from the row and its children (the
 * classification's level, the priority's level, the linked configuration items
 * and assets, whether the customer has a register at all, the open tasks, the
 * change record with its CAB item's decision, the problem record): one view for
 * `assertStateRequirements`, the auto-close job and the assistant's preview.
 */
export async function loadTicketStateView(tx: Tx, ticket: TicketRow): Promise<TicketStateView> {
  // One client per transaction: the reads run in turn, not in parallel.
  const n = sql<number>`count(*)::int`;
  const category = await optionById(tx, ticket.categoryId);
  const priority = await optionById(tx, ticket.priorityId);
  const [cis] = await tx.select({ n }).from(schema.ticketCis).where(eq(schema.ticketCis.ticketId, ticket.id));
  const [assets] = await tx.select({ n }).from(schema.ticketAssets).where(eq(schema.ticketAssets.ticketId, ticket.id));
  const [tasks] = await tx.select({ n }).from(schema.ticketTasks).where(and(eq(schema.ticketTasks.ticketId, ticket.id), inArray(schema.ticketTasks.status, ['open', 'in_progress'])));
  const register = { has: await customerHasRegister(tx, ticket.customerId) };
  const cd = schema.changeDetails;
  const [change] = ticket.type === 'change'
    ? await tx
        .select({ changeType: cd.changeType, implementationNotes: cd.implementationNotes, templateId: cd.templateId, riskLevel: cd.riskLevel, implementationPlan: cd.implementationPlan, testPlan: cd.testPlan, backoutPlan: cd.backoutPlan, communicationPlan: cd.communicationPlan, scheduledStart: cd.scheduledStart, scheduledEnd: cd.scheduledEnd, cabMeetingId: cd.cabMeetingId, actualStart: cd.actualStart, actualEnd: cd.actualEnd, pirOutcome: cd.pirOutcome, pirNotes: cd.pirNotes })
        .from(cd)
        .where(eq(cd.ticketId, ticket.id))
        .limit(1)
    : [undefined];
  // The CAB's decision is the agenda item's at the change's current meeting (the row the detail shows).
  const [cab] = change?.cabMeetingId ? await tx.select({ decision: schema.cabMeetingItems.decision }).from(schema.cabMeetingItems).where(and(eq(schema.cabMeetingItems.meetingId, change.cabMeetingId), eq(schema.cabMeetingItems.ticketId, ticket.id))).limit(1) : [undefined];
  const pd = schema.problemDetails;
  const [problem] = ticket.type === 'problem' ? await tx.select({ rootCause: pd.rootCause, workaround: pd.workaround, permanentFix: pd.permanentFix, fixChangeId: pd.fixChangeId }).from(pd).where(eq(pd.ticketId, ticket.id)).limit(1) : [undefined];
  // The major incident record (the review-before-close row reads it): a flagged incident alone has one that matters.
  const [major] = ticket.isMajor ? await tx.select({ status: schema.majorIncidents.status }).from(schema.majorIncidents).where(eq(schema.majorIncidents.ticketId, ticket.id)).limit(1) : [undefined];
  return {
    type: ticket.type,
    assignedTeamId: ticket.assignedTeamId,
    assigneeId: ticket.assigneeId,
    categoryId: ticket.categoryId,
    categoryIsRoot: category?.type === 'ticket_service_area',
    subcategoryId: ticket.subcategoryId,
    priorityLevel: priority?.level ?? null,
    primaryCiId: ticket.primaryCiId,
    primaryAssetId: ticket.primaryAssetId,
    ciCount: Number(cis?.n ?? 0),
    assetCount: Number(assets?.n ?? 0),
    customerHasRegister: !!register?.has,
    openTaskCount: Number(tasks?.n ?? 0),
    approvalStatus: ticket.approvalStatus,
    changeType: change?.changeType ?? null,
    resolutionCodeId: ticket.resolutionCodeId,
    resolutionNotes: ticket.resolutionNotes,
    implementationNotes: change?.implementationNotes ?? null,
    closureCodeId: ticket.closureCodeId,
    changeTemplateId: change?.templateId ?? null,
    riskLevel: change?.riskLevel ?? null,
    implementationPlan: change?.implementationPlan ?? null,
    testPlan: change?.testPlan ?? null,
    backoutPlan: change?.backoutPlan ?? null,
    communicationPlan: change?.communicationPlan ?? null,
    scheduledStart: change?.scheduledStart ?? null,
    scheduledEnd: change?.scheduledEnd ?? null,
    cabMeetingId: change?.cabMeetingId ?? null,
    cabDecision: cab?.decision ?? null,
    actualStart: change?.actualStart ?? null,
    actualEnd: change?.actualEnd ?? null,
    pirOutcome: change?.pirOutcome ?? null,
    pirNotes: change?.pirNotes ?? null,
    rootCause: problem?.rootCause ?? null,
    workaround: problem?.workaround ?? null,
    permanentFix: problem?.permanentFix ?? null,
    fixChangeId: problem?.fixChangeId ?? null,
    isMajor: ticket.isMajor,
    majorReviewDone: major?.status === 'review_done',
  };
}

/** The paths exempt from the per-state rules: a customer user (the portal keeps its own rules) and a flow-set move; auto-close from the closure code rule alone. */
export const stateMoveContext = (ctx: Ctx, opts: Pick<StatusChangeOptions, 'flowSet' | 'action'>) => ({ isCustomer: isCustomerUser(ctx), flowSet: !!opts.flowSet, autoClose: opts.action === 'auto_close' });

/**
 * The mandatory fields per state (Administration → Settings → Enforcement, keys 6–13, 15, 17, 18, 20–25 and 40), checked once here for every
 * path (the status endpoint, resolve, close, cancel, bulk, the boards, the portal, the assistant, the jobs) through the
 * shared `stateMissing` the web greys its menu with. Throws once with every missing field of every failing rule
 * (`details.rules`, `details.rule` the first) and nothing on a move to the status the ticket already has.
 */
export async function assertStateRequirements(ctx: Ctx, ticket: TicketRow, from: OptionRow | null, to: OptionRow, opts: StatusChangeOptions, enf: Enforcement, view?: TicketStateView): Promise<void> {
  if (from && from.id === to.id) return;
  if (!stateRulesMayApply(to)) return;
  const moveCtx = stateMoveContext(ctx, opts);
  if (moveCtx.isCustomer || moveCtx.flowSet) return;
  const v = view ?? (await loadTicketStateView(ctx.tx, ticket));
  const missing = stateMissing(enf, v, { fromCategory: (from?.statusCategory ?? null) as StatusCategory | null, toCategory: to.statusCategory as StatusCategory | null, toKey: to.key }, { resolutionCodeId: opts.resolutionCodeId, resolutionNotes: opts.resolutionNotes, closureCodeId: opts.closureCodeId, implementationNotes: opts.implementationNotes, actualStart: opts.actualStart, actualEnd: opts.actualEnd }, moveCtx);
  refuseRules(missing, { number: ticket.number });
}

const fmtDay = (d: Date | null | undefined) => (d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : null);

const resumeWords = (ctx: Ctx, trigger: ResumeTrigger | undefined, comment: string | null | undefined): string => {
  switch (trigger) {
    case 'customer_reply':
      return 'the customer replied';
    case 'approval':
      return 'the approval was decided';
    case 'rejection':
      return 'the request was rejected';
    case 'withdrawal':
      return 'the approval request was withdrawn';
    case 'expiry':
      return 'the approval expired without a decision';
    default:
      return `by ${ctx.user.name}${comment ? `: ${comment}` : ''}`;
  }
};

/**
 * Core status transition shared by the status endpoint, convenience actions,
 * approvals, the CAB, the auto-close job, the portal's confirm, the customer-reply
 * hook and the composer's reply-and-wait. Applies the transition profile and the
 * reason rule of the lifecycle settings, sets the lifecycle timestamps and the pending block,
 * records the activity + audit (the customer-visible rows never carry a reason
 * the engineer kept internal), drives the SLA engine and notifies. It never
 * short-circuits a same-status call: a wait called again with a reason is a
 * rewrite of the wait (the approvals service re-points the party this way).
 */
export async function changeStatusCore(ctx: Ctx, ticket: TicketRow, to: OptionRow, opts: StatusChangeOptions = {}): Promise<TicketRow> {
  if (to.type !== 'ticket_status') throw new ValidationError('Invalid status');
  if (!statusApplies(to, ticket.type)) throw new ValidationError(`Status "${to.label}" does not apply to ${ticket.type} tickets`);
  const from = await optionById(ctx.tx, ticket.statusId);
  const settings = opts.settings ?? (await loadLifecycleSettings(ctx.tx));
  const { toWait, waitingOn, reason } = assertWaitEntry(ticket, from, to, opts, settings);
  // The mandatory fields per state, after the transition and the wait rules, so a refused move names the status matrix first and the fields second.
  const enf = stateRulesMayApply(to) ? (opts.enforcement ?? (await loadEnforcement(ctx.tx))) : null;
  if (enf) await assertStateRequirements(ctx, ticket, from, to, opts, enf);
  const fromWait = isWait(from) && !!ticket.pendingWaitingOn;
  const fromWaitingOn = (fromWait ? ticket.pendingWaitingOn : null) as WaitingOn | null;
  const now = new Date();
  const fromCat = from?.statusCategory ?? null;
  const toCat = to.statusCategory;
  const patch: Partial<typeof schema.tickets.$inferInsert> = { statusId: to.id, updatedAt: now, updatedBy: userIdOf(ctx), lastActivityAt: now };

  if (opts.resolutionCodeId !== undefined) {
    await requireOption(ctx.tx, 'resolution_code', opts.resolutionCodeId, 'resolution code');
    patch.resolutionCodeId = opts.resolutionCodeId;
  }
  if (opts.closureCodeId !== undefined) {
    await requireOption(ctx.tx, 'closure_code', opts.closureCodeId, 'closure code');
    patch.closureCodeId = opts.closureCodeId;
  }
  if (opts.resolutionNotes !== undefined && opts.resolutionNotes !== null) patch.resolutionNotes = opts.resolutionNotes;

  let reopened = false;
  if (toCat === 'resolved') {
    if (!ticket.resolvedAt || fromCat !== 'resolved') patch.resolvedAt = now;
    if (!ticket.restoredAt) patch.restoredAt = now;
    if (!ticket.firstResponseAt) patch.firstResponseAt = now;
    if (!ticket.acknowledgedAt) patch.acknowledgedAt = now;
  } else if (toCat === 'closed') {
    patch.closedAt = now;
    if (!ticket.resolvedAt) patch.resolvedAt = now;
    if (!ticket.restoredAt) patch.restoredAt = now;
    // The default closure code is written only where nobody could choose one: the customer's paths, a flow-set move and auto-close (which
    // carries its own code) while the closure code rule is on; relaxed, it stands in for staff too.
    const codeExempt = isCustomerUser(ctx) || !!opts.flowSet || opts.action === 'auto_close' || !(enf?.['enforcement.close_code_required'] ?? true);
    if (!ticket.closureCodeId && opts.closureCodeId === undefined && codeExempt) {
      const def = (await optionsOfType(ctx.tx, 'closure_code')).find((o) => o.isDefault && o.isActive);
      if (def) patch.closureCodeId = def.id;
    }
  } else if (toCat === 'cancelled') {
    patch.closedAt = now;
  } else if (fromCat === 'resolved' || fromCat === 'closed' || fromCat === 'cancelled') {
    reopened = true;
    patch.reopenCount = ticket.reopenCount + 1;
    patch.resolvedAt = null;
    patch.closedAt = null;
    patch.restoredAt = null;
    patch.resolutionCodeId = null;
    patch.closureCodeId = null;
  }

  // The pending block: written on every entry into a wait (and rewritten on a wait-to-wait move), cleared on every exit.
  const isInternal = waitingOn === 'internal';
  const tellCustomer = toWait && !isInternal && (opts.tellCustomer ?? waitingOn === 'customer');
  const postReason = opts.postReason ?? true;
  const approval = to.key === APPROVAL_KEY;
  // A rewrite of the same wait (the reason, the date or the party edited; the approvals service re-pointing a step) keeps who put the ticket on hold and since when.
  const rewrite = fromWait && from?.id === to.id;
  if (toWait) {
    Object.assign(patch, {
      pendingReason: reason,
      pendingWaitingOn: waitingOn,
      pendingExpectedAt: opts.expectedAt ?? null,
      pendingReference: opts.pendingReference ?? null,
      pendingReasonVisible: tellCustomer,
      pendingSetBy: rewrite ? ticket.pendingSetBy : userIdOf(ctx),
      pendingSetAt: rewrite ? (ticket.pendingSetAt ?? now) : now,
    });
  } else if (fromWait || ticket.pendingWaitingOn) {
    Object.assign(patch, { pendingReason: null, pendingWaitingOn: null, pendingExpectedAt: null, pendingReference: null, pendingReasonVisible: null, pendingSetBy: null, pendingSetAt: null });
  }

  // Ending the ticket withdraws an approval that is still pending: the approvers are told, then the rows and the status follow.
  if ((toCat === 'resolved' || toCat === 'closed' || toCat === 'cancelled') && ticket.approvalStatus === 'pending') {
    await cancelPendingApprovals(ctx, ticket, `the ticket was ${toCat}`);
    patch.approvalStatus = 'withdrawn';
  }

  await ctx.tx.update(schema.tickets).set(patch).where(eq(schema.tickets.id, ticket.id));
  const updated = await reloadTicket(ctx.tx, ticket.id);
  if (ticket.type === 'change') await writeImplementationRecord(ctx, ticket, opts);
  if (ticket.type === 'problem' && to.key === KNOWN_ERROR_STATUS_KEY) await flagKnownError(ctx, ticket);

  if (opts.comment) {
    await ctx.tx.insert(schema.ticketComments).values({
      ticketId: ticket.id,
      customerId: ticket.customerId,
      authorId: userIdOf(ctx),
      authorName: ctx.user.name,
      kind: toCat === 'resolved' ? 'resolution' : 'comment',
      isInternal: false,
      body: opts.comment,
      source: ctx.source,
      createdAt: new Date(),
    });
  }
  // The reason of a wait: a reply the customer can read, or a work note. A rewrite of the wait (the date, the reference
  // or the party edited) with the reason unchanged posts nothing: the timeline already carries it.
  const reasonUnchanged = rewrite && reason === (ticket.pendingReason?.trim() || null);
  if (toWait && postReason && reason && !reasonUnchanged) {
    await ctx.tx.insert(schema.ticketComments).values({
      ticketId: ticket.id,
      customerId: ticket.customerId,
      authorId: userIdOf(ctx),
      authorName: ctx.user.name,
      kind: tellCustomer ? 'comment' : 'work_note',
      isInternal: !tellCustomer,
      body: reason,
      source: ctx.source,
      createdAt: new Date(),
    });
  }

  const action = opts.action ?? (toCat === 'resolved' ? 'resolve' : toCat === 'closed' ? 'close' : toCat === 'cancelled' ? 'cancel' : reopened ? 'reopen' : 'status');
  // The status row is internal when an internal hold is on either side: the customer reads the working status and no wait.
  const internalSide = (toWait && isInternal) || (fromWait && fromWaitingOn === 'internal');
  const labels = toWait && waitingOn ? waitingOnLabels(waitingOn, { approval }) : null;
  const expected = fmtDay(opts.expectedAt);
  await addActivity(ctx, ticket, {
    type: 'status',
    summary: opts.summary ?? `Status changed from ${from?.label ?? '—'} to ${to.label}${reopened ? ' (reopened)' : ''}`,
    data: {
      from: from ? { id: from.id, key: from.key, label: from.label } : null,
      to: { id: to.id, key: to.key, label: to.label },
      action,
      resolutionNotes: patch.resolutionNotes ?? null,
      pending: toWait ? { waitingOn, expectedAt: opts.expectedAt ?? null, visible: tellCustomer } : null,
    },
    customerVisible: !internalSide,
  });
  if (toWait && waitingOn && labels) {
    // The customer-visible row carries the customer's words and the reason only when it was shown to them; the staff row carries everything.
    if (!isInternal) {
      await addActivity(ctx, ticket, {
        type: 'pending',
        summary: [labels.customer, tellCustomer ? reason : null, expected ? `expected ${expected}` : null].filter(Boolean).join(' · '),
        data: { waitingOn, visible: tellCustomer, expectedAt: opts.expectedAt ?? null, approval, ...(tellCustomer ? { reason } : {}) },
        customerVisible: true,
      });
    }
    await addActivity(ctx, ticket, {
      type: 'pending',
      summary: [labels.staff, reason, opts.pendingReference ? `ref ${opts.pendingReference}` : null, expected ? `expected ${expected}` : null, isInternal ? 'clocks keep running' : null].filter(Boolean).join(' · '),
      data: { waitingOn, reason, reference: opts.pendingReference ?? null, expectedAt: opts.expectedAt ?? null, visible: tellCustomer, approval, internal: true },
      customerVisible: false,
    });
  } else if (fromWait && fromWaitingOn && (toCat === 'open' || toCat === 'new')) {
    // Only a return to work is a resume: a wait that ends in Resolved, Closed, Cancelled or Rejected has its own status row.
    await addActivity(ctx, ticket, {
      type: 'pending',
      summary: `Resumed · ${resumeWords(ctx, opts.trigger, opts.comment)}`,
      data: { resumed: true, from: fromWaitingOn, trigger: opts.trigger ?? 'manual' },
      customerVisible: fromWaitingOn !== 'internal',
    });
  }
  await ctx.audit({
    entityType: 'ticket',
    entityId: ticket.id,
    entityLabel: ticket.number,
    action: `ticket.${action}`,
    customerId: ticket.customerId,
    changes: { statusId: { old: ticket.statusId, new: to.id }, status: { old: from?.key ?? null, new: to.key } },
    metadata: { resolutionCodeId: patch.resolutionCodeId ?? null, closureCodeId: patch.closureCodeId ?? null, pending: toWait ? { waitingOn, reason, expectedAt: opts.expectedAt ?? null, reference: opts.pendingReference ?? null, visible: tellCustomer } : null },
  });

  await onStatusChange(ctx.tx, updated, from, to, actorOf(ctx));
  if (updated.isMajor || (ticket.isMajor && !updated.isMajor)) await syncMajorOnStatus(ctx, updated, toCat, fromCat, patch.resolutionNotes ?? null);
  if (ticket.type === 'change' && toCat === 'resolved') await (await import('@/modules/known-errors/service')).onChangeImplemented(ctx, updated);
  if (toCat === 'resolved' || toCat === 'closed' || toCat === 'cancelled') await cancelPages(ctx, updated, `the ticket is ${to.label.toLowerCase()}`);

  if (!opts.silent) {
    const common = { previousStatus: from?.label ?? null, comment: opts.comment ?? null, channels: ['email', 'in_app', 'whatsapp'] as ('email' | 'in_app' | 'whatsapp')[], recipientFallback: { requester: true, watchers: true } };
    if (toCat === 'resolved') await notifyTicketEvent(ctx, 'ticket.resolved', updated, { previousStatus: from?.label ?? null, comment: opts.comment ?? opts.resolutionNotes ?? null });
    else if (toCat === 'closed') await notifyTicketEvent(ctx, 'ticket.closed', updated, { previousStatus: from?.label ?? null });
    else if (toWait && !isInternal && labels) await notifyTicketEvent(ctx, 'ticket.pending', updated, { ...common, waitingOnLabel: labels.customer, reason: tellCustomer ? reason : null, expectedAt: opts.expectedAt ?? null });
    else if (toWait && isInternal) await notifyTicketEvent(ctx, 'ticket.status_changed', updated, { previousStatus: from?.label ?? null, comment: opts.comment ?? null, staffOnly: true });
    else if (fromWait && fromWaitingOn && fromWaitingOn !== 'internal' && toCat !== 'cancelled') await notifyTicketEvent(ctx, 'ticket.resumed', updated, { ...common, waitingOnLabel: 'Back with the service desk' });
    else await notifyTicketEvent(ctx, 'ticket.status_changed', updated, { previousStatus: from?.label ?? null, comment: opts.comment ?? null, staffOnly: fromWait && fromWaitingOn === 'internal' });
  }
  // Satisfaction survey: issued when the ticket ends, withdrawn when it is reopened or cancelled (never fails the transition).
  if (toCat === 'resolved' || toCat === 'closed') await onTicketEnded(ctx, updated, { category: toCat, from: fromCat, action });
  else if (reopened || toCat === 'cancelled') await onTicketReopened(ctx, updated, toCat === 'cancelled' ? 'cancelled' : 'reopened');
  return reloadTicket(ctx.tx, ticket.id);
}

/** What *Mark implemented* or *Failed* gave with the move (the notes and the actual times) goes onto the change record, so the record and the status agree. */
async function writeImplementationRecord(ctx: Ctx, ticket: TicketRow, opts: Pick<StatusChangeOptions, 'implementationNotes' | 'actualStart' | 'actualEnd'>) {
  const values: Partial<typeof schema.changeDetails.$inferInsert> = {};
  if (opts.implementationNotes !== undefined && opts.implementationNotes !== null) values.implementationNotes = opts.implementationNotes;
  if (opts.actualStart !== undefined) values.actualStart = opts.actualStart;
  if (opts.actualEnd !== undefined) values.actualEnd = opts.actualEnd;
  if (!Object.keys(values).length) return;
  values.updatedAt = new Date();
  await ctx.tx.insert(schema.changeDetails).values({ ticketId: ticket.id, customerId: ticket.customerId, ...values }).onConflictDoUpdate({ target: schema.changeDetails.ticketId, set: values });
  await ctx.audit({ entityType: 'ticket', entityId: ticket.id, entityLabel: ticket.number, action: 'change.update', customerId: ticket.customerId, changes: Object.fromEntries(Object.entries(values).filter(([k]) => k !== 'updatedAt').map(([k, v]) => [k, { old: null, new: v }])) });
}

/**
 * A problem moved to Known Error is flagged a known error (the status and the flag agree: `enforcement.problem_root_cause_required`
 * and `enforcement.problem_workaround_required` held the move to what the flag needs); the known error database stamps the
 * identification date. A problem flagged first and moved by `updateProblemDetails` is already flagged here.
 */
/**
 * The known-error flag follows the status: a move to Known Error (or a problem created flagged) sets it and opens the
 * lifecycle (identification date, status Open) as part of the act itself, so the mover needs no problems:manage.
 */
export async function flagKnownError(ctx: Ctx, ticket: TicketRow) {
  const [pd] = await ctx.tx.select({ isKnownError: schema.problemDetails.isKnownError, keIdentifiedAt: schema.problemDetails.keIdentifiedAt }).from(schema.problemDetails).where(eq(schema.problemDetails.ticketId, ticket.id)).limit(1);
  if (pd?.isKnownError && pd.keIdentifiedAt) return;
  if (!pd?.isKnownError) {
    const now = new Date();
    if (pd) await ctx.tx.update(schema.problemDetails).set({ isKnownError: true, updatedAt: now }).where(eq(schema.problemDetails.ticketId, ticket.id));
    else await ctx.tx.insert(schema.problemDetails).values({ ticketId: ticket.id, customerId: ticket.customerId, isKnownError: true, updatedAt: now });
    await ctx.audit({ entityType: 'ticket', entityId: ticket.id, entityLabel: ticket.number, action: 'problem.update', customerId: ticket.customerId, changes: { isKnownError: { old: false, new: true } } });
  }
  await (await import('@/modules/known-errors/service')).updateKnownError(ctx, ticket.id, {}, { statusMove: true });
}

/**
 * Ending a ticket (resolved, closed, cancelled) withdraws the approval that was
 * still pending: the approvers and the requester are told first (the recipient
 * flag `approvers` reads the rows while they are still pending), then the steps
 * still pending or waiting become `cancelled` with the reason, and the timeline
 * says so. Lives here because the approvals module imports this file (a static
 * import back would be a cycle).
 */
export async function cancelPendingApprovals(ctx: Ctx, ticket: TicketRow, why: string) {
  if (ticket.approvalStatus !== 'pending') return 0;
  const [pending] = await ctx.tx.select({ purpose: schema.approvals.purpose, dueAt: schema.approvals.dueAt }).from(schema.approvals).where(and(eq(schema.approvals.ticketId, ticket.id), eq(schema.approvals.status, 'pending'))).limit(1);
  await notifyTicketEvent(ctx, 'approval.withdrawn', ticket, { reason: why, comment: `Withdrawn: ${why}`, recipientFallback: { approvers: true, requester: true }, channels: ['email', 'in_app', 'whatsapp'], purpose: pending?.purpose ?? null, dueAt: pending?.dueAt ?? null, staffOnly: ticket.pendingWaitingOn !== 'customer' });
  const rows = await ctx.tx
    .update(schema.approvals)
    .set({ status: 'cancelled', decidedAt: new Date(), comment: why })
    .where(and(eq(schema.approvals.ticketId, ticket.id), inArray(schema.approvals.status, ['pending', 'waiting'])))
    .returning({ id: schema.approvals.id });
  if (rows.length) {
    await addActivity(ctx, ticket, { type: 'approval', summary: `Approval request withdrawn: ${why}`, data: { withdrawn: rows.map((r) => r.id), why }, customerVisible: ticket.pendingWaitingOn === 'customer' });
    await ctx.audit({ entityType: 'ticket', entityId: ticket.id, entityLabel: ticket.number, action: 'approval.withdraw', customerId: ticket.customerId, metadata: { why, steps: rows.length } });
  }
  return rows.length;
}

/**
 * What holds the landing of a move the system makes when an approval wait ends (a decision, a withdrawal, the expiry):
 * the labels of the per-state rules a person would meet moving `ticket` to `to` (a team before work, approval before a
 * change is implemented; the dialog rules never apply, nothing is being typed). The system never lands a ticket where a
 * person could not take it: when something holds it, the caller lands the ticket on the type's first status, "waiting
 * for" what the labels name, and the record's next action is the remedy. Empty when nothing holds it.
 */
export async function landingHeldBy(ctx: Ctx, ticket: TicketRow, to: OptionRow, enf?: Enforcement): Promise<string[]> {
  if (!stateRulesMayApply(to)) return [];
  const e = enf ?? (await loadEnforcement(ctx.tx));
  const from = await optionById(ctx.tx, ticket.statusId);
  const view = await loadTicketStateView(ctx.tx, ticket);
  return stateMissing(e, view, { fromCategory: (from?.statusCategory ?? null) as StatusCategory | null, toCategory: to.statusCategory as StatusCategory | null, toKey: to.key })
    .filter((m) => !m.dialog)
    .flatMap((m) => m.labels);
}

/** "a team", "approval", "a team and approval": the words after "waiting for" on the landing's timeline line. */
export const waitingForWords = (labels: string[]) => (labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`);

/**
 * Ends a wait: the ticket returns to the type's working status (after an
 * approval, a change goes to Approved), the clocks resume through the SLA
 * engine and the timeline says why. Returns null when the ticket is not in a
 * wait. A customer's reply resumes only a customer *reply* wait: when an
 * approval is pending, their words are a comment, not a decision (the approval
 * wait ends through a decision, a withdrawal, the expiry or the auto-cancel).
 */
export async function resumeFromPending(ctx: Ctx, ticket: TicketRow, opts: { trigger: ResumeTrigger; note?: string | null; to?: string }): Promise<TicketRow | null> {
  const current = await optionById(ctx.tx, ticket.statusId);
  if (!current || !isWait(current)) return null;
  if (opts.trigger === 'customer_reply' && (ticket.pendingWaitingOn !== 'customer' || ticket.approvalStatus === 'pending')) return null;
  // `to` overrides the working status for one case: a rejected change returning to Draft to be revised (REJECTED_RETURN_KEY).
  const key = opts.to ?? (opts.trigger === 'approval' ? AFTER_APPROVAL_KEY[ticket.type] : REOPEN_KEY[ticket.type]);
  let to = await statusByKey(ctx, key, ticket.type);
  // The approvals service's landings (a decision, a withdrawal, the expiry) go to the working status only where a person
  // could take the ticket (a team or an engineer under enforcement.team_before_work; approval before a change is
  // implemented under enforcement.change_approval_before_scheduled); otherwise to the type's first status, waiting for
  // what the rules name. A person's own resume meets the rules in changeStatusCore; a customer's reply resumes as before.
  const held = !opts.to && (opts.trigger === 'approval' || opts.trigger === 'rejection' || opts.trigger === 'withdrawal' || opts.trigger === 'expiry') ? await landingHeldBy(ctx, ticket, to) : [];
  if (held.length) to = await defaultStatusFor(ctx.tx, ticket.type);
  const waiting = held.length ? `; waiting for ${waitingForWords(held)} · ${to.label}` : null;
  // With `to` the ticket is not back with the desk but back at the start (a change returning to Draft), whatever ended the wait.
  const back = opts.to ? `back to ${to.label} to be revised` : `back with the service desk as ${to.label}`;
  const summary =
    opts.trigger === 'customer_reply'
      ? `Customer replied · ${back}`
      : opts.trigger === 'approval'
        ? `Approved by ${ctx.user.name}${waiting ?? ` · ${back}`}`
        : opts.trigger === 'rejection'
          ? `Rejected by ${ctx.user.name}${opts.note ? `: ${opts.note}` : ''}${waiting ?? ` · ${back}`}`
          : opts.trigger === 'withdrawal'
            ? `Approval request withdrawn by ${ctx.user.name}${opts.note ? `: ${opts.note}` : ''}${waiting ?? ` · ${back}`}`
            : opts.trigger === 'expiry'
              ? `Approval expired without a decision${waiting ?? ` · ${back}`}`
              : `Resumed by ${ctx.user.name}${opts.note ? `: ${opts.note}` : ''} · ${back}`;
  const action = opts.trigger === 'customer_reply' ? 'customer_reply' : opts.trigger === 'manual' ? 'status' : 'approval';
  // A rejection (by a person or by expiry under the reject policy) posts its note as the reply the requester reads and a
  // manual resume posts the reason; a withdrawal's reason stays on the approval rows, the activity and the approvers'
  // notification (the desk's reason is not a reply to the customer). Only a manual resume queues ticket.resumed: the
  // approvals service sends its own event for the other triggers (one message per person). Every resume but the manual
  // one is the approvals service's or the customer's own move, exempt from the transition profile.
  return changeStatusCore(ctx, ticket, to, {
    action,
    silent: opts.trigger !== 'manual',
    summary,
    trigger: opts.trigger,
    flowSet: opts.trigger !== 'manual',
    comment: opts.trigger === 'rejection' || opts.trigger === 'manual' || opts.trigger === 'expiry' ? (opts.note ?? undefined) : undefined,
  });
}
