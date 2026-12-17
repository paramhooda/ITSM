import { describe, it, expect } from 'vitest';
import { catalogItemAttention, ciAttention, teamAttention, ticketAttention } from './attention';
import type { OptionLabel, SlaMetricSummary, TicketDetail, TicketPermissions } from '@/components/tickets/types';

/** The ticket rules that changed with the state banner: the awaiting-customer flag from the first minute, its suppression inside the banner, the low rating. */

const NOW = new Date('2025-12-07T12:00:00Z').getTime();
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const PERMS: TicketPermissions = { update: true, assign: true, resolve: true, close: true, reopen: true, cancel: true, comment: true, workNote: true, time: true, scope: true, escalate: true, problem: true, change: true, assessRisk: true, approve: true, tasks: true, links: true, watch: true, major: true };
const st = (key: string, category: string, wait = false): OptionLabel => ({ id: `s-${key}`, key, label: key, color: null, category, pausesSla: wait, wait });
const sla = (metric: string, label: string, over: Partial<SlaMetricSummary> = {}): SlaMetricSummary => ({ id: `sla-${metric}`, metric, label, state: 'running', policyId: 'pol', targetMinutes: 480, warnPct: 75, calendarTime: false, startedAt: hoursAgo(10), dueAt: hoursAgo(-6), pausedAt: null, pausedMinutes: 0, elapsedMinutes: 240, remainingMinutes: 240, pctConsumed: 50, breached: false, warned: false, completedAt: null, breachedAt: null, dayMinutes: 540, targetText: '8 bh', ...over });

function ticket(over: Partial<TicketDetail> = {}): TicketDetail {
  return {
    id: 't1', number: 'INC-001306', type: 'incident', typeLabel: 'Incident', customerId: 'c1', siteId: null, contractId: null, serviceId: null, title: 'Mailbox not syncing', description: null, categoryId: null, subcategoryId: null, priorityId: null, impactId: null, urgencyId: null,
    statusId: 's-in_progress', sourceId: null, domain: 'general', assignedTeamId: 'team1', assigneeId: 'deepak', requesterUserId: null, requesterContactId: 'ct1', primaryCiId: null, primaryAssetId: null, scopeStatus: 'in_scope', scopeContractId: null, scopeNote: null, scopeClassifiedBy: null, scopeClassifiedAt: null, slaPolicyId: null, catalogItemId: null, formData: {}, parentTicketId: null, securitySeverityId: null,
    resolutionNotes: null, approvalStatus: null, firstResponseAt: null, acknowledgedAt: null, restoredAt: null, resolvedAt: null, closedAt: null, dueAt: null, reopenCount: 0, escalationLevel: 0, isMajor: false, tags: [], createdAt: hoursAgo(48), updatedAt: hoursAgo(1), lastActivityAt: hoursAgo(1),
    status: st('in_progress', 'open'), priority: null, impact: null, urgency: null, category: null, subcategory: null, root: null, categoryIsArea: false, pathLabel: null, source: null, securitySeverity: null, resolutionCode: null, closureCode: null, customer: null, site: null, service: null, contract: null, scopeContract: null, scopeClassifiedByUser: null,
    assignee: { id: 'deepak', name: 'Deepak Verma' }, team: null, requester: null, requesterContact: { id: 'ct1', name: 'Asha Rao', email: null, phone: '+91 98765 43210' }, createdByUser: null, catalogItem: null, parent: null, slaPolicy: null, slas: [sla('resolution', 'Resolution')], sla: null,
    watchers: [], isWatching: false, cis: [], assets: [], links: [], tasks: [], approvals: [], problem: null, change: null, escalations: [], statuses: [], permissions: PERMS, pending: null, survey: null,
    ...over,
  };
}

const waiting = () => ticket({ status: st('pending_customer', 'pending', true), statusId: 's-pending_customer', pending: { reason: 'Please confirm', waitingOn: 'customer', waitingOnLabel: 'Waiting on the customer', expectedAt: null, reference: null, reasonVisible: true, setBy: { id: 'deepak', name: 'Deepak Verma' }, setAt: hoursAgo(0.5), slaPausedSince: hoursAgo(0.5) }, slas: [sla('resolution', 'Resolution', { state: 'paused', pausedAt: hoursAgo(0.5) })] });

describe('ticketAttention: waiting on the customer', () => {
  it('fires from the first minute of the wait (no two-day threshold), timed from the pending block, with Nudge', () => {
    const nudge = () => {};
    const items = ticketAttention(waiting(), NOW, { onNudge: nudge });
    const chip = items.find((i) => i.key === 'awaiting-customer');
    expect(chip?.text).toBe('Awaiting customer for 30m');
    expect(chip?.action).toEqual({ label: 'Nudge customer', onClick: nudge });
    // The stale rule is not applied while the ticket waits on the customer.
    expect(items.map((i) => i.key)).not.toContain('stale');
  });
  it('is suppressed inside the banner, which says it itself; so are the unassigned and approval-pending flags', () => {
    const items = ticketAttention(waiting(), NOW, {}, { inBanner: true });
    expect(items.map((i) => i.key)).not.toContain('awaiting-customer');
    const unassigned = ticketAttention(ticket({ assigneeId: null, assignee: null, approvalStatus: 'pending' }), NOW, {});
    expect(unassigned.map((i) => i.key)).toEqual(expect.arrayContaining(['unassigned', 'approval']));
    const inBanner = ticketAttention(ticket({ assigneeId: null, assignee: null, approvalStatus: 'pending' }), NOW, {}, { inBanner: true });
    expect(inBanner.map((i) => i.key)).not.toContain('unassigned');
    expect(inBanner.map((i) => i.key)).not.toContain('approval');
  });
  it('the stale rule stays: three days without activity on a working ticket', () => {
    const items = ticketAttention(ticket({ lastActivityAt: hoursAgo(80) }), NOW);
    expect(items.find((i) => i.key === 'stale')?.text).toBe('No activity for 3d 8h');
  });
});

describe('ticketAttention: the low rating', () => {
  const rated = (rating: number) => ({ id: 'sv', ticketId: 't1', status: 'answered' as const, question: 'How did we do?', commentPrompt: null, rating, comment: null, answeredAt: hoursAgo(2), answeredBy: { name: 'Asha Rao' }, channel: 'email' as const, requestedAt: hoursAgo(7), expiresAt: hoursAgo(-100), trigger: 'resolved' as const, sendCount: 1, canAnswer: false });
  const resolved = (rating: number, phone: string | null = '+91 98765 43210') => ticket({ status: st('resolved', 'resolved'), statusId: 's-resolved', resolvedAt: hoursAgo(7), survey: rated(rating), requesterContact: { id: 'ct1', name: 'Asha Rao', email: null, phone } });
  it('a 1/5 or 2/5 on an ended ticket is a bad flag with Call the requester when a phone exists', () => {
    const items = ticketAttention(resolved(1), NOW);
    expect(items).toEqual([{ key: 'low-rating', tone: 'bad', text: 'Rated 1/5 by Asha Rao', action: { label: 'Call the requester', href: 'tel:+91 98765 43210' } }]);
    expect(ticketAttention(resolved(2, null), NOW)[0]?.action).toBeUndefined();
  });
  it('a 3/5 or better is not a flag, and an ended ticket has nothing else', () => {
    expect(ticketAttention(resolved(3), NOW)).toEqual([]);
    expect(ticketAttention(resolved(5), NOW)).toEqual([]);
  });
  it('the rating flag is also carried by a reopened working ticket', () => {
    const items = ticketAttention(ticket({ survey: rated(1) }), NOW);
    expect(items.map((i) => i.key)).toContain('low-rating');
  });
});

describe('the configuration twins: the record says what the Overview counts', () => {
  it('an active team without a manager reads "No manager" with Edit (a link or a handler); a manager, or an inactive team, is quiet', () => {
    expect(teamAttention({ isActive: true, managerUserId: null }, { editTo: '/admin/teams?edit=t1' })).toEqual([{ key: 'no-manager', tone: 'warn', text: 'No manager', action: { label: 'Edit', to: '/admin/teams?edit=t1' } }]);
    const onEdit = () => {};
    expect(teamAttention({ isActive: true, manager: null }, { onEdit })[0]?.action).toEqual({ label: 'Edit', onClick: onEdit });
    expect(teamAttention({ isActive: true, manager: { id: 'u1' } })).toEqual([]);
    expect(teamAttention({ isActive: false, managerUserId: null })).toEqual([]);
  });
  it('an active catalog item without a fulfilment team or a ticket category reads one chip per gap, each with Edit; an inactive item is quiet', () => {
    const onEdit = () => {};
    expect(catalogItemAttention({ isActive: true, teamId: null, ticketCategoryId: null }, { onEdit }).map((i) => [i.key, i.tone, i.text, i.action?.label])).toEqual([
      ['no-team', 'warn', 'No fulfilment team', 'Edit'],
      ['no-category', 'warn', 'No ticket category', 'Edit'],
    ]);
    expect(catalogItemAttention({ isActive: true, teamId: 'team1', ticketCategoryId: 'cat1' })).toEqual([]);
    expect(catalogItemAttention({ isActive: false, teamId: null, ticketCategoryId: null })).toEqual([]);
  });
  it('a configuration item without an owner: a hand-made one warns (the rule refuses it), a discovered one is noted (the rule exempts it), a retired one is past owning', () => {
    const base = { status: 'active', environment: 'production', relationshipCount: 1, openTickets: [] };
    expect(ciAttention({ ...base, ownerTeamId: null }, NOW).map((i) => [i.key, i.tone, i.text])).toEqual([['no-owner', 'warn', 'No owner team']]);
    expect(ciAttention({ ...base, ownerTeamId: null, discoverySource: 'nmap', lastSeenAt: hoursAgo(1) }, NOW).map((i) => [i.key, i.tone, i.text])).toEqual([['no-owner', 'info', 'No owner team (discovered; set one)']]);
    expect(ciAttention({ ...base, status: 'retired', ownerTeamId: null }, NOW).some((i) => i.key === 'no-owner')).toBe(false);
    expect(ciAttention({ ...base, ownerTeamId: 'team1' }, NOW)).toEqual([]);
  });
});
