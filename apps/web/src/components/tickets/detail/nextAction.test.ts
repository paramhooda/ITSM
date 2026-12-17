import { describe, it, expect } from 'vitest';
import { STATE_RULES as SHARED_STATE_RULES, type Enforcement } from '@itsm/shared';
import { nextAction, nextActionSettingsOf, autoCloseAt, stateRequirements, blockerLine, stateViewOf, waitChoicesFor, currentApproval, approverLabel, statusChoicesFor, needsTriage, STATE_RULES, type NextActionSettings } from './nextAction';
import type { Approval, ChangeDetails, OptionLabel, ProblemDetails, SlaMetricSummary, TicketDetail, TicketPermissions, TicketType } from '../types';

/**
 * One case per row of the next-action table (plan §3.1), on fixtures shaped like the four demo states of the survey:
 * the open P2 incident, the request awaiting the customer's approval, the incident pending the customer and the
 * resolved incident rated 1/5. `now` is fixed so every "ago" is deterministic.
 */

const NOW = new Date('2025-12-07T12:00:00Z').getTime();
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const ME = { id: 'me', isCustomer: false };
const CUSTOMER_VIEWER = { id: 'cust', isCustomer: true };
const DEEPAK = { id: 'deepak', name: 'Deepak Verma' };

const STATUSES: OptionLabel[] = [
  { id: 's-new', key: 'new', label: 'New', color: 'blue', category: 'new', pausesSla: false, wait: false },
  { id: 's-ip', key: 'in_progress', label: 'In Progress', color: 'indigo', category: 'open', pausesSla: false, wait: false },
  { id: 's-pc', key: 'pending_customer', label: 'Pending Customer', color: 'amber', category: 'pending', pausesSla: true, wait: true },
  { id: 's-pv', key: 'pending_vendor', label: 'Pending Vendor', color: 'amber', category: 'pending', pausesSla: true, wait: true },
  { id: 's-pch', key: 'pending_change', label: 'Pending Change', color: 'amber', category: 'pending', pausesSla: true, wait: true },
  { id: 's-oh', key: 'on_hold', label: 'On Hold', color: 'slate', category: 'pending', pausesSla: true, wait: true },
  { id: 's-aa', key: 'awaiting_approval', label: 'Awaiting Approval', color: 'purple', category: 'pending', pausesSla: true, wait: true },
  { id: 's-if', key: 'in_fulfilment', label: 'In Fulfilment', color: 'indigo', category: 'open', pausesSla: false, wait: false },
  { id: 's-ful', key: 'fulfilled', label: 'Fulfilled', color: 'green', category: 'resolved', pausesSla: false, wait: false },
  { id: 's-ui', key: 'under_investigation', label: 'Under Investigation', color: 'indigo', category: 'open', pausesSla: false, wait: false },
  { id: 's-rci', key: 'root_cause_identified', label: 'Root Cause Identified', color: 'teal', category: 'open', pausesSla: false, wait: false },
  { id: 's-ke', key: 'known_error', label: 'Known Error', color: 'orange', category: 'open', pausesSla: false, wait: false },
  { id: 's-done', key: 'implemented', label: 'Implemented', color: 'green', category: 'resolved', pausesSla: false, wait: false },
  { id: 's-fail', key: 'failed', label: 'Failed / Backed Out', color: 'red', category: 'resolved', pausesSla: false, wait: false },
  { id: 's-res', key: 'resolved', label: 'Resolved', color: 'green', category: 'resolved', pausesSla: false, wait: false },
  { id: 's-cl', key: 'closed', label: 'Closed', color: 'gray', category: 'closed', pausesSla: false, wait: false },
  { id: 's-ca', key: 'cancelled', label: 'Cancelled', color: 'gray', category: 'cancelled', pausesSla: false, wait: false },
  { id: 's-draft', key: 'draft', label: 'Draft', color: 'slate', category: 'new', pausesSla: false, wait: false },
  { id: 's-appr', key: 'approved', label: 'Approved', color: 'teal', category: 'open', pausesSla: false, wait: false },
  { id: 's-sch', key: 'scheduled', label: 'Scheduled', color: 'cyan', category: 'open', pausesSla: false, wait: false },
  { id: 's-impl', key: 'implementing', label: 'Implementing', color: 'indigo', category: 'open', pausesSla: false, wait: false },
  { id: 's-rev', key: 'review', label: 'Post-Implementation Review', color: 'purple', category: 'pending', pausesSla: false, wait: false },
];
const status = (key: string) => STATUSES.find((s) => s.key === key)!;

const ALL: TicketPermissions = { update: true, assign: true, resolve: true, close: true, reopen: true, cancel: true, comment: true, workNote: true, time: true, scope: true, escalate: true, problem: true, change: true, assessRisk: true, approve: true, tasks: true, links: true, watch: true, major: true, survey: true };
const NONE: TicketPermissions = { update: false, assign: false, resolve: false, close: false, reopen: false, cancel: false, comment: false, workNote: false, time: false, scope: false, escalate: false, problem: false, change: false, assessRisk: false, approve: false, tasks: false, links: false, watch: false, major: false };

const SETTINGS: NextActionSettings = nextActionSettingsOf({ 'tickets.auto_close_days': 5, 'approvals.rejection_note_required': 'portal', 'approvals.default_due_days': 3 }, { transitionRules: 'strict', pendingReasonRequired: 'customer', cancelCommentRequired: false, reopenCommentRequired: false, rejectedChange: 'return', rejectionNoteRequired: 'portal' });

const sla = (metric: string, label: string, over: Partial<SlaMetricSummary> = {}): SlaMetricSummary => ({ id: `sla-${metric}`, metric, label, state: 'running', policyId: 'pol', targetMinutes: 480, warnPct: 75, calendarTime: false, startedAt: hoursAgo(10), dueAt: hoursAgo(-6), pausedAt: null, pausedMinutes: 0, elapsedMinutes: 240, remainingMinutes: 240, pctConsumed: 50, breached: false, warned: false, completedAt: null, breachedAt: null, dayMinutes: 540, targetText: '8 bh', ...over });

/** The open P2 incident of the survey (INC-001301), owned by Deepak. */
function ticket(over: Partial<TicketDetail> = {}, type: TicketType = 'incident'): TicketDetail {
  const base: TicketDetail = {
    id: 't1', number: 'INC-001301', type, typeLabel: 'Incident', customerId: 'c1', siteId: 'site1', contractId: 'k1', serviceId: 'svc1',
    title: 'Delivery Platform intermittent HTTP 503 errors', description: 'Intermittent 503s', categoryId: 'cat', subcategoryId: 'leaf', priorityId: 'p2', impactId: null, urgencyId: null,
    statusId: 's-ip', sourceId: null, domain: 'noc', assignedTeamId: 'team1', assigneeId: DEEPAK.id, requesterUserId: null, requesterContactId: 'ct1', primaryCiId: 'ci1', primaryAssetId: null,
    scopeStatus: 'in_scope', scopeContractId: 'k1', scopeNote: null, scopeClassifiedBy: null, scopeClassifiedAt: null, slaPolicyId: 'pol', catalogItemId: null, formData: {}, parentTicketId: null, securitySeverityId: null,
    resolutionNotes: null, approvalStatus: null, firstResponseAt: hoursAgo(40), acknowledgedAt: hoursAgo(40), restoredAt: null, resolvedAt: null, closedAt: null, dueAt: hoursAgo(-6), reopenCount: 0, escalationLevel: 1, isMajor: false, tags: [],
    createdAt: hoursAgo(48), updatedAt: hoursAgo(7), lastActivityAt: hoursAgo(7),
    status: status('in_progress'), priority: { id: 'p2', key: 'p2', label: 'P2 - High', color: 'orange', level: 2 }, impact: null, urgency: null, category: { id: 'cat', key: 'cat', label: 'Server Incident', color: null }, subcategory: null, root: { id: 'root', label: 'Managed Hosting' }, categoryIsArea: false, pathLabel: 'Managed Hosting › Server Incident › 503', source: null, securitySeverity: null, resolutionCode: null, closureCode: null,
    customer: { id: 'c1', name: 'Quantum IT', code: 'QIT' }, site: { id: 'site1', name: 'Office Bengaluru', code: 'BLR' }, service: { id: 'svc1', name: 'Managed Hosting', key: 'hosting' }, contract: null, scopeContract: null, scopeClassifiedByUser: null,
    assignee: DEEPAK, team: { id: 'team1', name: 'Server & Virtualization', key: 'server', managerUserId: null }, requester: null, requesterContact: { id: 'ct1', name: 'Asha Rao', email: 'asha@quantum.example', phone: '+91 98765 43210' }, createdByUser: null, catalogItem: null, parent: null,
    slaPolicy: { id: 'pol', name: 'Gold 9x5' }, slas: [sla('response', 'Response', { state: 'met', completedAt: hoursAgo(40) }), sla('resolution', 'Resolution')], sla: null, fulfilment: null, breachRisk: null, lastSentiment: null,
    watchers: [], isWatching: false, cis: [{ id: 'ci1', name: 'jira-app01', hostname: 'jira-app01', ipAddress: null, status: 'active', role: 'primary', typeId: 'srv' }], assets: [], links: [], tasks: [], approvals: [], problem: null, change: null, escalations: [], statuses: STATUSES, permissions: ALL,
    pending: null, pauseRule: { metrics: ['resolution', 'restoration'], waitingOn: ['customer', 'vendor', 'change', 'agreement'] }, major: null, knownError: null, survey: null, pageCount: 0,
  };
  return { ...base, ...over };
}

const approval = (over: Partial<Approval> = {}): Approval => ({ id: 'a1', step: 1, stepName: 'Customer approval', approverUserId: null, approverRoleKey: 'customer_admin', approverTeamId: null, status: 'pending', decidedBy: null, decidedAt: null, comment: null, createdAt: hoursAgo(8), approverRole: { key: 'customer_admin', name: 'Customer administrator' }, requestedByUser: { id: 'u9', name: 'Priya Sharma' }, purpose: 'Approval for a new laptop', dueAt: hoursAgo(-24), remindedAt: null, canDecide: false, ...over });

const keys = (a: ReturnType<typeof nextAction>) => ({ primary: a.primary?.label ?? null, secondary: a.secondary.map((s) => s.label) });

/** A change record with nothing written yet (the shape the API embeds as `change`). */
const changeDetails = (over: Partial<ChangeDetails> = {}): ChangeDetails => ({ changeType: 'normal', riskId: null, riskAssessment: null, impactAssessment: null, justification: null, implementationPlan: null, testPlan: null, backoutPlan: null, communicationPlan: null, scheduledStart: null, scheduledEnd: null, actualStart: null, actualEnd: null, downtimeExpectedMinutes: null, cabNotes: null, implementationNotes: null, pirNotes: null, pirOutcome: null, reviewedAt: null, riskLevel: null, templateId: null, cabMeetingId: null, cabMeeting: null, ...over });
/** The plans and the window written: what Scheduled and Implementing read beside the approval. */
const PLANNED: Partial<ChangeDetails> = { implementationPlan: 'Patch the cluster node by node', testPlan: 'Smoke test the portal', backoutPlan: 'Snapshot rollback', scheduledStart: hoursAgo(-20), scheduledEnd: hoursAgo(-22) };
/** A problem record with nothing written yet. */
const problemDetails = (over: Partial<ProblemDetails> = {}): ProblemDetails => ({ symptoms: null, investigation: null, rootCause: null, workaround: null, isKnownError: false, permanentFix: null, kbArticleId: null, impactSummary: null, fixChangeId: null, ...over });

describe('nextAction: new tickets', () => {
  it('unassigned: Nobody owns this yet, Assign to me, Assign… and Put on hold…; the composer opens on Work note; no duplicate Unassigned chip', () => {
    const a = nextAction(ticket({ status: status('new'), statusId: 's-new', assigneeId: null, assignee: null }), ME, SETTINGS, NOW);
    expect(a.state).toBe('new-unassigned');
    expect(a.tone).toBe('warn');
    expect(a.headline).toBe('Nobody owns this yet.');
    expect(keys(a)).toEqual({ primary: 'Assign to me', secondary: ['Assign…', 'Put on hold…'] });
    expect(a.composer).toBe('note');
    expect(a.chips.map((c) => c.key)).not.toContain('unassigned');
  });
  it('assigned to someone else, viewer can assign: Waiting for the owner, Reassign… with Reply; never Assign to me', () => {
    const a = nextAction(ticket({ status: status('new'), statusId: 's-new' }), ME, SETTINGS, NOW);
    expect(a.state).toBe('new-other');
    expect(a.headline).toBe('Waiting for Deepak Verma to start.');
    expect(keys(a)).toEqual({ primary: 'Reassign…', secondary: ['Reply'] });
    expect([a.primary, ...a.secondary].map((x) => x?.key)).not.toContain('assign-me');
  });
  it('mine: Yours to start, Start work and Put on hold…', () => {
    const a = nextAction(ticket({ status: status('new'), statusId: 's-new', assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW);
    expect(a.state).toBe('new-mine');
    expect(keys(a)).toEqual({ primary: 'Start work', secondary: ['Put on hold…'] });
  });
  it('a change in Draft asks for approval, with Assign to me beside it while nobody owns it', () => {
    const a = nextAction(ticket({ type: 'change', status: status('draft'), statusId: 's-draft', assigneeId: null, assignee: null }, 'change'), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-draft');
    expect(keys(a)).toEqual({ primary: 'Request approval…', secondary: ['Assign to me', 'Put on hold…'] });
  });
});

describe('nextAction: open tickets', () => {
  it('mine, clocks running: You are working on this, Resolve with Put on hold… and Request approval…, composer on Work note', () => {
    const a = nextAction(ticket({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW);
    expect(a.state).toBe('open-mine');
    expect(a.tone).toBe('neutral');
    expect(a.headline).toBe('You are working on this.');
    expect(keys(a)).toEqual({ primary: 'Resolve', secondary: ['Put on hold…', 'Request approval…'] });
    expect(a.composer).toBe('note');
  });
  it('mine with the resolution clock breached: the headline says so, the tone is bad and the breached chip carries Escalate', () => {
    const t = ticket({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, slas: [sla('resolution', 'Resolution', { state: 'breached', breached: true, breachedAt: hoursAgo(9.72), remainingMinutes: -583 })] });
    const a = nextAction(t, ME, SETTINGS, NOW, { escalate: () => {} });
    expect(a.tone).toBe('bad');
    expect(a.headline).toBe('Resolution SLA breached 9h 43m ago. Escalate, or resolve it.');
    expect(a.primary?.label).toBe('Resolve');
    const chip = a.chips.find((c) => c.key === 'sla-breached-resolution');
    expect(chip?.action?.label).toBe('Escalate');
  });
  it('the type verb: Fulfil on a request, Implemented on a change in flight', () => {
    expect(nextAction(ticket({ type: 'request', status: status('in_fulfilment'), statusId: 's-if', assigneeId: ME.id }, 'request'), ME, SETTINGS, NOW).primary?.label).toBe('Fulfil');
    expect(nextAction(ticket({ type: 'change', status: status('implementing'), statusId: 's-impl', assigneeId: ME.id }, 'change'), ME, SETTINGS, NOW).primary?.label).toBe('Implemented');
  });
  it('someone else owns it and the viewer can assign: the owner is working on this, Reply is primary, Reassign… secondary, composer on Reply', () => {
    const a = nextAction(ticket(), ME, SETTINGS, NOW);
    expect(a.state).toBe('open-other');
    expect(a.headline).toBe('Deepak Verma is working on this.');
    expect(keys(a)).toEqual({ primary: 'Reply', secondary: ['Reassign…'] });
    expect(a.composer).toBe('reply');
  });
  it('someone else owns it and the viewer cannot assign: Reply alone', () => {
    const a = nextAction(ticket({ permissions: { ...ALL, assign: false } }), ME, SETTINGS, NOW);
    expect(keys(a)).toEqual({ primary: 'Reply', secondary: [] });
  });
  it('open and unassigned reads as new-unassigned (Assign to me only ever appears on an unassigned ticket)', () => {
    const a = nextAction(ticket({ assigneeId: null, assignee: null }), ME, SETTINGS, NOW);
    expect(a.state).toBe('new-unassigned');
    expect(a.primary?.key).toBe('assign-me');
  });
  it('a known error match arrives with the payload and reads as one chip', () => {
    const ke = { id: 'prb1', number: 'PRB-000110', title: 'Jira 503 under load', customerId: 'c1', customerName: 'Quantum IT', serviceId: null, serviceName: null, ticketStatus: null, keStatus: 'open' as const, keStatusLabel: 'Open', workaround: 'Restart the app pool', rootCause: null, fixChange: null, incidents: 3, portalVisible: false, publishedAt: null, identifiedAt: null, keStatusAt: null, updatedAt: hoursAgo(1), assigneeName: null, kbArticleId: null };
    const a = nextAction(ticket({ knownError: { linked: ke, suggestions: [] } }), ME, SETTINGS, NOW);
    const chip = a.chips.find((c) => c.key === 'known-error');
    expect(chip?.text).toBe('Known error PRB-000110 · workaround');
    expect(chip?.action?.to).toBe('/knowledge/known-errors/prb1');
  });
});

/** The incident pending the customer (INC-001306). */
const pendingCustomer = (over: Partial<TicketDetail> = {}) =>
  ticket({
    status: status('pending_customer'), statusId: 's-pc',
    pending: { reason: 'We need a confirmation from your side before we can proceed', waitingOn: 'customer', waitingOnLabel: 'Waiting on the customer', expectedAt: hoursAgo(-30), reference: null, reasonVisible: true, setBy: DEEPAK, setAt: hoursAgo(12), slaPausedSince: hoursAgo(12) },
    slas: [sla('response', 'Response', { state: 'breached', breached: true, breachedAt: hoursAgo(36), remainingMinutes: -120 }), sla('resolution', 'Resolution', { state: 'paused', pausedAt: hoursAgo(12), pausedMinutes: 300 })],
    ...over,
  });

describe('nextAction: waits', () => {
  it('on the customer: for how long, reason, expected and the paused clock in the headline from the first minute; Nudge, Resume, Edit wait…; the composer opens on Reply; no awaiting-customer chip', () => {
    const a = nextAction(pendingCustomer(), ME, SETTINGS, NOW);
    expect(a.state).toBe('pending-customer');
    expect(a.tone).toBe('warn');
    expect(a.headline).toContain('Waiting on the customer for 12h · We need a confirmation from your side before we can proceed · expected ');
    expect(a.headline).toContain('Resolution clock paused since ');
    expect(keys(a)).toEqual({ primary: 'Nudge', secondary: ['Resume', 'Edit wait…'] });
    expect(a.composer).toBe('reply');
    expect(a.chips.map((c) => c.key)).not.toContain('awaiting-customer');
    // The stale response breach from before the wait stays as a chip.
    expect(a.chips.map((c) => c.key)).toContain('sla-breached-response');
  });
  it('a reason kept internal is still shown to staff, labelled', () => {
    const t = pendingCustomer();
    const a = nextAction({ ...t, pending: { ...t.pending!, reasonVisible: false } }, ME, SETTINGS, NOW);
    expect(a.headline).toContain('(internal)');
  });
  it('on a supplier or a scheduled change: the reference, Chase (a work note), Resume and Edit wait…; composer on Work note', () => {
    const vendor = nextAction(pendingCustomer({ status: status('pending_vendor'), statusId: 's-pv', pending: { reason: 'Replacement disk ordered', waitingOn: 'vendor', waitingOnLabel: 'Waiting on a supplier or third party', expectedAt: null, reference: 'DELL-4471', reasonVisible: false, setBy: DEEPAK, setAt: hoursAgo(5), slaPausedSince: hoursAgo(5) } }), ME, SETTINGS, NOW);
    expect(vendor.state).toBe('pending-vendor');
    expect(vendor.headline).toContain('Waiting on a supplier or third party · ref DELL-4471 · Replacement disk ordered (internal).');
    expect(keys(vendor)).toEqual({ primary: 'Chase', secondary: ['Resume', 'Edit wait…'] });
    expect(vendor.composer).toBe('note');
    const change = nextAction(pendingCustomer({ status: status('pending_change'), statusId: 's-pch', pending: { reason: null, waitingOn: 'change', waitingOnLabel: 'Waiting for a scheduled change', expectedAt: null, reference: 'CHG-000031', reasonVisible: false, setBy: DEEPAK, setAt: hoursAgo(5), slaPausedSince: null } }), ME, SETTINGS, NOW);
    expect(change.state).toBe('pending-change');
    expect(change.headline).toBe('Waiting for a scheduled change · ref CHG-000031.');
    expect(change.primary?.label).toBe('Chase');
  });
  it('agreed with the customer: Resume and Edit wait…', () => {
    const a = nextAction(pendingCustomer({ status: status('on_hold'), statusId: 's-oh', pending: { reason: 'Customer asked to wait for the migration', waitingOn: 'agreement', waitingOnLabel: 'On hold as agreed with the customer', expectedAt: null, reference: null, reasonVisible: true, setBy: DEEPAK, setAt: hoursAgo(26), slaPausedSince: hoursAgo(26) } }), ME, SETTINGS, NOW);
    expect(a.state).toBe('pending-agreement');
    expect(a.tone).toBe('info');
    expect(a.headline).toContain('On hold as agreed with the customer for 1d 2h · Customer asked to wait for the migration.');
    expect(keys(a)).toEqual({ primary: 'Resume', secondary: ['Edit wait…'] });
  });
  it('internal: the clocks keep running', () => {
    const a = nextAction(pendingCustomer({ status: status('on_hold'), statusId: 's-oh', slas: [sla('resolution', 'Resolution')], pending: { reason: 'Waiting for the storage team', waitingOn: 'internal', waitingOnLabel: 'On hold (internal)', expectedAt: null, reference: null, reasonVisible: false, setBy: DEEPAK, setAt: hoursAgo(2), slaPausedSince: null } }), ME, SETTINGS, NOW);
    expect(a.state).toBe('pending-internal');
    expect(a.headline).toBe('On hold (internal) for 2h · Waiting for the storage team (internal). Clocks keep running.');
    expect(keys(a)).toEqual({ primary: 'Resume', secondary: ['Edit wait…'] });
  });
});

/** The request awaiting the customer's approval (REQ-001079). */
const awaitingApproval = (step: Partial<Approval> = {}, over: Partial<TicketDetail> = {}) =>
  ticket({
    type: 'request', number: 'REQ-001079', typeLabel: 'Request', status: status('awaiting_approval'), statusId: 's-aa', approvalStatus: 'pending', assigneeId: null, assignee: null,
    pending: { reason: 'Approval for a new laptop', waitingOn: 'customer', waitingOnLabel: "Awaiting the customer's approval", expectedAt: hoursAgo(-24), reference: null, reasonVisible: true, setBy: null, setAt: hoursAgo(8), slaPausedSince: hoursAgo(8) },
    approvals: [approval(step)],
    ...over,
  }, 'request');

describe('nextAction: approvals', () => {
  it('the eligible approver: Your approval is needed with the purpose, who asked and the due date; Approve and Reject…', () => {
    const a = nextAction(awaitingApproval({ canDecide: true }), ME, SETTINGS, NOW);
    expect(a.state).toBe('approval-decide');
    expect(a.headline).toContain('Your approval is needed: Approval for a new laptop · requested by Priya Sharma 8h ago · due ');
    expect(keys(a)).toEqual({ primary: 'Approve', secondary: ['Reject…'] });
    // Staff are not held to a note under the default (portal); `all` holds everyone.
    expect(a.secondary[0]?.reason).toBeUndefined();
    const strict = nextAction(awaitingApproval({ canDecide: true }), ME, { ...SETTINGS, rejectionNoteRequired: 'all' }, NOW);
    expect(strict.secondary[0]?.reason).toBe('A note is required');
  });
  it('the desk (not an addressee, even an administrator with approve): Waiting for the approver with Remind and Withdraw…; never Decide, never Fulfil', () => {
    const a = nextAction(awaitingApproval({ canDecide: false, remindedAt: hoursAgo(1) }), ME, SETTINGS, NOW);
    expect(a.state).toBe('approval-waiting');
    expect(a.tone).toBe('warn');
    expect(a.headline).toContain("Waiting for Quantum IT's approver · requested 8h ago · due ");
    expect(a.headline).toContain('reminded 1h ago');
    expect(keys(a)).toEqual({ primary: 'Remind', secondary: ['Withdraw…'] });
    expect([a.primary, ...a.secondary].map((x) => x?.key)).not.toContain('resolve');
    expect(a.composer).toBe('note');
  });
  it('a named person as the approver reads by name; a team as Team', () => {
    expect(approverLabel(approval({ approverRoleKey: null, approverRole: null, approverUserId: 'u1', approverUser: { id: 'u1', name: 'Pooja Deshmukh' } }))).toBe('Pooja Deshmukh');
    expect(approverLabel(approval({ approverRoleKey: null, approverRole: null, approverTeamId: 'tm', approverTeam: { id: 'tm', name: 'CAB' } }))).toBe('Team CAB');
  });
  it('currentApproval skips superseded batches and finds the step waiting for a decision', () => {
    const rows = [approval({ id: 'new', status: 'pending' }), approval({ id: 'old', status: 'superseded' })];
    expect(currentApproval(rows)).toEqual({ batch: [rows[0]], pending: rows[0] });
  });
});

describe('nextAction: the change lifecycle', () => {
  const change = (key: string, over: Partial<TicketDetail> = {}) => ticket({ type: 'change', number: 'CHG-000031', typeLabel: 'Change', status: status(key), statusId: status(key).id, assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, ...over }, 'change');
  it('rejected in Draft: who rejected and why, Request approval… and Put on hold…', () => {
    const a = nextAction(change('draft', { approvalStatus: 'rejected', approvals: [approval({ status: 'rejected', decidedByUser: { id: 'u2', name: 'Ravi Menon' }, comment: 'No backout plan' })] }), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-rejected');
    expect(a.headline).toBe('Rejected by Ravi Menon: No backout plan. Revise the plans and ask again.');
    expect(keys(a)).toEqual({ primary: 'Request approval…', secondary: ['Put on hold…'] });
  });
  it('approved: Schedule… alone (Request approval hidden)', () => {
    const a = nextAction(change('approved', { approvalStatus: 'approved' }), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-approved');
    expect(a.tone).toBe('good');
    expect(keys(a)).toEqual({ primary: 'Schedule…', secondary: [] });
  });
  it('scheduled: the window, Start implementing and Put on hold…', () => {
    const a = nextAction(change('scheduled', { approvalStatus: 'approved', change: changeDetails({ ...PLANNED, riskLevel: 'medium' }) }), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-scheduled');
    expect(a.headline).toMatch(/^Scheduled for .+ – .+\.$/);
    expect(keys(a)).toEqual({ primary: 'Start implementing', secondary: ['Put on hold…'] });
    // The plans and the window are on the record and the risk is medium: nothing holds Start implementing.
    expect(a.primary?.disabled).toBeUndefined();
  });
  it('implementing: Implemented and Failed…', () => {
    const a = nextAction(change('implementing', { approvalStatus: 'approved' }), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-implementing');
    expect(keys(a)).toEqual({ primary: 'Implemented', secondary: ['Failed…'] });
  });
  it('post-implementation review (a pending stage, not a wait): Close and Reopen…', () => {
    const a = nextAction(change('review', { approvalStatus: 'approved', pending: null }), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-review');
    expect(a.headline).toBe('Record the post-implementation review.');
    expect(keys(a)).toEqual({ primary: 'Close', secondary: ['Reopen…'] });
  });
});

describe('nextAction: a major incident', () => {
  it('the banner is the command strip: next update due, Post update, Resolve beside it; the major chip has no tab link in the banner', () => {
    const a = nextAction(ticket({ isMajor: true, assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, major: { status: 'active', declaredAt: hoursAgo(3), resolvedAt: null, lastUpdateAt: hoursAgo(0.5), nextUpdateDueAt: hoursAgo(-0.2), updateIntervalMinutes: 30, commanderUserId: ME.id, commsLeadUserId: null, bridgeUrl: null, portalBanner: true, pirCompletedAt: null, commanderName: null, commanderDefaulted: false } }), ME, SETTINGS, NOW, { 'post-update': () => {} });
    expect(a.state).toBe('major');
    expect(a.tone).toBe('bad');
    expect(a.headline).toBe('Major incident · next update due in 12m.');
    expect(keys(a)).toEqual({ primary: 'Post update', secondary: ['Resolve'] });
    const chip = a.chips.find((c) => c.key === 'major');
    expect(chip?.action?.to).toBeUndefined();
    expect(chip?.action?.label).toBe('Incident command');
  });
  it('an overdue update says by how much', () => {
    const a = nextAction(ticket({ isMajor: true, major: { status: 'active', declaredAt: hoursAgo(3), resolvedAt: null, lastUpdateAt: hoursAgo(1), nextUpdateDueAt: hoursAgo(0.25), updateIntervalMinutes: 30, commanderUserId: null, commsLeadUserId: null, bridgeUrl: null, portalBanner: true, pirCompletedAt: null, commanderName: null, commanderDefaulted: false } }), ME, SETTINGS, NOW);
    expect(a.headline).toBe('Major incident · stakeholder update overdue by 15m.');
  });
});

/** The resolved incident rated 1/5 (INC-001308). */
const resolved = (over: Partial<TicketDetail> = {}) =>
  ticket({ status: status('resolved'), statusId: 's-res', resolvedAt: hoursAgo(7), slas: [sla('resolution', 'Resolution', { state: 'met', completedAt: hoursAgo(7) })], ...over });
const rated = (rating: number) => ({ id: 'sv1', ticketId: 't1', status: 'answered' as const, question: 'How did we do?', commentPrompt: null, rating, comment: null, answeredAt: hoursAgo(2), answeredBy: { name: 'Asha Rao' }, channel: 'email' as const, requestedAt: hoursAgo(7), expiresAt: hoursAgo(-160), trigger: 'resolved' as const, sendCount: 1, canAnswer: false });

describe('nextAction: ended tickets', () => {
  it('resolved: when, the auto-close date from tickets.auto_close_days, Close and Reopen…', () => {
    const a = nextAction(resolved(), ME, SETTINGS, NOW);
    expect(a.state).toBe('resolved');
    expect(a.tone).toBe('good');
    expect(a.headline).toContain('Resolved 7h ago · closes automatically on ');
    expect(keys(a)).toEqual({ primary: 'Close', secondary: ['Reopen…'] });
    expect(a.composer).toBe('note');
    // No auto-close job: the clause is dropped.
    expect(nextAction(resolved(), ME, { ...SETTINGS, autoCloseDays: 0 }, NOW).headline).toBe('Resolved 7h ago.');
  });
  it('rated 1/5: the headline says it, the tone is bad, Call the requester joins Reopen… with the phone, the low-rating chip is there and the composer opens on Reply', () => {
    const a = nextAction(resolved({ survey: rated(1) }), ME, SETTINGS, NOW);
    expect(a.tone).toBe('bad');
    expect(a.headline).toContain('rated 1/5 by Asha Rao');
    expect(keys(a)).toEqual({ primary: 'Close', secondary: ['Reopen…', 'Call the requester'] });
    expect(a.secondary[1]?.href).toBe('tel:+91 98765 43210');
    expect(a.chips.find((c) => c.key === 'low-rating')?.action?.href).toBe('tel:+91 98765 43210');
    expect(a.composer).toBe('reply');
    // A good rating is a fact, not a call to action.
    const good = nextAction(resolved({ survey: rated(5) }), ME, SETTINGS, NOW);
    expect(good.tone).toBe('good');
    expect(good.secondary.map((s) => s.key)).not.toContain('call-requester');
  });
  it('a customer on a resolved ticket: Resolved. Is it fixed? with Confirm and close and Reopen…', () => {
    const a = nextAction(resolved({ permissions: { ...NONE, close: true, reopen: true, comment: true } }), CUSTOMER_VIEWER, SETTINGS, NOW);
    expect(a.state).toBe('resolved-customer');
    expect(a.headline).toBe('Resolved. Is it fixed?');
    expect(keys(a)).toEqual({ primary: 'Confirm and close', secondary: ['Reopen…'] });
    expect(a.chips).toEqual([]);
  });
  it('closed: the date and the closure code, Reopen… alone; cancelled likewise', () => {
    const closed = nextAction(resolved({ status: status('closed'), statusId: 's-cl', closedAt: hoursAgo(30), closureCode: { id: 'cc', key: 'solved', label: 'Solved', color: null } }), ME, SETTINGS, NOW);
    expect(closed.state).toBe('closed');
    expect(closed.tone).toBe('neutral');
    expect(closed.headline).toMatch(/^Closed on .+ · Solved\.$/);
    expect(keys(closed)).toEqual({ primary: 'Reopen…', secondary: [] });
    const cancelled = nextAction(resolved({ status: status('cancelled'), statusId: 's-ca', closedAt: hoursAgo(30) }), ME, SETTINGS, NOW);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.headline).toMatch(/^Cancelled on .+\.$/);
  });
  it('a viewer who lacks every permission the row names gets the headline alone', () => {
    const a = nextAction(resolved({ permissions: NONE }), ME, SETTINGS, NOW);
    expect(a.headline).toContain('Resolved 7h ago');
    expect(a.primary).toBeNull();
    expect(a.secondary).toEqual([]);
    const open = nextAction(ticket({ permissions: NONE }), ME, SETTINGS, NOW);
    expect(open.primary).toBeNull();
  });
});

describe('handlers and the blocker slot', () => {
  it('a handler keyed to the action is attached to the button; a complete ticket has no blockers', () => {
    const resolve = () => {};
    const a = nextAction(ticket({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW, { resolve });
    expect(a.primary?.onClick).toBe(resolve);
    expect(a.primary?.disabled).toBeUndefined();
    expect(a.blockers).toEqual([]);
    expect(a.remedies).toEqual([]);
  });
});

/**
 * The mandatory fields per state (plan §3.1, the matrix): one case per row, on the shipped defaults. Blocking rules grey the
 * move and disable the primary with "Missing: …" in the rules' order and the API's words; the dialog rules (a code, the
 * notes, a closure code) are not blocking, the dialog marks them.
 */
describe('stateRequirements: the mandatory fields per state', () => {
  const relaxed = (over: Partial<Enforcement>): NextActionSettings => ({ ...SETTINGS, enforcement: { ...SETTINGS.enforcement, ...over } });
  const keysOf = (reqs: ReturnType<typeof stateRequirements>) => reqs.map((r) => r.key);
  const blockingOf = (reqs: ReturnType<typeof stateRequirements>) => reqs.filter((r) => r.blocking).map((r) => r.label);
  /** A new ticket of the type, mine, with neither team nor engineer. */
  const bare = (type: TicketType, over: Partial<TicketDetail> = {}) => ticket({ type, status: status('new'), statusId: 's-new', assignedTeamId: null, team: null, assigneeId: null, assignee: null, ...over }, type);
  const openTask = { id: 'k1', title: 'Swap the disk', description: null, status: 'open' as const, assigneeId: null, teamId: null, dueAt: null, completedAt: null, sortOrder: 0 };
  const doneTask = { ...openTask, id: 'k2', status: 'done' as const };

  it('the web names the eighteen rules of the shared table, in its order (the marks test reads this list)', () => {
    expect([...STATE_RULES]).toEqual(SHARED_STATE_RULES.map((r) => r.key));
    expect(STATE_RULES).toHaveLength(18);
    expect(SETTINGS.enforcement['enforcement.team_before_work']).toBe(true);
    expect(SETTINGS.enforcement['enforcement.change_cab_before_implementing']).toBe('high_risk');
  });
  it('stateViewOf reads the detail payload as the API reads the row: an area alone is not classified, the open tasks are counted, a payload silent on the register reads as one', () => {
    const v = stateViewOf(ticket({ tasks: [openTask, doneTask], customerHasRegister: undefined }));
    expect(v).toMatchObject({ type: 'incident', assignedTeamId: 'team1', assigneeId: 'deepak', categoryIsRoot: false, priorityLevel: 2, ciCount: 1, assetCount: 0, customerHasRegister: true, openTaskCount: 1, changeType: null, implementationNotes: null });
    expect(stateViewOf(ticket({ categoryId: 'root', root: { id: 'root', label: 'Managed Hosting' }, categoryIsArea: true })).categoryIsRoot).toBe(true);
    expect(stateViewOf(ticket({ customerHasRegister: false })).customerHasRegister).toBe(false);
    // A parentless category (the root is the category itself) is classified: the API's predicate, the option's type, decides.
    expect(stateViewOf(ticket({ categoryId: 'uncat', root: { id: 'uncat', label: 'Uncategorised' }, categoryIsArea: false })).categoryIsRoot).toBe(false);
  });

  // ---- into work: a team or an engineer (6), every type
  it('into work: a team (or an engineer) before In Progress, In Fulfilment, Under Investigation and Implementing; the banner disables Start work with the reason and offers Assign…', () => {
    for (const [type, key] of [['incident', 'in_progress'], ['request', 'in_fulfilment'], ['problem', 'under_investigation'], ['change', 'implementing']] as const) {
      const reqs = stateRequirements(bare(type), status(key), SETTINGS);
      expect(blockingOf(reqs), `${type} → ${key}`).toContain('a team');
      expect(reqs.find((r) => r.rule === 'enforcement.team_before_work')).toMatchObject({ label: 'a team', blocking: true });
    }
    // An engineer satisfies it too; so does a team without an engineer; relaxed, nothing.
    expect(stateRequirements(bare('incident', { assigneeId: ME.id }), status('in_progress'), SETTINGS)).toEqual([]);
    expect(stateRequirements(bare('incident', { assignedTeamId: 'team1' }), status('in_progress'), SETTINGS)).toEqual([]);
    expect(stateRequirements(bare('incident'), status('in_progress'), relaxed({ 'enforcement.team_before_work': false }))).toEqual([]);
    // The banner on a ticket with neither: Nobody owns this yet, Assign to me (the remedy is the next action itself); Start work only ever shows on a ticket that has an engineer, who satisfies the rule.
    const a = nextAction(bare('incident'), ME, SETTINGS, NOW);
    expect(a.state).toBe('new-unassigned');
    expect(a.primary).toMatchObject({ key: 'assign-me' });
    expect(a.primary?.disabled).toBeUndefined();
    expect(nextAction(bare('incident', { assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW).primary).toMatchObject({ key: 'start' });
    // Resume from a wait is the same move: held with the reason, on the banner's secondary and on the internal hold's primary, with Assign… as the remedy.
    const waiting = nextAction(pendingCustomer({ assignedTeamId: null, team: null, assigneeId: null, assignee: null }), ME, SETTINGS, NOW);
    expect(waiting.secondary.find((s) => s.key === 'resume')).toMatchObject({ disabled: true, reason: 'Missing: a team' });
    const hold = nextAction(pendingCustomer({ status: status('on_hold'), statusId: 's-oh', assignedTeamId: null, team: null, assigneeId: null, assignee: null, pending: { reason: 'Waiting for the storage team', waitingOn: 'internal', waitingOnLabel: 'On hold (internal)', expectedAt: null, reference: null, reasonVisible: false, setBy: DEEPAK, setAt: hoursAgo(2), slaPausedSince: null } }), ME, SETTINGS, NOW, { assign: () => {} });
    expect(hold.primary).toMatchObject({ key: 'resume', disabled: true, reason: 'Missing: a team' });
    expect(hold.blockers).toEqual(['a team']);
    expect(hold.remedies.map((r) => r.key)).toEqual(['assign']);
  });

  // ---- Scheduled and Implementing on a change: approval (17)
  it('a change needs approval before Scheduled and Implementing under normal; an emergency change passes (flagged "Approval after the fact"); all holds it too; approved and not_required pass', () => {
    // The plans and the window are written (rules 15 and 18 pass), so the approval is the one thing the move lacks.
    const draft = (over: Partial<TicketDetail> = {}) => ticket({ type: 'change', status: status('draft'), statusId: 's-draft', approvalStatus: null, change: changeDetails(PLANNED), ...over }, 'change');
    expect(blockingOf(stateRequirements(draft(), status('scheduled'), SETTINGS))).toEqual(['approval']);
    expect(blockerLine(stateRequirements(draft(), status('scheduled'), SETTINGS))).toBe('Missing: approval');
    expect(blockingOf(stateRequirements(draft(), status('implementing'), SETTINGS))).toEqual(['approval']);
    expect(stateRequirements(draft({ approvalStatus: 'approved' }), status('scheduled'), SETTINGS)).toEqual([]);
    expect(stateRequirements(draft({ approvalStatus: 'not_required' }), status('scheduled'), SETTINGS)).toEqual([]);
    const emergency = draft({ change: { ...draft().change!, changeType: 'emergency' } });
    expect(stateRequirements(emergency, status('scheduled'), SETTINGS)).toEqual([]);
    expect(blockingOf(stateRequirements(emergency, status('scheduled'), relaxed({ 'enforcement.change_approval_before_scheduled': 'all' })))).toEqual(['approval']);
    expect(stateRequirements(draft(), status('scheduled'), relaxed({ 'enforcement.change_approval_before_scheduled': 'none' }))).toEqual([]);
    // The chip on an emergency change that reached Scheduled without approval; never on a normal change or once approved.
    const scheduledEmergency = nextAction({ ...emergency, status: status('scheduled'), statusId: 's-sch', assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }, ME, SETTINGS, NOW, { 'request-approval': () => {} });
    expect(scheduledEmergency.chips.find((c) => c.key === 'approval-after-the-fact')).toMatchObject({ tone: 'warn', text: 'Approval after the fact' });
    expect(scheduledEmergency.chips.find((c) => c.key === 'approval-after-the-fact')?.action?.label).toBe('Request approval…');
    expect(nextAction({ ...emergency, status: status('scheduled'), statusId: 's-sch', approvalStatus: 'approved' }, ME, SETTINGS, NOW).chips.map((c) => c.key)).not.toContain('approval-after-the-fact');
    expect(nextAction({ ...draft(), status: status('scheduled'), statusId: 's-sch' }, ME, SETTINGS, NOW).chips.map((c) => c.key)).not.toContain('approval-after-the-fact');
    // The banner on an approved change in Draft is Request approval…; on Scheduled without a team, Start implementing is held by the team rule.
    const sched = nextAction({ ...draft({ approvalStatus: 'approved' }), status: status('scheduled'), statusId: 's-sch', assignedTeamId: null, team: null, assigneeId: null, assignee: null }, ME, SETTINGS, NOW);
    expect(sched.primary).toMatchObject({ key: 'start-implementing', disabled: true, reason: 'Missing: a team' });
  });

  // ---- the resolved category, by type
  it('an incident resolves with a code and notes (asked by the dialog), classified below the area, with the affected CI or asset on a P1/P2, an engineer and no open tasks, in that order', () => {
    const t = ticket({ assigneeId: null, assignee: null, categoryId: 'root', root: { id: 'root', label: 'Managed Hosting' }, categoryIsArea: true, cis: [], primaryCiId: null, tasks: [openTask, openTask, doneTask] });
    const reqs = stateRequirements(t, status('resolved'), SETTINGS);
    expect(keysOf(reqs)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.classification_before_resolve', 'enforcement.ci_before_resolve', 'enforcement.assignee_before_resolve', 'enforcement.open_tasks_block_resolve']);
    expect(reqs.slice(0, 2).every((r) => !r.blocking)).toBe(true);
    // The viewer may assign, so the engineer rule is met by the dialog (Assign to me and resolve), not greyed.
    expect(reqs.find((r) => r.rule === 'enforcement.assignee_before_resolve')).toMatchObject({ blocking: false, selfAssign: true, label: 'an engineer' });
    expect(blockerLine(reqs)).toBe('Missing: classification, the affected configuration item, 2 open tasks');
    // A viewer who may not assign is held by the engineer rule.
    const noAssign = stateRequirements({ ...t, permissions: { ...ALL, assign: false } }, status('resolved'), SETTINGS);
    expect(noAssign.find((r) => r.rule === 'enforcement.assignee_before_resolve')).toMatchObject({ blocking: true, label: 'an engineer' });
    expect(blockerLine(noAssign)).toBe('Missing: classification, the affected configuration item, an engineer, 2 open tasks');
    // One open task reads in the singular.
    expect(blockerLine(stateRequirements(ticket({ tasks: [openTask] }), status('resolved'), SETTINGS))).toBe('Missing: 1 open task');
    // Done and cancelled tasks never count.
    expect(blockerLine(stateRequirements(ticket({ tasks: [doneTask, { ...openTask, id: 'k3', status: 'cancelled' }] }), status('resolved'), SETTINGS))).toBeNull();
  });
  it('the classification rule: an area alone ("Not sure") never counts, a category below it does; leaf asks the type on an incident alone', () => {
    const area = ticket({ categoryId: 'root', root: { id: 'root', label: 'Managed Hosting' }, categoryIsArea: true });
    expect(blockingOf(stateRequirements(area, status('resolved'), SETTINGS))).toEqual(['classification']);
    expect(blockingOf(stateRequirements(ticket({ categoryId: null, root: null }), status('resolved'), SETTINGS))).toEqual(['classification']);
    expect(blockingOf(stateRequirements(ticket(), status('resolved'), SETTINGS))).toEqual([]);
    expect(blockingOf(stateRequirements(ticket({ subcategoryId: null }), status('resolved'), relaxed({ 'enforcement.classification_before_resolve': 'leaf' })))).toEqual(['the type or activity']);
    expect(blockingOf(stateRequirements(ticket({ type: 'request', subcategoryId: null, status: status('in_fulfilment'), statusId: 's-if' }, 'request'), status('resolved'), relaxed({ 'enforcement.classification_before_resolve': 'leaf' })))).toEqual([]);
    expect(blockingOf(stateRequirements(area, status('resolved'), relaxed({ 'enforcement.classification_before_resolve': 'none' })))).toEqual([]);
    // A problem or a change is never asked for its classification before resolving.
    expect(blockingOf(stateRequirements(ticket({ type: 'problem', categoryId: null, root: null, problem: problemDetails({ permanentFix: 'Firmware 7.2' }) }, 'problem'), status('resolved'), SETTINGS))).toEqual([]);
  });
  it('the CI rule: a P1 or P2 incident needs a CI or an asset (a primary asset counts) unless the customer has no register at all; p1 drops the P2; all holds every incident; a request never', () => {
    const noCi = (over: Partial<TicketDetail> = {}) => ticket({ cis: [], primaryCiId: null, ...over });
    expect(blockingOf(stateRequirements(noCi(), status('resolved'), SETTINGS))).toEqual(['the affected configuration item']);
    expect(blockingOf(stateRequirements(noCi({ priority: { id: 'p1', key: 'p1', label: 'P1 - Critical', color: 'red', level: 1 } }), status('resolved'), SETTINGS))).toEqual(['the affected configuration item']);
    expect(blockingOf(stateRequirements(noCi({ priority: { id: 'p3', key: 'p3', label: 'P3 - Medium', color: 'amber', level: 3 } }), status('resolved'), SETTINGS))).toEqual([]);
    expect(blockingOf(stateRequirements(noCi({ customerHasRegister: false }), status('resolved'), SETTINGS))).toEqual([]);
    expect(blockingOf(stateRequirements(noCi({ primaryAssetId: 'asset1' }), status('resolved'), SETTINGS))).toEqual([]);
    expect(blockingOf(stateRequirements(noCi({ assets: [{ id: 'a1', tag: 'LT-1', name: 'Laptop', serialNumber: null }] }), status('resolved'), SETTINGS))).toEqual([]);
    expect(blockingOf(stateRequirements(noCi(), status('resolved'), relaxed({ 'enforcement.ci_before_resolve': 'p1' })))).toEqual([]);
    expect(blockingOf(stateRequirements(noCi({ priority: { id: 'p3', key: 'p3', label: 'P3 - Medium', color: 'amber', level: 3 } }), status('resolved'), relaxed({ 'enforcement.ci_before_resolve': 'all' })))).toEqual(['the affected configuration item']);
    expect(blockingOf(stateRequirements(ticket({ type: 'request', status: status('in_fulfilment'), statusId: 's-if', cis: [], primaryCiId: null }, 'request'), status('fulfilled'), SETTINGS))).toEqual([]);
    // The banner's remedies: Link asset… and Create CI… (the latter only when the page can open the CMDB).
    const a = nextAction(noCi({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW, { 'link-items': () => {}, 'create-ci': () => {} });
    expect(a.primary).toMatchObject({ key: 'resolve', disabled: true, reason: 'Missing: the affected configuration item' });
    expect(a.remedies.map((r) => [r.key, r.label])).toEqual([['link-items', 'Link asset…'], ['create-ci', 'Create CI…']]);
    expect(nextAction(noCi({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW).remedies.map((r) => r.key)).toEqual(['link-items']);
  });
  it('a request fulfils with a code, notes, a classification, an engineer and no open tasks; a problem resolves with a code, notes, an engineer and no open tasks (no classification, no CI)', () => {
    const req = ticket({ status: status('in_fulfilment'), statusId: 's-if', assigneeId: null, assignee: null, categoryId: null, root: null, cis: [], primaryCiId: null, tasks: [openTask], permissions: { ...ALL, assign: false } }, 'request');
    expect(keysOf(stateRequirements(req, status('fulfilled'), SETTINGS))).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.classification_before_resolve', 'enforcement.assignee_before_resolve', 'enforcement.open_tasks_block_resolve']);
    expect(blockerLine(stateRequirements(req, status('fulfilled'), SETTINGS))).toBe('Missing: classification, an engineer, 1 open task');
    const prb = ticket({ assigneeId: null, assignee: null, categoryId: null, root: null, cis: [], primaryCiId: null, tasks: [openTask], permissions: { ...ALL, assign: false }, problem: problemDetails() }, 'problem');
    expect(keysOf(stateRequirements(prb, status('resolved'), SETTINGS))).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.assignee_before_resolve', 'enforcement.problem_fix_before_resolve', 'enforcement.open_tasks_block_resolve']);
    expect(blockerLine(stateRequirements(prb, status('resolved'), SETTINGS))).toBe('Missing: an engineer, the permanent fix, 1 open task');
    // The fix recorded, or the fix change linked, satisfies rule 25; relaxed, the row goes.
    expect(blockerLine(stateRequirements({ ...prb, problem: problemDetails({ permanentFix: 'Firmware 7.2' }) }, status('resolved'), SETTINGS))).toBe('Missing: an engineer, 1 open task');
    expect(blockerLine(stateRequirements({ ...prb, problem: problemDetails({ fixChangeId: 'chg-9' }) }, status('resolved'), SETTINGS))).toBe('Missing: an engineer, 1 open task');
    expect(blockerLine(stateRequirements(prb, status('resolved'), relaxed({ 'enforcement.problem_fix_before_resolve': false })))).toBe('Missing: an engineer, 1 open task');
    // The banner's remedy opens the problem analysis.
    const a = nextAction({ ...prb, assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, tasks: [] }, ME, SETTINGS, NOW, { 'open-plan': () => {} });
    expect(a.primary).toMatchObject({ key: 'resolve', disabled: true, reason: 'Missing: the permanent fix' });
    expect(a.remedies.map((r) => [r.key, r.label])).toEqual([['open-plan', 'Problem analysis']]);
  });
  it('a change is implemented with its implementation notes standing in for the resolution notes and no open tasks; no code, no classification, no CI, no engineer rule', () => {
    const chg = (over: Partial<TicketDetail> = {}) => ticket({ type: 'change', status: status('implementing'), statusId: 's-impl', approvalStatus: 'approved', assigneeId: null, assignee: null, categoryId: null, root: null, cis: [], primaryCiId: null, tasks: [openTask], change: changeDetails(PLANNED), ...over }, 'change');
    const reqs = stateRequirements(chg(), status('implemented'), SETTINGS);
    expect(keysOf(reqs)).toEqual(['enforcement.change_implementation_notes_required', 'enforcement.open_tasks_block_resolve']);
    // The notes and the actual times are asked by Mark implemented (one form, no resolution code): dialog rows, not greyed.
    expect(reqs.find((r) => r.rule === 'enforcement.change_implementation_notes_required')).toMatchObject({ blocking: false, label: 'implementation notes, the actual start, the actual end' });
    expect(blockerLine(reqs)).toBe('Missing: 1 open task');
    // The record already carries the implementation record: nothing left for the dialog.
    expect(stateRequirements(chg({ tasks: [], change: changeDetails({ ...PLANNED, implementationNotes: 'Patched the cluster', actualStart: hoursAgo(3), actualEnd: hoursAgo(1) }) }), status('implemented'), SETTINGS)).toEqual([]);
    // The notes alone satisfy the resolution-notes rule and leave the two times to the dialog.
    expect(stateRequirements(chg({ tasks: [], change: changeDetails({ ...PLANNED, implementationNotes: 'Patched the cluster' }) }), status('implemented'), SETTINGS).map((r) => [r.rule, r.label])).toEqual([['enforcement.change_implementation_notes_required', 'the actual start, the actual end']]);
    // Relaxed, the notes stand in for the resolution notes as before.
    expect(stateRequirements(chg({ tasks: [], change: changeDetails({ ...PLANNED, implementationNotes: 'Patched the cluster' }) }), status('implemented'), relaxed({ 'enforcement.change_implementation_notes_required': false }))).toEqual([]);
    // Failed is a resolved-category status too: the same rows.
    expect(keysOf(stateRequirements(chg(), status('failed'), SETTINGS))).toEqual(['enforcement.change_implementation_notes_required', 'enforcement.open_tasks_block_resolve']);
    // The banner: Implemented disabled with the task count and the Tasks remedy.
    const a = nextAction(chg({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW, { 'open-tasks': () => {} });
    expect(a.primary).toMatchObject({ key: 'implemented', disabled: true, reason: 'Missing: 1 open task' });
    expect(a.remedies.map((r) => r.label)).toEqual(['Tasks']);
  });

  // ---- Scheduled and Implementing on a change: plans (15) and a window (18) beside the approval (17), in table order
  it('a change needs its plans and a window before Scheduled and Implementing, named before the approval in the table\'s order; the communication plan only when the list says so; a template\'s plans count', () => {
    const approved = (over: Partial<ChangeDetails> = {}) => ticket({ type: 'change', status: status('approved'), statusId: 's-appr', approvalStatus: 'approved', change: changeDetails(over) }, 'change');
    const bare = stateRequirements(approved(), status('scheduled'), SETTINGS);
    expect(keysOf(bare)).toEqual(['enforcement.change_plans_required', 'enforcement.change_window_before_scheduled']);
    expect(blockerLine(bare)).toBe('Missing: the implementation plan, the test plan, the backout plan, the planned start, the planned end');
    // Unapproved as well: the approval row follows the window row.
    expect(keysOf(stateRequirements({ ...approved(), approvalStatus: null }, status('scheduled'), SETTINGS))).toEqual(['enforcement.change_plans_required', 'enforcement.change_window_before_scheduled', 'enforcement.change_approval_before_scheduled']);
    // One plan missing names that plan alone; the window half set names the end alone.
    expect(blockerLine(stateRequirements(approved({ ...PLANNED, backoutPlan: null, scheduledEnd: null }), status('scheduled'), SETTINGS))).toBe('Missing: the backout plan, the planned end');
    expect(stateRequirements(approved(PLANNED), status('scheduled'), SETTINGS)).toEqual([]);
    // The communication plan joins the list when the setting names it; relaxed to an empty list, no plan is asked.
    expect(blockerLine(stateRequirements(approved(PLANNED), status('scheduled'), relaxed({ 'enforcement.change_plans_required': ['implementationPlan', 'testPlan', 'backoutPlan', 'communicationPlan'] })))).toBe('Missing: the communication plan');
    expect(blockerLine(stateRequirements(approved({ scheduledStart: hoursAgo(-20), scheduledEnd: hoursAgo(-22) }), status('scheduled'), relaxed({ 'enforcement.change_plans_required': [] })))).toBeNull();
    expect(blockerLine(stateRequirements(approved(PLANNED && { implementationPlan: 'x', testPlan: 'y', backoutPlan: 'z' }), status('scheduled'), relaxed({ 'enforcement.change_window_before_scheduled': false })))).toBeNull();
    // Implementing reads the same two rows (and the CAB row below).
    expect(keysOf(stateRequirements({ ...approved(), assigneeId: ME.id }, status('implementing'), SETTINGS))).toEqual(['enforcement.change_plans_required', 'enforcement.change_window_before_scheduled']);
    // The banner: Start implementing on a Scheduled change without plans is held, with the Change plan remedy; the menu greys Scheduled on the approved change with the same words.
    const sched = nextAction(ticket({ type: 'change', status: status('scheduled'), statusId: 's-sch', approvalStatus: 'approved', assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, change: changeDetails({ scheduledStart: hoursAgo(-20), scheduledEnd: hoursAgo(-22) }) }, 'change'), ME, SETTINGS, NOW, { 'open-plan': () => {} });
    expect(sched.primary).toMatchObject({ key: 'start-implementing', disabled: true, reason: 'Missing: the implementation plan, the test plan, the backout plan' });
    expect(sched.remedies.map((r) => [r.key, r.label])).toEqual([['open-plan', 'Change plan']]);
    // A customer user is exempt from every per-state rule.
    expect(stateRequirements(approved(), status('scheduled'), SETTINGS, { isCustomer: true })).toEqual([]);
  });

  // ---- Implementing on a change: the CAB's decision (20), high risk by default
  it('a high-risk change needs a CAB meeting and its approval before Implementing; medium risk passes under high_risk, all holds every normal change, a standard change never goes to the CAB', () => {
    const sched = (over: Partial<ChangeDetails> = {}) => ticket({ type: 'change', status: status('scheduled'), statusId: 's-sch', approvalStatus: 'approved', assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, change: changeDetails({ ...PLANNED, riskLevel: 'high', ...over }) }, 'change');
    const meeting = (decision: string) => ({ id: 'cab1', title: 'Weekly CAB', scheduledAt: hoursAgo(-30), status: 'scheduled', decision, notes: null, decidedAt: null });
    expect(blockingOf(stateRequirements(sched(), status('implementing'), SETTINGS))).toEqual(['a CAB meeting']);
    expect(blockingOf(stateRequirements(sched({ cabMeeting: meeting('pending') }), status('implementing'), SETTINGS))).toEqual(["the CAB's decision"]);
    expect(blockingOf(stateRequirements(sched({ cabMeeting: meeting('deferred') }), status('implementing'), SETTINGS))).toEqual(["the CAB's decision"]);
    expect(stateRequirements(sched({ cabMeeting: meeting('approved') }), status('implementing'), SETTINGS)).toEqual([]);
    // The view reads the meeting's decision and the meeting id from the embedded meeting when the row carries no id.
    expect(stateViewOf(sched({ cabMeeting: meeting('approved') }))).toMatchObject({ cabMeetingId: 'cab1', cabDecision: 'approved', riskLevel: 'high' });
    expect(stateRequirements(sched({ riskLevel: 'medium' }), status('implementing'), SETTINGS)).toEqual([]);
    expect(stateRequirements(sched({ riskLevel: null }), status('implementing'), SETTINGS)).toEqual([]);
    expect(blockingOf(stateRequirements(sched({ riskLevel: 'medium' }), status('implementing'), relaxed({ 'enforcement.change_cab_before_implementing': 'all' })))).toEqual(['a CAB meeting']);
    expect(stateRequirements(sched(), status('implementing'), relaxed({ 'enforcement.change_cab_before_implementing': 'none' }))).toEqual([]);
    // A standard change (a template, or typed standard) is pre-approved and never on an agenda.
    expect(stateRequirements(sched({ templateId: 'tpl1' }), status('implementing'), relaxed({ 'enforcement.change_cab_before_implementing': 'all' }))).toEqual([]);
    expect(stateRequirements(sched({ changeType: 'standard' }), status('implementing'), relaxed({ 'enforcement.change_cab_before_implementing': 'all' }))).toEqual([]);
    // Scheduled itself never asks the CAB.
    expect(stateRequirements({ ...sched(), status: status('approved') }, status('scheduled'), SETTINGS)).toEqual([]);
    // The banner holds Start implementing with the reason and the Change plan remedy (the CAB row sits on the change record).
    const a = nextAction(sched(), ME, SETTINGS, NOW, { 'open-plan': () => {} });
    expect(a.primary).toMatchObject({ key: 'start-implementing', disabled: true, reason: 'Missing: a CAB meeting' });
    expect(a.remedies.map((r) => r.label)).toEqual(['Change plan']);
  });

  // ---- Closed on a change: the post-implementation review (22)
  it('closing a change needs the review outcome and notes; a standard change is exempt; high_risk holds high-risk changes alone; closing straight from Implementing needs the implementation record too', () => {
    const review = (over: Partial<ChangeDetails> = {}) => ticket({ type: 'change', status: status('review'), statusId: 's-rev', approvalStatus: 'approved', pending: null, assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, change: changeDetails({ ...PLANNED, riskLevel: 'medium', implementationNotes: 'Done', actualStart: hoursAgo(5), actualEnd: hoursAgo(4), ...over }) }, 'change');
    const closing = (t: TicketDetail, settings = SETTINGS) => stateRequirements(t, status('closed'), settings);
    // Review is a pending-category stage, so Closed from it is a close without a resolve: the record carries the implementation record already, the dialog asks the closure code (not blocking) and the record must carry the review.
    expect(closing(review()).map((r) => [r.rule, r.blocking])).toEqual([['enforcement.close_code_required', false], ['enforcement.change_pir_required', true]]);
    expect(blockerLine(closing(review()))).toBe('Missing: the review outcome, the review notes');
    expect(blockerLine(closing(review({ pirOutcome: 'successful' })))).toBe('Missing: the review notes');
    expect(blockerLine(closing(review({ pirOutcome: 'successful', pirNotes: 'Went to plan' })))).toBeNull();
    expect(blockerLine(closing(review({ templateId: 'tpl1' })))).toBeNull();
    expect(blockerLine(closing(review({ changeType: 'standard' })))).toBeNull();
    expect(blockerLine(closing(review(), relaxed({ 'enforcement.change_pir_required': 'high_risk' })))).toBeNull();
    expect(blockerLine(closing(review({ riskLevel: 'high' }), relaxed({ 'enforcement.change_pir_required': 'high_risk' })))).toBe('Missing: the review outcome, the review notes');
    expect(blockerLine(closing(review(), relaxed({ 'enforcement.change_pir_required': 'none' })))).toBeNull();
    // From a resolved status (Implemented) the implementation record is on the ticket already: the closure code and the review alone.
    expect(closing({ ...review(), status: status('implemented'), statusId: 's-done' }).map((r) => r.rule)).toEqual(['enforcement.close_code_required', 'enforcement.change_pir_required']);
    // Closing straight from Implementing without the record is greyed on the implementation record (the close dialog collects the code alone: implement it first).
    expect(blockerLine(closing({ ...review({ implementationNotes: null, actualStart: null, actualEnd: null }), status: status('implementing'), statusId: 's-impl' }))).toBe('Missing: implementation notes, the actual start, the actual end, the review outcome, the review notes');
    // The banner on the review stage: Close held with the reason and the Change plan remedy.
    const a = nextAction(review(), ME, SETTINGS, NOW, { 'open-plan': () => {} });
    expect(a.state).toBe('change-review');
    expect(a.primary).toMatchObject({ key: 'close', disabled: true, reason: 'Missing: the review outcome, the review notes' });
    expect(a.remedies.map((r) => r.label)).toEqual(['Change plan']);
    expect(nextAction(review({ pirOutcome: 'successful', pirNotes: 'Went to plan' }), ME, SETTINGS, NOW).primary?.disabled).toBeUndefined();
  });

  // ---- a problem's stages: the root cause (23) and the workaround (24)
  it('a problem needs its root cause before Root Cause Identified and Known Error, and a workaround before Known Error; the remedy opens the problem analysis', () => {
    const prb = (over: Partial<ProblemDetails> = {}) => ticket({ status: status('under_investigation'), statusId: 's-ui', assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, problem: problemDetails(over) }, 'problem');
    expect(blockerLine(stateRequirements(prb(), status('root_cause_identified'), SETTINGS))).toBe('Missing: the root cause');
    expect(keysOf(stateRequirements(prb(), status('known_error'), SETTINGS))).toEqual(['enforcement.problem_root_cause_required', 'enforcement.problem_workaround_required']);
    expect(blockerLine(stateRequirements(prb(), status('known_error'), SETTINGS))).toBe('Missing: the root cause, the workaround');
    expect(blockerLine(stateRequirements(prb({ rootCause: 'A firmware fault' }), status('root_cause_identified'), SETTINGS))).toBeNull();
    expect(blockerLine(stateRequirements(prb({ rootCause: 'A firmware fault' }), status('known_error'), SETTINGS))).toBe('Missing: the workaround');
    expect(blockerLine(stateRequirements(prb({ rootCause: 'A firmware fault', workaround: 'Restart the service' }), status('known_error'), SETTINGS))).toBeNull();
    // Blank text never counts.
    expect(blockerLine(stateRequirements(prb({ rootCause: '   ' }), status('root_cause_identified'), SETTINGS))).toBe('Missing: the root cause');
    // Relaxed one at a time.
    expect(blockerLine(stateRequirements(prb(), status('known_error'), relaxed({ 'enforcement.problem_root_cause_required': false })))).toBe('Missing: the workaround');
    expect(blockerLine(stateRequirements(prb(), status('known_error'), relaxed({ 'enforcement.problem_root_cause_required': false, 'enforcement.problem_workaround_required': false })))).toBeNull();
    // Under Investigation itself asks nothing of the record; an incident never reads these rows.
    expect(stateRequirements({ ...prb(), status: status('new') }, status('under_investigation'), SETTINGS)).toEqual([]);
    expect(stateRequirements(ticket(), status('known_error'), SETTINGS)).toEqual([]);
  });
  it('the dialog rules relax: no code row under resolution_code_required = false, no notes row under resolution_notes_required = false (existing notes satisfy it too)', () => {
    expect(keysOf(stateRequirements(ticket(), status('resolved'), relaxed({ 'enforcement.resolution_code_required': false })))).toEqual(['enforcement.resolution_notes_required']);
    expect(keysOf(stateRequirements(ticket(), status('resolved'), relaxed({ 'enforcement.resolution_notes_required': false })))).toEqual(['enforcement.resolution_code_required']);
    expect(keysOf(stateRequirements(ticket({ resolutionNotes: 'Done' }), status('resolved'), SETTINGS))).toEqual(['enforcement.resolution_code_required']);
  });

  // ---- closed and cancelled (staff): a closure code (9, the dialog) and no open tasks (13)
  it('closing asks for a closure code and needs no open tasks; cancelling asks for the code and, under its setting, a reason; the banner holds Close on a resolved ticket with open tasks', () => {
    const res = resolved({ tasks: [openTask] });
    const toClosed = stateRequirements(res, status('closed'), SETTINGS);
    expect(keysOf(toClosed)).toEqual(['enforcement.close_code_required', 'enforcement.open_tasks_block_resolve']);
    expect(toClosed[0]).toMatchObject({ blocking: false, label: 'a closure code' });
    expect(blockerLine(toClosed)).toBe('Missing: 1 open task');
    expect(keysOf(stateRequirements(res, status('cancelled'), SETTINGS))).toEqual(['enforcement.close_code_required']);
    expect(keysOf(stateRequirements(resolved(), status('closed'), relaxed({ 'enforcement.close_code_required': false })))).toEqual([]);
    // Closing an In Progress ticket that was never resolved needs what resolving needs: the code and the notes are the ticket's to carry, so Closed is greyed.
    const working = stateRequirements(ticket({ assigneeId: null, assignee: null, permissions: { ...ALL, assign: false } }), status('closed'), SETTINGS);
    expect(keysOf(working)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.close_code_required', 'enforcement.assignee_before_resolve']);
    expect(blockerLine(working)).toBe('Missing: a resolution code, resolution notes, an engineer');
    const a = nextAction(res, ME, SETTINGS, NOW, { 'open-tasks': () => {} });
    expect(a.primary).toMatchObject({ key: 'close', disabled: true, reason: 'Missing: 1 open task' });
    expect(a.remedies.map((r) => r.key)).toEqual(['open-tasks']);
    expect(nextAction(resolved(), ME, SETTINGS, NOW).primary?.disabled).toBeUndefined();
  });

  // ---- a major incident's close (40): the post-incident review
  it('closing a resolved major incident needs the post-incident review; the banner holds Close with the reason and offers Incident command; review_done, a demoted record, an ordinary incident and the relaxed rule pass', () => {
    const summary = (over: Partial<NonNullable<TicketDetail['major']>> = {}): NonNullable<TicketDetail['major']> => ({ status: 'resolved', declaredAt: hoursAgo(9), resolvedAt: hoursAgo(7), lastUpdateAt: hoursAgo(7), nextUpdateDueAt: null, updateIntervalMinutes: 30, commanderUserId: ME.id, commanderName: 'Me', commanderDefaulted: false, commsLeadUserId: null, bridgeUrl: null, portalBanner: false, pirCompletedAt: null, ...over });
    const major = (over: Partial<NonNullable<TicketDetail['major']>> = {}) => resolved({ isMajor: true, major: summary(over) });
    const closing = (t: TicketDetail, settings = SETTINGS) => stateRequirements(t, status('closed'), settings);
    expect(closing(major()).map((r) => [r.rule, r.blocking])).toEqual([['enforcement.close_code_required', false], ['enforcement.major_review_before_close', true]]);
    expect(blockerLine(closing(major()))).toBe('Missing: the post-incident review');
    expect(blockerLine(closing(major({ status: 'review_done', pirCompletedAt: hoursAgo(1) })))).toBeNull();
    expect(blockerLine(closing(resolved()))).toBeNull();
    expect(blockerLine(closing(major(), relaxed({ 'enforcement.major_review_before_close': false })))).toBeNull();
    // The banner: Close held with the reason, the one remedy opening the Incident command section.
    const a = nextAction(major(), ME, SETTINGS, NOW, { 'open-major': () => {} });
    expect(a.primary).toMatchObject({ key: 'close', disabled: true, reason: 'Missing: the post-incident review' });
    expect(a.remedies.map((r) => [r.key, r.label])).toEqual([['open-major', 'Incident command']]);
    expect(nextAction(major({ status: 'review_done', pirCompletedAt: hoursAgo(1) }), ME, SETTINGS, NOW).primary?.disabled).toBeUndefined();
    // Created with the major flag, the incident carries the commander-by-default chip with Confirm until the panel confirms or changes them.
    const chips = nextAction(ticket({ isMajor: true, major: summary({ status: 'active', resolvedAt: null, nextUpdateDueAt: hoursAgo(-0.5), commanderDefaulted: true }) }), ME, SETTINGS, NOW, { 'confirm-commander': () => {} }).chips;
    expect(chips.find((c) => c.key === 'commander-default')).toMatchObject({ tone: 'info', text: 'Commander: Me (by default; confirm)', action: { label: 'Confirm' } });
    expect(nextAction(ticket({ isMajor: true, major: summary({ status: 'active', resolvedAt: null, commanderDefaulted: false }) }), ME, SETTINGS, NOW).chips.some((c) => c.key === 'commander-default')).toBe(false);
  });

  // ---- the exempt viewer
  it('a customer user is exempt from every per-state rule (the portal keeps its own): Confirm and close on a resolved ticket with open tasks, a reopen with no team', () => {
    const res = resolved({ tasks: [openTask], assignedTeamId: null, team: null, assigneeId: null, assignee: null, permissions: { ...NONE, close: true, reopen: true, comment: true } });
    expect(stateRequirements(res, status('closed'), SETTINGS, CUSTOMER_VIEWER)).toEqual([]);
    expect(stateRequirements(res, status('in_progress'), SETTINGS, CUSTOMER_VIEWER)).toEqual([]);
    expect(nextAction(res, CUSTOMER_VIEWER, SETTINGS, NOW).primary).toMatchObject({ key: 'confirm-close' });
    expect(nextAction(res, CUSTOMER_VIEWER, SETTINGS, NOW).primary?.disabled).toBeUndefined();
  });
});

describe('the composer vocabulary (waitChoicesFor)', () => {
  it('on a working ticket: Reply and Reply and wait for the customer (then → pending_customer)', () => {
    expect(waitChoicesFor(ticket())).toEqual([{ key: 'reply', label: 'Reply' }, { key: 'wait', label: 'Reply and wait for the customer', statusId: 's-pc' }]);
  });
  it('on a ticket waiting on the customer: Reply (keep waiting) sends no then; Reply and resume names the working status and is posted as a move', () => {
    expect(waitChoicesFor(pendingCustomer())).toEqual([{ key: 'reply', label: 'Reply (keep waiting)' }, { key: 'resume', label: 'Reply and resume', statusId: 's-ip', resume: true }]);
    expect(waitChoicesFor(pendingCustomer({ type: 'request' }))[1]?.statusId).toBe('s-if');
  });
  it('on an ended ticket, or a pending stage that is not a wait: Reply alone', () => {
    expect(waitChoicesFor(resolved())).toEqual([{ key: 'reply', label: 'Reply' }]);
    expect(waitChoicesFor(ticket({ status: status('review') }, 'change'))).toEqual([{ key: 'reply', label: 'Reply' }]);
  });
});

describe('stateRequirements (round 1: the rules the lifecycle settings already carry, none blocking)', () => {
  it('a customer wait needs a reason under the default; a supplier wait does not; always holds every wait; never holds none', () => {
    expect(stateRequirements(ticket(), status('pending_customer'), SETTINGS)).toEqual([{ key: 'pending-reason', label: 'a reason for the wait', blocking: false }]);
    expect(stateRequirements(ticket(), status('pending_vendor'), SETTINGS)).toEqual([]);
    const always = { ...SETTINGS, lifecycle: { ...SETTINGS.lifecycle, pendingReasonRequired: 'always' as const } };
    expect(stateRequirements(ticket(), status('pending_vendor'), always).map((r) => r.key)).toEqual(['pending-reason']);
    expect(stateRequirements(ticket(), status('on_hold'), always).map((r) => r.key)).toEqual(['pending-reason']);
    const never = { ...SETTINGS, lifecycle: { ...SETTINGS.lifecycle, pendingReasonRequired: 'never' as const } };
    expect(stateRequirements(ticket(), status('pending_customer'), never)).toEqual([]);
  });
  it('resolving asks for the code and the notes (the dialog rules); cancelling asks for the closure code, and a reason only under its setting; reopening asks for a reason under its setting; a stage that is not a wait asks nothing', () => {
    expect(stateRequirements(ticket(), status('resolved'), SETTINGS).map((r) => r.key)).toEqual(['enforcement.resolution_code_required', 'enforcement.resolution_notes_required']);
    expect(stateRequirements(ticket(), status('cancelled'), SETTINGS).map((r) => r.key)).toEqual(['enforcement.close_code_required']);
    const strict = { ...SETTINGS, lifecycle: { ...SETTINGS.lifecycle, cancelCommentRequired: true, reopenCommentRequired: true } };
    expect(stateRequirements(ticket(), status('cancelled'), strict).map((r) => r.key)).toEqual(['enforcement.close_code_required', 'cancel-comment']);
    expect(stateRequirements(resolved(), status('in_progress'), strict).map((r) => r.key)).toEqual(['reopen-comment']);
    expect(stateRequirements(resolved(), status('in_progress'), SETTINGS)).toEqual([]);
    expect(stateRequirements(ticket({}, 'change'), status('review'), strict)).toEqual([]);
    expect(stateRequirements(ticket(), status('awaiting_approval'), SETTINGS).map((r) => r.key)).toEqual(['approval-purpose']);
    expect(stateRequirements(ticket(), status('resolved'), SETTINGS).every((r) => !r.blocking)).toBe(true);
  });
});

describe('settings and the auto-close date', () => {
  it('reads the public settings with the shipped defaults as fallbacks', () => {
    const s = nextActionSettingsOf(undefined, SETTINGS.lifecycle);
    // The shipped rejection-note rule is `all` (staff too); a written `portal` or `none` is read as such.
    expect(s).toMatchObject({ autoCloseDays: 5, rejectionNoteRequired: 'all', defaultDueDays: 3 });
    expect(nextActionSettingsOf({ 'tickets.auto_close_days': '7', 'approvals.rejection_note_required': 'portal', 'approvals.default_due_days': 0 }, SETTINGS.lifecycle)).toMatchObject({ autoCloseDays: 7, rejectionNoteRequired: 'portal', defaultDueDays: 0 });
    expect(nextActionSettingsOf({ 'approvals.rejection_note_required': 'Strict' }, SETTINGS.lifecycle).rejectionNoteRequired).toBe('all');
  });
  it('autoCloseAt adds the days to the resolution time; null without a resolution or with the job off', () => {
    expect(autoCloseAt('2025-12-01T10:00:00.000Z', { autoCloseDays: 5 })).toBe('2025-12-06T10:00:00.000Z');
    expect(autoCloseAt(null, { autoCloseDays: 5 })).toBeNull();
    expect(autoCloseAt('2025-12-01T10:00:00.000Z', { autoCloseDays: 0 })).toBeNull();
  });
});

describe('the status menu (statusChoicesFor)', () => {
  it('a working ticket offers the moves the profile allows, never Awaiting Approval', () => {
    const keys = statusChoicesFor(ticket(), SETTINGS.lifecycle, ME).map((s) => s.key);
    expect(keys).toContain('pending_customer');
    expect(keys).toContain('resolved');
    expect(keys).not.toContain('awaiting_approval');
    expect(keys).not.toContain('in_progress');
  });

  it('while an approval is pending the menu offers End only: the desk cannot take the ticket back to work and leave the steps pending', () => {
    const t = ticket({ statusId: 's-aa', status: status('awaiting_approval'), approvalStatus: 'pending', pending: { reason: 'Approve the restart', waitingOn: 'customer', waitingOnLabel: 'the customer', expectedAt: null, reference: null, reasonVisible: true, setBy: null, setAt: hoursAgo(1), slaPausedSince: hoursAgo(1) } });
    const cats = statusChoicesFor(t, SETTINGS.lifecycle, ME).map((s) => s.category);
    expect(cats.length).toBeGreaterThan(0);
    expect(cats.every((c) => c === 'resolved' || c === 'closed' || c === 'cancelled')).toBe(true);
    // The same under the standard profile, which would otherwise allow every category.
    const standard = statusChoicesFor(t, { transitionRules: 'standard' }, ME).map((s) => s.category);
    expect(standard.every((c) => c === 'resolved' || c === 'closed' || c === 'cancelled')).toBe(true);
    // A viewer who may only resolve sees the same End group.
    expect(statusChoicesFor(t, SETTINGS.lifecycle, { isCustomer: false }).map((s) => s.key)).toEqual(statusChoicesFor(ticket({ statusId: 's-aa', status: status('awaiting_approval'), approvalStatus: 'pending', permissions: { ...NONE, resolve: true } }), SETTINGS.lifecycle, ME).map((s) => s.key));
  });
});

describe('the Details group (needsTriage)', () => {
  it('opens on a new ticket, an unclassified one and one classified to an area only', () => {
    expect(needsTriage(ticket())).toBe(false);
    expect(needsTriage(ticket({ statusId: 's-new', status: status('new') }))).toBe(true);
    expect(needsTriage(ticket({ categoryId: null, subcategoryId: null, category: null, root: null, pathLabel: null }))).toBe(true);
    // The portal's "Not sure" stores the area id: the API's root is then the category itself.
    expect(needsTriage(ticket({ categoryId: 'root', subcategoryId: null, category: { id: 'root', key: 'root', label: 'Managed Hosting', color: null }, root: { id: 'root', label: 'Managed Hosting' }, categoryIsArea: false, pathLabel: 'Managed Hosting' }))).toBe(true);
  });
});
