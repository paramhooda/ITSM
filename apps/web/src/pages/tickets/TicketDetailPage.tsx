import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, Flame, AlertTriangle, Ban, Eye, EyeOff, UserPlus, Pencil, Lock, ArrowUpRight, Sparkles, Undo2, BellRing, Bug, Send, ClipboardCheck, Timer } from 'lucide-react';
import { Button, Badge, LoadingBlock, ErrorBlock, Textarea, Select, Dialog, Field } from '@/components/ui';
import { Menu, type MenuItem } from '@/components/Menu';
import { RecordLayout, RecordHeader, ActivityStream, ProseText, fromTimeline, openRailGroup } from '@/components/record';
import { useUiStore } from '@/stores/ui';
import { useAuthStore } from '@/stores/auth';
import { useLookups, useEngineers, useLifecycleSettings } from '@/hooks/useLookups';
import { fmtDateTime, fmtDuration } from '@/lib/format';
import { cn } from '@/lib/utils';
import { targetText } from '@/components/sla/TargetText';
import { get } from '@/api/client';
import { ticketsApi, qk, type StatusBody } from '@/components/tickets/api';
import { TypeBadge } from '@/components/tickets/TicketStatusBadge';
import { PriorityBadge } from '@/components/tickets/PriorityBadge';
import { CatalogFormValues } from '@/components/tickets/CatalogForm';
import { AttachmentsSection } from '@/components/tickets/AttachmentsSection';
import { attachmentsQueryKey, commentWithAttachments } from '@/components/attachments/upload';
import type { ComposerHandle, ComposerInput } from '@/components/tickets/Composer';
import { ResolveDialog, CommentDialog, ScopeDialog, changeEndingBody, type ResolveInput } from '@/components/tickets/detail/ActionDialogs';
import { PendingDialog, type PendingTarget } from '@/components/tickets/detail/PendingDialog';
import { TicketStateBanner, headerActions } from '@/components/tickets/detail/TicketStateBanner';
import { StatusMenu, type StatusPick } from '@/components/tickets/detail/StatusMenu';
import { RequestApprovalDialog } from '@/components/tickets/detail/RequestApprovalDialog';
import { TicketPropertyGroups } from '@/components/tickets/detail/TicketRail';
import { nextAction, nextActionSettingsOf, waitChoicesFor, currentApproval, stateRequirements, statusFor, WORKING_KEY, type ActionKey, type NextActionHandlers } from '@/components/tickets/detail/nextAction';
import { fulfilmentWords } from '@/components/tickets/FulfilmentLine';
import { TriageChips } from '@/components/ai/TriageChips';
import { aiApi, aiQk } from '@/components/ai/api';
import { surveysApi } from '@/components/surveys/api';
import { SurveyPanel } from '@/components/surveys/SurveyPanel';
import type { TicketDetail, CatalogField, RequestApprovalBody, SlaMetricSummary } from '@/components/tickets/types';

// The type panels, the assistant's dialogs and the paging dialog are heavy and rarely opened: each is its own chunk.
const MajorIncidentPanel = lazy(() => import('@/components/tickets/detail/MajorIncidentPanel').then((m) => ({ default: m.MajorIncidentPanel })));
const DeclareMajorDialog = lazy(() => import('@/components/tickets/detail/MajorIncidentPanel').then((m) => ({ default: m.DeclareMajorDialog })));
const ProblemForm = lazy(() => import('@/components/tickets/detail/ProblemForm').then((m) => ({ default: m.ProblemForm })));
const ChangeForm = lazy(() => import('@/components/tickets/detail/ChangeForm').then((m) => ({ default: m.ChangeForm })));
const ChangeRiskCard = lazy(() => import('@/components/changes/ChangeRiskCard').then((m) => ({ default: m.ChangeRiskCard })));
const HandoverSummaryDialog = lazy(() => import('@/components/ai/HandoverSummaryDialog').then((m) => ({ default: m.HandoverSummaryDialog })));
const PageDialog = lazy(() => import('@/components/oncall/PageDialog').then((m) => ({ default: m.PageDialog })));

type DialogKey = 'resolve' | 'close' | 'reopen' | 'cancel' | 'escalate' | 'scope' | 'major-declare' | 'major-demote' | 'page' | 'handover' | 'pending' | 'edit-wait' | 'request-approval' | 'withdraw' | 'reject' | 'assign' | 'failed';
type FoldKey = 'description' | 'attachments' | 'resolution' | 'major' | 'plan';

/**
 * A folded section of the main column under the conversation: a card whose header is the disclosure, with a count or
 * a short clause beside the title while closed. Controlled by the page so a banner action (Schedule…, Post update) and
 * a `?tab=` link can open one and scroll to it.
 */
function Fold({ id, title, count, hint, open, onToggle, action, children, testId }: { id: FoldKey; title: ReactNode; count?: number | null; hint?: ReactNode; open: boolean; onToggle: () => void; action?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section className="card" id={`fold-${id}`} data-testid={testId ?? `fold-${id}`} data-open={open ? 'true' : 'false'}>
      <header className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex-1 min-w-0 inline-flex items-center gap-1.5 text-left text-[13px] font-semibold text-default">
          <ChevronRight className={cn('h-3.5 w-3.5 text-subtle shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
          <span className="truncate">{title}</span>
          {count !== undefined && count !== null && <span className="tnum text-[11.5px] font-normal text-subtle">{count}</span>}
          {!open && hint && <span className="ml-1 text-[12px] font-normal text-muted truncate">{hint}</span>}
        </button>
        {action && <span className="shrink-0 text-[12px]">{action}</span>}
      </header>
      {open && <div className="border-t border-default px-4 py-3">{children}</div>}
    </section>
  );
}

/** Assign or reassign from the header's owner line and the banner: the team, then one of its engineers. */
function AssignDialog({ open, onClose, onSubmit, busy, ticket, teams, engineers }: { open: boolean; onClose: () => void; onSubmit: (body: { teamId: string | null; assigneeId: string | null }) => void; busy: boolean; ticket: TicketDetail; teams: { id: string; name: string }[]; engineers: { id: string; name: string; teamIds: string[] }[] }) {
  const [teamId, setTeamId] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  useEffect(() => {
    if (open) {
      setTeamId(ticket.assignedTeamId ?? '');
      setAssigneeId(ticket.assigneeId ?? '');
    }
  }, [open, ticket.assignedTeamId, ticket.assigneeId]);
  const people = engineers.filter((e) => !teamId || e.teamIds.includes(teamId) || e.id === assigneeId);
  return (
    <Dialog open={open} onClose={onClose} title={`${ticket.assigneeId ? 'Reassign' : 'Assign'} ${ticket.number}`} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={() => onSubmit({ teamId: teamId || null, assigneeId: assigneeId || null })} loading={busy} data-testid="assign-submit">{ticket.assigneeId ? 'Reassign' : 'Assign'}</Button></>}>
      <div className="flex flex-col gap-3" data-testid="assign-dialog">
        <Field label="Team">
          <Select value={teamId} onChange={(e) => { setTeamId(e.target.value); setAssigneeId(''); }} placeholder="No team" options={teams.map((t) => ({ value: t.id, label: t.name }))} />
        </Field>
        <Field label="Owner" hint="The engineers of the team; the ticket moves to In Progress when an owner is set.">
          <Select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} placeholder="Unassigned" options={people.map((e) => ({ value: e.id, label: e.name }))} data-testid="assign-owner" />
        </Field>
      </div>
    </Dialog>
  );
}

const MINUTE = 60_000;
const agoWords = (iso: string, now: number) => `${fmtDuration(Math.max(0, Math.round((now - new Date(iso).getTime()) / MINUTE)))} ago`;
const clockWords = (s: SlaMetricSummary, minutes: number) => targetText(minutes, s.dayMinutes, s.calendarTime);

/**
 * The header's one SLA line: the breached clocks, else the paused one with why, else the nearest running one, each in
 * its own units; on a request the fulfilment class follows whatever clock leads. Null when no clock exists.
 */
export function slaLine(ticket: Pick<TicketDetail, 'slas' | 'pending' | 'fulfilment' | 'type'>, now: number): { text: string; tone: 'bad' | 'warn' | 'neutral' } | null {
  const open = ticket.slas.filter((s) => !s.completedAt && (s.state === 'running' || s.state === 'paused' || s.state === 'breached'));
  const breached = open.filter((s) => s.state === 'breached' || s.remainingMinutes < 0).sort((a, b) => (a.metric === 'resolution' ? -1 : b.metric === 'resolution' ? 1 : 0));
  const parts: string[] = [];
  let tone: 'bad' | 'warn' | 'neutral' = 'neutral';
  if (breached.length) {
    tone = 'bad';
    for (const s of breached.slice(0, 2)) parts.push(`${s.label} breached ${s.breachedAt ? agoWords(s.breachedAt, now) : `${clockWords(s, -s.remainingMinutes)} ago`}`);
  } else {
    const paused = open.find((s) => s.state === 'paused');
    const running = open.filter((s) => s.state === 'running').sort((a, b) => a.remainingMinutes - b.remainingMinutes)[0];
    if (paused) {
      const party = ticket.pending?.waitingOnLabel ? ticket.pending.waitingOnLabel.replace(/^Waiting /i, 'waiting ').replace(/^On hold/i, 'on hold') : null;
      parts.push(`${paused.label} paused${paused.pausedAt ? ` since ${fmtDateTime(paused.pausedAt)}` : ''}${party ? ` · ${party}` : ''}`);
    }
    if (running) {
      if (running.warned || running.remainingMinutes < running.targetMinutes * 0.25) tone = 'warn';
      parts.push(`${running.label} ${clockWords(running, running.remainingMinutes)} left`);
    }
  }
  if (!parts.length) {
    const met = ticket.slas.filter((s) => s.state === 'met');
    if (met.length === ticket.slas.length && met.length) parts.push(`${met.length === 1 ? `${met[0]!.label} met` : 'All targets met'}`);
  }
  if (ticket.type === 'request' && ticket.fulfilment) parts.push(`Fulfilment ${fulfilmentWords(ticket.fulfilment)}`);
  return parts.length ? { text: parts.join(' · '), tone } : null;
}

export default function TicketDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const user = useAuthStore((s) => s.user)!;
  const can = useAuthStore((s) => s.can);
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const isCustomer = user.userType === 'customer';
  const aiOn = !isCustomer && can('ai:use');
  const aiStatus = useQuery({ queryKey: aiQk.status, queryFn: aiApi.status, staleTime: 60_000, retry: false, enabled: aiOn });
  const aiFeatures = aiStatus.data?.features ?? [];
  const aiFeature = (f: string) => aiOn && aiFeatures.includes(f);
  const setAssistantContext = useUiStore((s) => s.setAssistantContext);
  const { options, lookups } = useLookups();
  const lifecycle = useLifecycleSettings();
  const settings = useMemo(() => nextActionSettingsOf(lookups?.settings, lifecycle), [lookups?.settings, lifecycle]);
  const engineers = useEngineers();

  const ticketQ = useQuery({ queryKey: qk.detail(id), queryFn: () => ticketsApi.get(id), enabled: !!id, refetchInterval: 60_000 });
  const timelineQ = useQuery({ queryKey: qk.timeline(id), queryFn: () => ticketsApi.timeline(id), enabled: !!id, refetchInterval: 60_000 });
  // The attachment count for the folded header; the list on expand reuses the same cache entry.
  const attachmentsQ = useQuery({ queryKey: attachmentsQueryKey('ticket', id), queryFn: () => get<{ items: unknown[] }>('/attachments', { entityType: 'ticket', entityId: id }), enabled: !!id, staleTime: 60_000 });
  const ticket = ticketQ.data;

  useEffect(() => {
    if (ticket) setAssistantContext({ label: ticket.number, entityType: 'ticket', entityId: ticket.id });
    return () => setAssistantContext(null);
  }, [ticket?.id, ticket?.number, setAssistantContext, ticket]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: qk.detail(id) });
    qc.invalidateQueries({ queryKey: qk.timeline(id) });
    qc.invalidateQueries({ queryKey: qk.major(id) });
    qc.invalidateQueries({ queryKey: ['tickets', 'list'] });
    qc.invalidateQueries({ queryKey: ['tickets', 'stats'] });
    qc.invalidateQueries({ queryKey: ['major-incidents'] });
    qc.invalidateQueries({ queryKey: ['surveys'] });
    qc.invalidateQueries({ queryKey: ['approvals'] });
  };
  const [busyKey, setBusyKey] = useState<ActionKey | null>(null);
  const act = <T,>(fn: (vars: T) => Promise<unknown>, okMsg?: string) =>
    useMutation({
      mutationFn: fn,
      onSuccess: () => {
        if (okMsg) toast.success(okMsg);
        invalidate();
      },
      onError: (e: Error) => toast.error(e.message),
      onSettled: () => setBusyKey(null),
    });
  const status = act((body: StatusBody) => ticketsApi.status(id, body));
  const update = act((body: Record<string, unknown>) => ticketsApi.update(id, body));
  const assign = act((body: Record<string, unknown>) => ticketsApi.assign(id, body));
  // Assign to me and resolve (the resolve dialog on an unassigned ticket the viewer may assign): the assignment first, without auto-progress, then the move.
  // A change's Mark implemented or Failed goes on the status path, which takes the implementation record with the move (`/resolve` does not).
  const resolve = act(async (v: ResolveInput & { outcome?: 'implemented' | 'failed' }) => {
    if (v.assignToMe) await ticketsApi.assign(id, { assigneeId: user.id, autoProgress: false });
    if (ticket?.type === 'change') {
      const target = statusFor(ticket.statuses, v.outcome === 'failed' ? 'failed' : 'implemented', 'resolved');
      if (!target) throw new Error('The change has no status to end in');
      return ticketsApi.status(id, { statusId: target.id, ...changeEndingBody(v) });
    }
    return ticketsApi.resolve(id, { resolutionCodeId: v.resolutionCodeId, resolutionNotes: v.resolutionNotes });
  }, 'Resolved');
  const close = act((v: { comment: string; codeId: string | null }) => ticketsApi.close(id, { closureCodeId: v.codeId, comment: v.comment || null }), 'Closed');
  const reopen = act((v: { comment: string }) => ticketsApi.reopen(id, { comment: v.comment || null }), 'Reopened');
  const cancel = act((v: { comment: string; codeId: string | null }) => ticketsApi.cancel(id, { closureCodeId: v.codeId, comment: v.comment || null }), 'Cancelled');
  const escalate = act((v: { comment: string }) => ticketsApi.escalate(id, { reason: v.comment }), 'Escalated');
  const scope = act((v: { scopeStatus: string; scopeNote: string }) => ticketsApi.scope(id, { scopeStatus: v.scopeStatus, scopeNote: v.scopeNote || null }), 'Scope updated');
  const assignMe = act(() => ticketsApi.assign(id, { assigneeId: user.id, autoProgress: true }), 'Assigned to you');
  // Take over…: the assignment, then a work note that stays on the staff timeline (`assign.comment` would be appended to the customer-visible assignment line).
  const takeOver = act(async () => {
    await ticketsApi.assign(id, { assigneeId: user.id, autoProgress: true });
    await ticketsApi.comment(id, { kind: 'work_note', body: `Taken over by ${user.name}` });
  }, 'Taken over');
  const declareMajor = act((v: { reason: string; commanderUserId: string | null }) => ticketsApi.declareMajor(id, { reason: v.reason || null, commanderUserId: v.commanderUserId }), 'Declared a major incident');
  // Confirm the commander the API put in command by default: the same id sent back clears the record's "by default" flag.
  const confirmCommander = act(() => ticketsApi.updateMajor(id, { commanderUserId: ticket?.major?.commanderUserId ?? null }), 'Incident commander confirmed');
  const demoteMajor = act((v: { comment: string }) => ticketsApi.demoteMajor(id, { reason: v.comment || null }), 'No longer a major incident');
  const watch = act((remove: boolean) => (remove ? ticketsApi.unwatch(id) : ticketsApi.watch(id)));
  const sendSurvey = act(() => surveysApi.send(id), 'Survey sent');
  const requestApproval = act((body: RequestApprovalBody) => ticketsApi.requestApproval(id, body), 'Approval requested');
  const remind = act(() => ticketsApi.remindApproval(id), 'Approvers reminded');
  const withdraw = act((v: { comment: string }) => ticketsApi.withdrawApproval(id, { reason: v.comment || null }), 'Approval request withdrawn');
  const decide = act((v: { approvalId: string; decision: 'approved' | 'rejected'; comment: string | null }) => ticketsApi.decide(id, v.approvalId, { decision: v.decision, comment: v.comment }));
  // A note with files: the files go up first and follow the note's audience (a reply is customer-visible, a work note is not).
  // Reply-and-wait sends `then` with the reply (the API enters the wait with the reply as its reason); Reply-and-resume
  // posts the reply, then the move, because the API's `then` only enters a wait.
  const comment = useMutation({
    mutationFn: async (input: ComposerInput) => {
      const then = input.then && !input.then.resume ? { statusId: input.then.statusId } : null;
      const outcome = await commentWithAttachments({
        text: input.body,
        files: input.files,
        target: { entityType: 'ticket', entityId: id, customerId: ticket?.customerId, customerVisible: isCustomer ? true : input.kind === 'comment' },
        post: (body) => ticketsApi.comment(id, { kind: input.kind, body, minutesSpent: input.minutesSpent, then }),
      });
      if (input.then?.resume) await ticketsApi.status(id, { statusId: input.then.statusId });
      return outcome;
    },
    onSuccess: (outcome) => {
      invalidate();
      qc.invalidateQueries({ queryKey: qk.time(id) });
      if (outcome.ok.length) qc.invalidateQueries({ queryKey: attachmentsQueryKey('ticket', id) });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [dialog, setDialog] = useState<DialogKey | null>(null);
  // A wait chosen in the status menu opens the pending dialog for that status; an open status chosen on an ended ticket reopens into it.
  const [pendingTarget, setPendingTarget] = useState<PendingTarget | null>(null);
  const [pendingNote, setPendingNote] = useState<string | null>(null);
  const [reopenTo, setReopenTo] = useState<string | null>(null);
  const [editDesc, setEditDesc] = useState<string | null>(null);
  // The folded sections: open or closed by state, and by the banner's Schedule… / Post update and a `?tab=` link.
  const [folds, setFolds] = useState<Partial<Record<FoldKey, boolean>>>({});
  const composerRef = useRef<ComposerHandle>(null);
  const entries = useMemo(() => (timelineQ.data?.items ?? []).map(fromTimeline), [timelineQ.data]);
  // How the team was chosen when the ticket was raised (the creation's assignment activity carries it): the rule's name, the fallback team, the service default or the contract team.
  const routedBy = useMemo(() => {
    const a = (timelineQ.data?.items ?? []).find((t) => t.kind === 'activity' && t.type === 'assignment' && typeof t.data?.routedBy === 'string');
    if (!a?.data) return null;
    const d = a.data as { routedBy: string; ruleName?: string; fallbackTeamKey?: string; teamId?: string | null };
    const label = d.routedBy === 'rule' ? `Routed by rule "${d.ruleName ?? 'unnamed'}"` : d.routedBy === 'fallback' ? (d.fallbackTeamKey === 'service_desk' ? 'Service Desk (fallback)' : 'Fallback team (settings)') : d.routedBy === 'service' ? "Routed by the service's default team" : d.routedBy === 'contract' ? "Routed by the contract's team" : null;
    return label ? { label, teamId: d.teamId ?? null } : null;
  }, [timelineQ.data]);
  const openFold = (key: FoldKey, focus?: string) => {
    setFolds((f) => ({ ...f, [key]: true }));
    window.setTimeout(() => {
      document.getElementById(`fold-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (focus) (document.querySelector(`[data-testid="${focus}"]`) as HTMLElement | null)?.focus();
    }, 50);
  };
  // Older links and the attention chips still carry `?tab=plan|major`: open that section once, then drop the parameter.
  const tab = search.get('tab');
  useEffect(() => {
    if (!ticket || !tab) return;
    if (tab === 'plan' || tab === 'major') openFold(tab);
    const next = new URLSearchParams(search);
    next.delete('tab');
    setSearch(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, ticket?.id]);

  if (ticketQ.isLoading) return <LoadingBlock label="Loading ticket…" />;
  if (ticketQ.isError || !ticket) return <ErrorBlock error={ticketQ.error} retry={() => ticketQ.refetch()} />;

  const p = ticket.permissions;
  const cat = ticket.status?.category ?? 'open';
  const isResolved = cat === 'resolved';
  const isClosed = cat === 'closed' || cat === 'cancelled';
  const isOpen = !isResolved && !isClosed;
  const now = Date.now();
  const closureCodes = options('closure_code').map((c) => ({ id: c.id, label: c.label }));
  const priorityChoices = options('ticket_priority');
  const byKey = (key: string) => ticket.statuses.find((s) => s.key === key) ?? null;
  const workingStatus = byKey(WORKING_KEY[ticket.type]);
  const holdStatus = byKey('on_hold') ?? ticket.statuses.find((s) => s.category === 'pending' && s.wait !== false) ?? null;
  const vendorStatus = byKey('pending_vendor') ?? holdStatus;
  const moveTo = (key: ActionKey, s: { id: string } | null) => {
    if (!s) return;
    setBusyKey(key);
    status.mutate({ statusId: s.id });
  };
  const openWait = (target: PendingTarget | null, note?: string | null) => {
    if (!target) return;
    setPendingTarget(target);
    setPendingNote(note ?? null);
    setDialog('pending');
  };
  const asTarget = (s: TicketDetail['statuses'][number] | null): PendingTarget | null => (s ? { id: s.id, key: s.key, label: s.label, pausesSla: s.pausesSla } : null);
  const { pending: pendingStep } = currentApproval(ticket.approvals);
  const canAskApproval = !isCustomer && (p.update || p.change) && isOpen && ticket.approvalStatus !== 'pending';
  const ownedByOther = !!ticket.assigneeId && ticket.assigneeId !== user.id;
  // The satisfaction survey can be (re)sent by hand on an ended ticket that has no answer yet (bypasses sampling and fatigue).
  const canSendSurvey = !!p.survey && !isCustomer && (isResolved || isClosed) && cat !== 'cancelled' && ticket.survey?.status !== 'answered';

  // ---- the next action: one table decides the banner, the header's two buttons and the composer's default mode
  const handlers: NextActionHandlers = {
    'assign-me': () => { setBusyKey('assign-me'); assignMe.mutate(undefined); },
    assign: () => setDialog('assign'),
    reassign: () => setDialog('assign'),
    start: () => moveTo('start', workingStatus),
    resolve: () => setDialog('resolve'),
    hold: () => openWait(asTarget(holdStatus)),
    'request-approval': () => setDialog('request-approval'),
    reply: () => composerRef.current?.focus('reply'),
    nudge: () => composerRef.current?.focus('reply'),
    chase: () => composerRef.current?.focus('note'),
    resume: () => moveTo('resume', workingStatus),
    'edit-wait': () => setDialog('edit-wait'),
    approve: () => { if (pendingStep) { setBusyKey('approve'); decide.mutate({ approvalId: pendingStep.id, decision: 'approved', comment: null }); } },
    reject: () => setDialog('reject'),
    remind: () => { setBusyKey('remind'); remind.mutate(undefined); },
    withdraw: () => setDialog('withdraw'),
    schedule: () => openFold('plan'),
    'start-implementing': () => moveTo('start-implementing', byKey('implementing')),
    implemented: () => setDialog('resolve'),
    failed: () => setDialog(byKey('failed') ? 'failed' : 'cancel'),
    close: () => setDialog('close'),
    reopen: () => setDialog('reopen'),
    'post-update': () => openFold('major', 'major-update-body'),
    'confirm-close': () => { setBusyKey('confirm-close'); close.mutate({ comment: '', codeId: null }); },
    escalate: () => setDialog('escalate'),
    scope: () => setDialog('scope'),
    'declare-major': () => setDialog('major-declare'),
    ...(ticket.major?.commanderDefaulted && ticket.permissions.major ? { 'confirm-commander': () => { setBusyKey('confirm-commander'); confirmCommander.mutate(undefined); } } : {}),
    // The post-incident review and the commander live on the Incident command section.
    'open-major': () => openFold('major'),
    // The remedies of a blocked move: the group that holds the field, opened and scrolled to (the Affected items group in edit mode).
    classify: () => openRailGroup('details'),
    'link-items': () => openRailGroup('items', 'edit'),
    ...(can('cmdb:manage') ? { 'create-ci': () => navigate(`/cmdb/cis?new=1&customerId=${ticket.customerId}`) } : {}),
    'open-tasks': () => openRailGroup('tasks'),
    // The change plan or the problem analysis: the folded section that holds the plans, the window, the review, the root cause and the fix.
    'open-plan': () => openFold('plan'),
  };
  const action = nextAction(ticket, { id: user.id, isCustomer }, settings, now, handlers);
  const anyBusy = status.isPending || assignMe.isPending || remind.isPending || decide.isPending || close.isPending || confirmCommander.isPending;
  const busy = anyBusy ? busyKey : null;

  // ---- the status menu's dispatch: the end states and reopens go through their dialogs, the waits through the pending dialog
  const pickStatus = ({ status: s }: StatusPick) => {
    // A change's Failed / backed out is its own form of the dialog (the outcome is the status), not Mark implemented.
    if (s.category === 'resolved' && p.resolve) return setDialog(ticket.type === 'change' && s.key === 'failed' ? 'failed' : 'resolve');
    if (s.category === 'closed' && p.close) return setDialog('close');
    if (s.category === 'cancelled' && p.cancel) return setDialog('cancel');
    if ((isResolved || isClosed) && (s.category === 'open' || s.category === 'new')) {
      setReopenTo(s.id);
      return setDialog('reopen');
    }
    if (s.category === 'pending' && s.wait !== false) return openWait(asTarget(s));
    status.mutate({ statusId: s.id });
  };

  // ---- header: overflow menu (everything the table does not name), the controls and the where / who / SLA lines
  const menu: MenuItem[] = [
    ...(!isCustomer && p.assign && ownedByOther && isOpen ? [{ label: 'Take over…', icon: <UserPlus className="h-4 w-4" />, onClick: () => takeOver.mutate(undefined) }] : []),
    ...(canAskApproval ? [{ label: 'Request approval…', icon: <ClipboardCheck className="h-4 w-4" />, onClick: () => setDialog('request-approval') }] : []),
    ...(p.major && !ticket.isMajor && isOpen && ticket.type === 'incident' ? [{ label: 'Declare major incident…', icon: <Flame className="h-4 w-4" />, onClick: () => setDialog('major-declare') }] : []),
    ...(p.major && ticket.isMajor ? [{ label: 'Not a major incident…', icon: <Undo2 className="h-4 w-4" />, onClick: () => setDialog('major-demote') }] : []),
    ...(p.escalate && isOpen ? [{ label: `Escalate to level ${ticket.escalationLevel + 1}`, icon: <ArrowUpRight className="h-4 w-4" />, onClick: () => setDialog('escalate') }] : []),
    ...(p.escalate && isOpen && !isCustomer ? [{ label: 'Page on-call…', icon: <BellRing className="h-4 w-4" />, onClick: () => setDialog('page') }] : []),
    ...(aiFeature('summarize') ? [{ label: 'Summarise for handover…', icon: <Sparkles className="h-4 w-4" />, onClick: () => setDialog('handover') }] : []),
    ...(p.watch ? [{ label: ticket.isWatching ? 'Stop watching' : 'Watch this ticket', icon: ticket.isWatching ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />, onClick: () => watch.mutate(ticket.isWatching) }] : []),
    ...(p.update && !isCustomer && !isClosed ? [{ label: 'Classify scope…', icon: <Pencil className="h-4 w-4" />, onClick: () => setDialog('scope') }] : []),
    ...(ticket.type === 'problem' && ticket.problem?.isKnownError && !isCustomer && can('kedb:read') ? [{ label: 'Open in the known error database', icon: <Bug className="h-4 w-4" />, onClick: () => navigate(`/knowledge/known-errors/${ticket.id}`) }] : []),
    ...(canSendSurvey ? [{ label: 'Send survey', icon: <Send className="h-4 w-4" />, onClick: () => sendSurvey.mutate(undefined) }] : []),
    ...(p.cancel && isOpen ? [{ label: 'Cancel ticket', icon: <Ban className="h-4 w-4" />, onClick: () => setDialog('cancel'), danger: true }] : []),
  ];
  const controls = (
    <>
      <StatusMenu ticket={ticket} settings={settings} viewer={{ isCustomer }} onPick={pickStatus} onRequestApproval={canAskApproval ? () => setDialog('request-approval') : undefined} disabled={status.isPending} />
      {p.update && !isClosed && !isCustomer && priorityChoices.length > 0 ? (
        <Menu align="left" trigger={<button type="button" className="inline-flex items-center gap-1 rounded-md hover:bg-surface-2 pr-1" data-testid="priority-menu"><PriorityBadge priority={ticket.priority} /><ChevronDown className="h-3 w-3 text-subtle" /></button>} items={priorityChoices.map((o) => ({ label: o.label, onClick: () => update.mutate({ priorityId: o.id }) }))} />
      ) : (
        <PriorityBadge priority={ticket.priority} />
      )}
      {ticket.securitySeverity && <Badge color={ticket.securitySeverity.color ?? undefined}>Severity: {ticket.securitySeverity.label}</Badge>}
    </>
  );
  const primaryCi = ticket.cis.find((c) => c.id === ticket.primaryCiId) ?? ticket.cis[0] ?? null;
  const sla = slaLine(ticket, now);
  const ownerText = `${ticket.assignee?.name ?? 'Unassigned'}${ticket.team ? ` · ${ticket.team.name}` : ''}`;
  const canAssign = !isCustomer && p.assign && !isClosed;
  const lines = (
    <>
      <div className="flex flex-wrap items-center gap-x-1 min-w-0" data-testid="ticket-where">
        {ticket.customer && (isCustomer ? <span>{ticket.customer.name}</span> : <Link to={`/customers/${ticket.customerId}`} className="hover:text-default hover:underline">{ticket.customer.name}</Link>)}
        {ticket.site && <><span className="text-subtle">›</span><span>{ticket.site.name}</span></>}
        {primaryCi && <><span className="text-subtle">›</span>{isCustomer ? <span>{primaryCi.name}</span> : <Link to={`/cmdb/cis/${primaryCi.id}`} className="hover:text-default hover:underline hidden sm:inline">{primaryCi.name}</Link>}{!isCustomer && <span className="sm:hidden">{primaryCi.name}</span>}{ticket.cis.length > 1 && <span className="text-subtle">+{ticket.cis.length - 1}</span>}</>}
        {!ticket.customer && !ticket.site && !primaryCi && <span className="text-subtle">No customer</span>}
      </div>
      <div className="flex flex-wrap items-center gap-x-1 min-w-0" data-testid="ticket-who">
        <span className="text-subtle">Owner</span>
        {canAssign ? (
          <>
            <button type="button" onClick={() => setDialog('assign')} className="hidden sm:inline-flex items-center gap-1 rounded-md hover:bg-surface-2 hover:text-default px-1 -mx-1" title={ticket.assigneeId ? 'Reassign…' : 'Assign…'} data-testid="owner-menu">
              <span className={cn(!ticket.assigneeId && 'text-amber-700')}>{ownerText}</span>
              <ChevronDown className="h-3 w-3 text-subtle" />
            </button>
            <span className={cn('sm:hidden', !ticket.assigneeId && 'text-amber-700')}>{ownerText}</span>
          </>
        ) : (
          <span className={cn(!ticket.assigneeId && 'text-amber-700')}>{isCustomer && !ticket.assignee ? 'Being assigned' : ownerText}</span>
        )}
      </div>
      {sla && (
        <div className={cn('flex items-start gap-1 min-w-0', sla.tone === 'bad' ? 'text-red-600' : sla.tone === 'warn' ? 'text-amber-700' : 'text-muted')} data-testid={ticket.type === 'request' && ticket.fulfilment ? 'fulfilment-target' : 'ticket-sla-line'}>
          <Timer className="h-3.5 w-3.5 shrink-0 text-subtle" aria-hidden />
          <span className="min-w-0 break-words sm:truncate">{sla.text}</span>
        </div>
      )}
    </>
  );

  // ---- the folded sections under the conversation
  const descLong = !!ticket.description && (ticket.description.length > 220 || ticket.description.split('\n').length > 3);
  const foldOpen = (key: FoldKey, byState: boolean) => folds[key] ?? byState;
  const toggle = (key: FoldKey, byState: boolean) => () => setFolds((f) => ({ ...f, [key]: !foldOpen(key, byState) }));
  const descriptionOpen = foldOpen('description', !!ticket.description && !descLong);
  const attachmentCount = attachmentsQ.data?.items.length ?? null;
  const resolutionShown = isResolved || isClosed || !!ticket.resolutionNotes || !!ticket.resolutionCode || !!ticket.closureCode;
  const resolutionOpen = foldOpen('resolution', isResolved || isClosed);
  const majorShown = !isCustomer && (ticket.isMajor || !!ticket.major);
  const majorOpen = foldOpen('major', ticket.isMajor);
  const planShown = ticket.type === 'problem' || ticket.type === 'change';
  const planOpen = foldOpen('plan', false);
  const folded = (
    <>
      <Fold id="description" title="Description" hint={!ticket.description ? 'none' : descLong ? `${ticket.description.slice(0, 80).replace(/\s+/g, ' ')}…` : null} open={descriptionOpen} onToggle={toggle('description', !!ticket.description && !descLong)} action={p.update && !isClosed && editDesc === null && descriptionOpen ? <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditDesc(ticket.description ?? '')}>Edit</Button> : undefined}>
        {editDesc !== null ? (
          <div className="flex flex-col gap-2">
            <Textarea autoFocus value={editDesc} onChange={(e) => setEditDesc(e.target.value)} className="min-h-[120px]" />
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="ghost" onClick={() => setEditDesc(null)}>Cancel</Button>
              <Button size="sm" onClick={() => { update.mutate({ description: editDesc.trim() || null }); setEditDesc(null); }}>Save</Button>
            </div>
          </div>
        ) : (
          <>
            <ProseText text={ticket.description} />
            {ticket.catalogItem && (
              <div className="mt-3 pt-3 border-t border-default/60">
                <div className="text-[12.5px] font-medium mb-1.5">{ticket.catalogItem.name}</div>
                <CatalogFormValues schema={(ticket.catalogItem.formSchema ?? []) as unknown as CatalogField[]} value={ticket.formData ?? {}} />
                {ticket.catalogItem.fulfilmentInstructions && !isCustomer && (
                  <div className="mt-2 text-[12.5px] text-muted rounded-md bg-surface-2 px-3 py-2 inline-flex items-start gap-2"><Lock className="h-3.5 w-3.5 mt-0.5 shrink-0" /> {ticket.catalogItem.fulfilmentInstructions}</div>
                )}
              </div>
            )}
          </>
        )}
      </Fold>
      {majorShown && (
        <Fold id="major" title="Major incident" open={majorOpen} onToggle={toggle('major', ticket.isMajor)} hint={ticket.major?.status === 'active' ? 'active' : ticket.major?.status === 'review_done' ? 'review done' : ticket.major?.status ?? null}>
          <Suspense fallback={<LoadingBlock label="Loading the major incident…" />}>
            <MajorIncidentPanel ticket={ticket} canEdit={p.major} />
          </Suspense>
        </Fold>
      )}
      {planShown && (
        <Fold id="plan" title={ticket.type === 'problem' ? 'Problem analysis' : 'Change plan'} open={planOpen} onToggle={toggle('plan', false)} hint={ticket.type === 'change' && ticket.change?.scheduledStart ? `window ${fmtDateTime(ticket.change.scheduledStart)}` : ticket.type === 'change' ? 'no window set' : ticket.problem?.rootCause ? 'root cause recorded' : null}>
          <Suspense fallback={<LoadingBlock label="Loading…" />}>
            {ticket.type === 'problem' ? (
              <ProblemForm ticketId={ticket.id} ticketNumber={ticket.number} ticketTitle={ticket.title} customerId={ticket.customerId} customerName={ticket.customer?.name ?? null} details={ticket.problem} canEdit={p.problem && !isClosed} canPublish={!!p.publish} />
            ) : (
              <div className="flex flex-col gap-4">
                {!isCustomer && <ChangeRiskCard ticketId={ticket.id} details={ticket.change} canEdit={p.assessRisk && !isClosed} />}
                <ChangeForm ticketId={ticket.id} ticketNumber={ticket.number} details={ticket.change} canEdit={p.change && !isClosed} customerId={ticket.customerId} ciIds={ticket.cis.map((c) => c.id)} primaryCiId={ticket.primaryCiId} />
              </div>
            )}
          </Suspense>
        </Fold>
      )}
      <Fold id="attachments" title="Attachments" count={attachmentCount} open={foldOpen('attachments', false)} onToggle={toggle('attachments', false)}>
        <AttachmentsSection entityType="ticket" entityId={ticket.id} customerId={ticket.customerId} canUpload={(p.comment || p.update) && !isClosed} canDelete={p.update && !isClosed} showVisibility={!isCustomer} />
      </Fold>
      {resolutionShown && (
        <Fold id="resolution" title="Resolution information" open={resolutionOpen} onToggle={toggle('resolution', isResolved || isClosed)} hint={ticket.resolutionCode?.label ?? null}>
          <dl className="grid grid-cols-[132px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]">
            {ticket.resolutionCode && (<><dt className="text-muted">Resolution code</dt><dd>{ticket.resolutionCode.label}</dd></>)}
            {ticket.resolvedAt && (<><dt className="text-muted">Resolved</dt><dd>{fmtDateTime(ticket.resolvedAt)}</dd></>)}
            {ticket.closureCode && (<><dt className="text-muted">Closure code</dt><dd>{ticket.closureCode.label}</dd></>)}
            {ticket.closedAt && (<><dt className="text-muted">{cat === 'cancelled' ? 'Cancelled' : 'Closed'}</dt><dd>{fmtDateTime(ticket.closedAt)}</dd></>)}
            <dt className="text-muted">Resolution notes</dt>
            <dd className="min-w-0"><ProseText text={ticket.resolutionNotes} /></dd>
            {!(isCustomer && ticket.survey?.status !== 'answered') && (<><dt className="text-muted">Customer rating</dt><dd className="min-w-0"><SurveyPanel survey={ticket.survey} canSend={canSendSurvey} onSend={() => sendSurvey.mutate(undefined)} sending={sendSurvey.isPending} /></dd></>)}
          </dl>
        </Fold>
      )}
    </>
  );

  const noteRequiredToReject = settings.rejectionNoteRequired === 'all' || (settings.rejectionNoteRequired === 'portal' && isCustomer);
  // What the ticket itself must carry before it closes (open tasks, the review): the close dialog names it and holds its submit, as the menu greys the move.
  const blockersTo = (key: string, category: 'closed' | 'resolved') => {
    const target = statusFor(ticket.statuses, key, category);
    return target ? stateRequirements(ticket, target, settings, { isCustomer }).filter((r) => r.blocking).map((r) => r.label) : [];
  };
  const closeBlockers = blockersTo('closed', 'closed');
  const currentWait: PendingTarget | null = ticket.status ? { id: ticket.statusId, key: ticket.status.key, label: ticket.status.label, pausesSla: ticket.status.pausesSla } : null;

  return (
    <>
      <RecordLayout
        asideWidth={360}
        railPosition="after-main"
        header={
          <RecordHeader
            crumbs={[{ label: 'Tickets', to: isCustomer ? '/portal/tickets' : '/tickets' }, { label: ticket.typeLabel, to: isCustomer ? undefined : `/tickets?type=${ticket.type}` }, { label: ticket.number }]}
            number={ticket.number}
            title={ticket.title}
            onTitleChange={p.update && !isClosed ? (t) => update.mutate({ title: t }) : undefined}
            badges={
              <>
                <TypeBadge type={ticket.type} />
                {ticket.isMajor && <Badge color="red" className="gap-1"><Flame className="h-3 w-3" /> Major incident</Badge>}
                {ticket.type === 'problem' && ticket.problem?.isKnownError && (!isCustomer && can('kedb:read') ? <Link to={`/knowledge/known-errors/${ticket.id}`} title="Open in the known error database"><Badge color="orange" className="gap-1 hover:underline"><Bug className="h-3 w-3" /> Known error</Badge></Link> : <Badge color="orange" className="gap-1"><Bug className="h-3 w-3" /> Known error</Badge>)}
                {ticket.escalationLevel > 0 && <Badge color="amber" className="gap-1"><AlertTriangle className="h-3 w-3" /> Escalation L{ticket.escalationLevel}</Badge>}
              </>
            }
            controls={controls}
            lines={lines}
            primary={<span className="hidden sm:contents">{headerActions(action, busy)}</span>}
            menu={menu}
            createdAt={ticket.createdAt}
            createdBy={ticket.createdByUser?.name ?? ticket.requester?.name ?? null}
            updatedAt={ticket.updatedAt}
          />
        }
        main={
          <>
            <TicketStateBanner action={action} busy={busy}>
              {aiOn && isOpen && <TriageChips inline ticket={ticket} canUpdate={p.update} canAssign={p.assign} canLink={p.links} />}
            </TicketStateBanner>
            <div className="contents" data-testid="ticket-conversation">
              <ActivityStream
                entries={entries}
                loading={timelineQ.isLoading}
                maxHeight="calc(100vh - 300px)"
                composer={{
                  canComment: p.comment,
                  canWorkNote: p.workNote,
                  canTime: p.time,
                  canAttach: p.comment || p.workNote,
                  submitting: comment.isPending,
                  onSubmit: (v) => comment.mutateAsync(v),
                  defaultMode: action.composer,
                  waitChoices: isCustomer ? undefined : waitChoicesFor(ticket),
                  onNoteAndWait: !isCustomer && p.update && isOpen && vendorStatus ? (body) => openWait(asTarget(vendorStatus), body) : undefined,
                  handle: composerRef,
                  ai: aiOn ? { draft: aiFeature('draft') && p.comment ? (tone) => aiApi.draftCustomerUpdate(id, tone) : undefined, knowledge: aiFeature('suggest_kb') ? () => aiApi.suggestKnowledge(id) : undefined } : undefined,
                }}
              />
            </div>
          </>
        }
        mainAfter={folded}
        aside={<TicketPropertyGroups ticket={ticket} settings={settings} isCustomer={isCustomer} aiOn={aiOn} routedBy={routedBy} onUpdate={(body) => update.mutate(body)} onAssign={(body) => assign.mutate(body)} onScope={() => setDialog('scope')} onRequestApproval={canAskApproval ? () => setDialog('request-approval') : undefined} />}
      />

      <ResolveDialog open={dialog === 'resolve'} onClose={() => setDialog(null)} ticket={ticket} settings={settings} busy={resolve.isPending} onSubmit={(v) => resolve.mutateAsync(v).then(() => setDialog(null))} onDraftNotes={aiFeature('draft') ? () => aiApi.draftResolution(id) : undefined} />
      {aiOn && dialog === 'handover' && <Suspense fallback={null}><HandoverSummaryDialog open onClose={() => setDialog(null)} ticketId={ticket.id} ticketNumber={ticket.number} /></Suspense>}
      <CommentDialog open={dialog === 'close'} onClose={() => setDialog(null)} title={`Close ${ticket.number}`} confirmLabel="Close ticket" busy={close.isPending} codes={closureCodes} label="Closing comment" blockers={closeBlockers} onSubmit={(v) => close.mutateAsync(v).then(() => setDialog(null))} />
      <CommentDialog open={dialog === 'reopen'} onClose={() => { setDialog(null); setReopenTo(null); }} title={`Reopen ${ticket.number}`} confirmLabel="Reopen" busy={reopen.isPending || status.isPending} label="Why is this being reopened?" required={isCustomer || lifecycle.reopenCommentRequired} onSubmit={(v) => (reopenTo ? status.mutateAsync({ statusId: reopenTo, comment: v.comment }) : reopen.mutateAsync({ comment: v.comment })).then(() => { setDialog(null); setReopenTo(null); })} />
      <PendingDialog open={dialog === 'pending'} onClose={() => { setDialog(null); setPendingNote(null); }} ticketNumber={ticket.number} status={pendingTarget} pauseRule={ticket.pauseRule} note={pendingNote} busy={status.isPending} onSubmit={(body) => status.mutateAsync(body).then(() => { setDialog(null); setPendingNote(null); })} />
      <PendingDialog open={dialog === 'edit-wait'} onClose={() => setDialog(null)} ticketNumber={ticket.number} status={currentWait} initial={ticket.pending} pauseRule={ticket.pauseRule} busy={status.isPending} onSubmit={(body) => status.mutateAsync(body).then(() => setDialog(null))} />
      <CommentDialog open={dialog === 'cancel'} onClose={() => setDialog(null)} title={`Cancel ${ticket.number}`} confirmLabel="Cancel ticket" danger busy={cancel.isPending} codes={isCustomer ? undefined : closureCodes} label="Reason" required={isCustomer || lifecycle.cancelCommentRequired} onSubmit={(v) => cancel.mutateAsync(v).then(() => setDialog(null))} />
      {/* A failed or backed-out change ends in a resolved-category status: the same implementation record as Mark implemented (what happened is its notes), on the status path. */}
      <ResolveDialog open={dialog === 'failed'} outcome="failed" onClose={() => setDialog(null)} ticket={ticket} settings={settings} busy={resolve.isPending} onSubmit={(v) => resolve.mutateAsync({ ...v, outcome: 'failed' }).then(() => setDialog(null))} />
      <CommentDialog open={dialog === 'escalate'} onClose={() => setDialog(null)} title={`Escalate ${ticket.number} to level ${ticket.escalationLevel + 1}`} confirmLabel="Escalate" busy={escalate.isPending} label="Reason" required onSubmit={(v) => escalate.mutateAsync({ comment: v.comment }).then(() => setDialog(null))} />
      {dialog === 'major-declare' && <Suspense fallback={null}><DeclareMajorDialog open onClose={() => setDialog(null)} ticket={ticket} busy={declareMajor.isPending} onSubmit={(v) => declareMajor.mutateAsync(v).then(() => setDialog(null))} /></Suspense>}
      <CommentDialog open={dialog === 'major-demote'} onClose={() => setDialog(null)} title={`${ticket.number} is not a major incident`} confirmLabel="Demote" busy={demoteMajor.isPending} label="Reason" required onSubmit={(v) => demoteMajor.mutateAsync({ comment: v.comment }).then(() => setDialog(null))} />
      <CommentDialog open={dialog === 'withdraw'} onClose={() => setDialog(null)} title={`Withdraw the approval request on ${ticket.number}`} confirmLabel="Withdraw" busy={withdraw.isPending} label="Reason (told to the approvers and posted as a work note)" onSubmit={(v) => withdraw.mutateAsync(v).then(() => setDialog(null))} />
      <CommentDialog open={dialog === 'reject'} onClose={() => setDialog(null)} title={`Reject the approval on ${ticket.number}`} confirmLabel="Reject" danger busy={decide.isPending} label="Note to the requester" required={noteRequiredToReject} onSubmit={(v) => (pendingStep ? decide.mutateAsync({ approvalId: pendingStep.id, decision: 'rejected', comment: v.comment || null }).then(() => setDialog(null)) : Promise.resolve(setDialog(null)))} />
      <ScopeDialog open={dialog === 'scope'} onClose={() => setDialog(null)} ticket={ticket} busy={scope.isPending} onSubmit={(v) => scope.mutateAsync(v).then(() => setDialog(null))} />
      <RequestApprovalDialog open={dialog === 'request-approval'} onClose={() => setDialog(null)} ticket={ticket} busy={requestApproval.isPending} defaultDueDays={settings.defaultDueDays} onSubmit={(body) => requestApproval.mutateAsync(body).then(() => setDialog(null))} onOpenPlan={ticket.type === 'change' ? () => { setDialog(null); openFold('plan'); } : undefined} />
      <AssignDialog open={dialog === 'assign'} onClose={() => setDialog(null)} ticket={ticket} busy={assign.isPending} teams={lookups?.teams ?? []} engineers={engineers.data ?? []} onSubmit={(body) => assign.mutateAsync({ ...body, autoProgress: true }).then(() => setDialog(null))} />
      {!isCustomer && dialog === 'page' && <Suspense fallback={null}><PageDialog open onClose={() => setDialog(null)} ticketId={ticket.id} ticketNumber={ticket.number} teamId={ticket.assignedTeamId} onPaged={invalidate} /></Suspense>}
    </>
  );
}

export type { TicketDetail };
