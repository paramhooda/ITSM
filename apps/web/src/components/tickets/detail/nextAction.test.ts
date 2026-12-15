import { describe, it, expect } from 'vitest';
import { nextAction, nextActionSettingsOf, autoCloseAt, stateRequirements, waitChoicesFor, currentApproval, approverLabel, statusChoicesFor, needsTriage, type NextActionSettings } from './nextAction';
import type { Approval, OptionLabel, SlaMetricSummary, TicketDetail, TicketPermissions, TicketType } from '../types';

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
    status: status('in_progress'), priority: { id: 'p2', key: 'p2', label: 'P2 - High', color: 'orange', level: 2 }, impact: null, urgency: null, category: { id: 'cat', key: 'cat', label: 'Server Incident', color: null }, subcategory: null, root: { id: 'root', label: 'Managed Hosting' }, pathLabel: 'Managed Hosting › Server Incident › 503', source: null, securitySeverity: null, resolutionCode: null, closureCode: null,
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
    const a = nextAction(change('scheduled', { approvalStatus: 'approved', change: { changeType: 'normal', riskId: null, riskAssessment: null, impactAssessment: null, justification: null, implementationPlan: null, testPlan: null, backoutPlan: null, communicationPlan: null, scheduledStart: hoursAgo(-20), scheduledEnd: hoursAgo(-22), actualStart: null, actualEnd: null, downtimeExpectedMinutes: null, cabNotes: null, implementationNotes: null, pirNotes: null, pirOutcome: null, reviewedAt: null } }), ME, SETTINGS, NOW);
    expect(a.state).toBe('change-scheduled');
    expect(a.headline).toMatch(/^Scheduled for .+ – .+\.$/);
    expect(keys(a)).toEqual({ primary: 'Start implementing', secondary: ['Put on hold…'] });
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
    const a = nextAction(ticket({ isMajor: true, assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' }, major: { status: 'active', declaredAt: hoursAgo(3), resolvedAt: null, lastUpdateAt: hoursAgo(0.5), nextUpdateDueAt: hoursAgo(-0.2), updateIntervalMinutes: 30, commanderUserId: ME.id, commsLeadUserId: null, bridgeUrl: null, portalBanner: true, pirCompletedAt: null } }), ME, SETTINGS, NOW, { 'post-update': () => {} });
    expect(a.state).toBe('major');
    expect(a.tone).toBe('bad');
    expect(a.headline).toBe('Major incident · next update due in 12m.');
    expect(keys(a)).toEqual({ primary: 'Post update', secondary: ['Resolve'] });
    const chip = a.chips.find((c) => c.key === 'major');
    expect(chip?.action?.to).toBeUndefined();
    expect(chip?.action?.label).toBe('Incident command');
  });
  it('an overdue update says by how much', () => {
    const a = nextAction(ticket({ isMajor: true, major: { status: 'active', declaredAt: hoursAgo(3), resolvedAt: null, lastUpdateAt: hoursAgo(1), nextUpdateDueAt: hoursAgo(0.25), updateIntervalMinutes: 30, commanderUserId: null, commsLeadUserId: null, bridgeUrl: null, portalBanner: true, pirCompletedAt: null } }), ME, SETTINGS, NOW);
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
  it('a handler keyed to the action is attached to the button; the blockers are empty in round 1', () => {
    const resolve = () => {};
    const a = nextAction(ticket({ assigneeId: ME.id, assignee: { id: ME.id, name: 'Me' } }), ME, SETTINGS, NOW, { resolve });
    expect(a.primary?.onClick).toBe(resolve);
    expect(a.primary?.disabled).toBeUndefined();
    expect(a.blockers).toEqual([]);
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
  it('resolving asks for notes; cancelling and reopening ask for a reason only under their settings; a stage that is not a wait asks nothing', () => {
    expect(stateRequirements(ticket(), status('resolved'), SETTINGS).map((r) => r.key)).toEqual(['resolution-notes']);
    expect(stateRequirements(ticket(), status('cancelled'), SETTINGS)).toEqual([]);
    const strict = { ...SETTINGS, lifecycle: { ...SETTINGS.lifecycle, cancelCommentRequired: true, reopenCommentRequired: true } };
    expect(stateRequirements(ticket(), status('cancelled'), strict).map((r) => r.key)).toEqual(['cancel-comment']);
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
    expect(needsTriage(ticket({ categoryId: 'root', subcategoryId: null, category: { id: 'root', key: 'root', label: 'Managed Hosting', color: null }, root: { id: 'root', label: 'Managed Hosting' }, pathLabel: 'Managed Hosting' }))).toBe(true);
  });
});
