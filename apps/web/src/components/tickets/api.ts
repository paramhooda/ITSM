import { get, post, put, patch, del } from '@/api/client';
import type { TicketDetail, TicketListRow, TicketStats, TimelineEntry, SimilarTicket, SavedView, TimeEntry, Task, Approval, SlaMetricSummary, ProblemDetails, ChangeDetails, MyApproval, MajorDetail, MajorUpdate, MajorList, PendingBody, WaitingOn, RequestApprovalBody } from './types';

/**
 * `POST /tickets/scope-preview`: the scope classification the ticket would get, and what the two onboarding guards would do
 * (`customer_live_before_tickets`, `customer_contract_before_tickets`) in outcomes and in sentences, so the form explains the
 * customer's state before Create with the same words the API refuses or flags with.
 */
export interface ScopePreview {
  status: string;
  reason: string;
  contract: { id: string; number: string; name: string; slaPolicyName: string | null } | null;
  customerLive: boolean;
  customerStatusKey: string | null;
  customerActive: boolean;
  /** When the only covering contract starts (YYYY-MM-DD), null when none or already in term. */
  contractStartsOn: string | null;
  guards: { live: { value: 'none' | 'portal' | 'all'; outcome: 'ok' | 'flag' | 'refuse' }; contract: { value: 'none' | 'warn' | 'refuse'; outcome: 'ok' | 'flag' | 'refuse'; startsOn: string | null } };
  /** Sentences without a trailing full stop, in the order the guards run. */
  explanations: string[];
}

/**
 * The status endpoint's body: a wait needs `pendingReason` (and `waitingOn` for On Hold); a cancel or a staff reopen
 * needs `comment`; a change's Mark implemented or Failed gives the implementation record with the move
 * (`implementationNotes`, `actualStart`, `actualEnd`, under `enforcement.change_implementation_notes_required`).
 */
export type StatusBody = { statusId: string; comment?: string | null; resolutionCodeId?: string | null; resolutionNotes?: string | null; closureCodeId?: string | null; implementationNotes?: string | null; actualStart?: string | null; actualEnd?: string | null } | PendingBody;
/** A decision on an approval step: `onBehalf` is the explicit act of a right holder who is not the addressee (`enforcement.approve_on_behalf_note_required`). */
export interface DecideBody {
  decision: 'approved' | 'rejected';
  comment?: string | null;
  onBehalf?: boolean;
}
/** A comment, optionally followed by a status move with the comment as the reason (reply and wait). */
export interface CommentBody {
  kind: 'comment' | 'work_note';
  body: string;
  minutesSpent?: number | null;
  then?: { statusId: string; expectedAt?: string | null; pendingReference?: string | null; waitingOn?: WaitingOn | null } | null;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** Query keys: ['tickets', ...] so mutations can invalidate the module. */
export const qk = {
  list: (params: Record<string, unknown>) => ['tickets', 'list', params] as const,
  stats: (params: Record<string, unknown>) => ['tickets', 'stats', params] as const,
  detail: (id: string) => ['tickets', id] as const,
  timeline: (id: string) => ['tickets', id, 'timeline'] as const,
  time: (id: string) => ['tickets', id, 'time'] as const,
  similar: (id: string) => ['tickets', id, 'similar'] as const,
  approvals: (id: string) => ['tickets', id, 'approvals'] as const,
  views: ['tickets', 'saved-views'] as const,
  mine: ['approvals', 'mine'] as const,
  major: (id: string) => ['tickets', id, 'major'] as const,
  majorList: (params: Record<string, unknown>) => ['major-incidents', params] as const,
};

/** Accepts `{ items }` or a bare array from cross-module endpoints. */
export const itemsOf = <T>(d: unknown): T[] => (Array.isArray(d) ? (d as T[]) : ((d as { items?: T[] } | undefined)?.items ?? []));

export interface AssignmentPreview {
  teamId: string | null;
  teamName: string | null;
  teamKey: string | null;
  source: 'rule' | 'service' | 'contract' | 'fallback' | 'none';
  ruleName: string | null;
  fallbackTeamKey: string | null;
}

export const ticketsApi = {
  list: (params: Record<string, unknown>) => get<Paginated<TicketListRow>>('/tickets', params),
  stats: (params: Record<string, unknown>) => get<TicketStats>('/tickets/stats', params),
  get: (id: string) => get<TicketDetail>(`/tickets/${id}`),
  create: (body: Record<string, unknown>) => post<TicketDetail>('/tickets', body),
  update: (id: string, body: Record<string, unknown>) => patch<TicketDetail>(`/tickets/${id}`, body),
  status: (id: string, body: StatusBody) => post<TicketDetail>(`/tickets/${id}/status`, body),
  resolve: (id: string, body: Record<string, unknown>) => post<TicketDetail>(`/tickets/${id}/resolve`, body),
  close: (id: string, body: Record<string, unknown> = {}) => post<TicketDetail>(`/tickets/${id}/close`, body),
  reopen: (id: string, body: Record<string, unknown> = {}) => post<TicketDetail>(`/tickets/${id}/reopen`, body),
  cancel: (id: string, body: Record<string, unknown> = {}) => post<TicketDetail>(`/tickets/${id}/cancel`, body),
  assign: (id: string, body: Record<string, unknown>) => post<TicketDetail>(`/tickets/${id}/assign`, body),
  escalate: (id: string, body: Record<string, unknown>) => post<TicketDetail>(`/tickets/${id}/escalate`, body),
  scope: (id: string, body: Record<string, unknown>) => post<TicketDetail>(`/tickets/${id}/scope`, body),
  /** What the routing would decide for the ticket being typed (the Team field's suggestion): the team, how it was chosen and the rule's name. */
  assignmentPreview: (body: Record<string, unknown>) => post<AssignmentPreview>('/tickets/assignment-preview', body),
  scopePreview: (body: Record<string, unknown>) => post<ScopePreview>('/tickets/scope-preview', body),
  timeline: (id: string) => get<{ items: TimelineEntry[] }>(`/tickets/${id}/timeline`),
  comment: (id: string, body: CommentBody) => post(`/tickets/${id}/comments`, body),
  slas: (id: string) => get<{ items: SlaMetricSummary[] }>(`/tickets/${id}/slas`),
  similar: (id: string) => get<{ items: SimilarTicket[] }>(`/tickets/${id}/similar`),
  lookup: (q: string, customerId?: string | null, excludeId?: string | null) => get<{ items: { id: string; number: string; title: string; type: string; status: { label: string; color: string | null } | null }[] }>('/tickets/lookup', { q, customerId: customerId ?? undefined, excludeId: excludeId ?? undefined }),
  addLink: (id: string, body: Record<string, unknown>) => post<TicketDetail>(`/tickets/${id}/links`, body),
  removeLink: (id: string, linkId: string) => del<TicketDetail>(`/tickets/${id}/links/${linkId}`),
  setCis: (id: string, ids: string[]) => put(`/tickets/${id}/cis`, { ids }),
  setAssets: (id: string, ids: string[]) => put(`/tickets/${id}/assets`, { ids }),
  tasks: (id: string) => get<{ items: Task[] }>(`/tickets/${id}/tasks`),
  addTask: (id: string, body: Record<string, unknown>) => post<Task>(`/tickets/${id}/tasks`, body),
  updateTask: (id: string, taskId: string, body: Record<string, unknown>) => patch<Task>(`/tickets/${id}/tasks/${taskId}`, body),
  deleteTask: (id: string, taskId: string) => del(`/tickets/${id}/tasks/${taskId}`),
  time: (id: string) => get<{ items: TimeEntry[]; totalMinutes: number; billableMinutes: number }>(`/tickets/${id}/time`),
  addTime: (id: string, body: Record<string, unknown>) => post<TimeEntry>(`/tickets/${id}/time`, body),
  deleteTime: (id: string, entryId: string) => del(`/tickets/${id}/time/${entryId}`),
  watch: (id: string, userId?: string) => post(`/tickets/${id}/watchers`, userId ? { userId } : {}),
  unwatch: (id: string, userId?: string) => del(`/tickets/${id}/watchers${userId ? `/${userId}` : ''}`),
  approvals: (id: string) => get<{ items: Approval[]; approvalStatus: string | null }>(`/tickets/${id}/approvals`),
  /** Pending approval steps addressed to the signed-in user (by user, role or team). */
  myApprovals: () => get<{ items: MyApproval[]; total: number }>('/approvals/mine'),
  decide: (id: string, approvalId: string, body: DecideBody) => post<{ items: Approval[]; approvalStatus: string | null }>(`/tickets/${id}/approvals/${approvalId}/decide`, body),
  /** Asks for an approval on any open ticket: a workflow, or an approver (the organisation, a person, a role, a team), with the purpose and a due date. */
  requestApproval: (id: string, body: RequestApprovalBody = {}) => post<{ items: Approval[]; ticket: TicketDetail }>(`/tickets/${id}/request-approval`, body),
  /** Withdraws the pending request (the steps are cancelled, the approvers told, the ticket resumes); the reason is posted as a work note. */
  withdrawApproval: (id: string, body: { reason?: string | null } = {}) => post<{ items: Approval[]; approvalStatus: string | null }>(`/tickets/${id}/approvals/withdraw`, body),
  /** Reminds the approvers of the pending step now (the hourly job reminds once by itself). */
  remindApproval: (id: string) => post<{ reminded: number; items: Approval[] }>(`/tickets/${id}/approvals/remind`, {}),
  problem: (id: string, body: Record<string, unknown>) => patch<ProblemDetails>(`/tickets/${id}/problem`, body),
  change: (id: string, body: Record<string, unknown>) => patch<ChangeDetails>(`/tickets/${id}/change`, body),
  bulk: (body: Record<string, unknown>) => post<{ succeeded: number; failed: number; results: { id: string; ok: boolean; error?: string }[] }>('/tickets/bulk', body),
  // Major incidents
  major: (id: string) => get<MajorDetail>(`/tickets/${id}/major`),
  declareMajor: (id: string, body: Record<string, unknown> = {}) => post<MajorDetail>(`/tickets/${id}/major/declare`, body),
  demoteMajor: (id: string, body: Record<string, unknown> = {}) => post<MajorDetail>(`/tickets/${id}/major/demote`, body),
  updateMajor: (id: string, body: Record<string, unknown>) => patch<MajorDetail>(`/tickets/${id}/major`, body),
  postMajorUpdate: (id: string, body: Record<string, unknown>) => post<MajorUpdate>(`/tickets/${id}/major/updates`, body),
  addMajorChild: (id: string, body: { ticketId?: string; number?: string }) => post<MajorDetail>(`/tickets/${id}/major/children`, body),
  majorList: (params: Record<string, unknown>) => get<MajorList>('/major-incidents', params),
  views: () => get<{ items: SavedView[] }>('/saved-views', { entity: 'ticket' }),
  createView: (body: Record<string, unknown>) => post<SavedView>('/saved-views', body),
  updateView: (id: string, body: Record<string, unknown>) => patch<SavedView>(`/saved-views/${id}`, body),
  deleteView: (id: string) => del(`/saved-views/${id}`),
};
