import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CheckCircle2, RotateCcw, ShieldCheck, ShieldOff, ShieldQuestion, Check, X, MessageSquare, Info, ClipboardCheck, FileSignature, Flame, PartyPopper } from 'lucide-react';
import { Button, Badge, LoadingBlock, ErrorBlock, Dialog, Textarea, Field } from '@/components/ui';
import { RecordLayout, RecordHeader, RecordRibbon, RecordForm, ActivityStream, RailTabs, RailCard, RailRows, fromTimeline, type FormSection, type FieldDef } from '@/components/record';
import { useUiStore } from '@/stores/ui';
import { useAuthStore } from '@/stores/auth';
import { IMPACT_WORDS, URGENCY_WORDS } from '@/components/portal/issueForm';
import { fmtDateTime, fmtDuration, relativeTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { TicketStatusBadge, TypeBadge } from '@/components/tickets/TicketStatusBadge';
import { PriorityBadge } from '@/components/tickets/PriorityBadge';
import { SlaCard } from '@/components/tickets/SlaCard';
import { FulfilmentLine } from '@/components/tickets/FulfilmentLine';
import { AttachmentsSection } from '@/components/tickets/AttachmentsSection';
import { attachmentsQueryKey, commentWithAttachments } from '@/components/attachments/upload';
import { portalApi, pk, type PortalTicket } from '@/components/portal/api';
import { surveysApi } from '@/components/surveys/api';
import { SurveyCard } from '@/components/surveys/SurveyCard';

const minutesBetween = (a: string, b: string | Date) => Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60_000));

/** Contract scope for the customer: in / out / unknown, and which agreement the service levels come from. */
function ScopeCard({ ticket }: { ticket: PortalTicket }) {
  const s = ticket.scope;
  const Icon = s.status === 'in_scope' ? ShieldCheck : s.status === 'out_of_scope' ? ShieldOff : ShieldQuestion;
  const cls = s.status === 'in_scope' ? 'text-emerald-700' : s.status === 'out_of_scope' ? 'text-rose-700' : 'text-muted';
  return (
    <RailCard title={<><FileSignature className="h-3.5 w-3.5 text-subtle" /> Contract</>}>
      <RailRows
        rows={[
          { label: 'Scope', value: <span className={cn('inline-flex items-center gap-1.5', cls)} title={s.status === 'out_of_scope' ? 'Still worked as usual; your account manager will say if a quote is needed' : undefined}><Icon className="h-3.5 w-3.5" /> {s.label}</span> },
          { label: 'Contract', value: ticket.contract ? `${ticket.contract.number} · ${ticket.contract.name}` : s.contract ? `${s.contract.number} · ${s.contract.name}` : null },
          { label: 'Service levels', value: ticket.contract?.slaPolicyName ?? ticket.slaPolicy?.name ?? null },
          { label: 'Service', value: ticket.service?.name, hidden: !ticket.service },
        ]}
      />
    </RailCard>
  );
}

/**
 * What happens next, on the first visit after the ticket was raised (`?created=1`; the form redirects here):
 * the number and the summary, the priority with the two answers it came from, the response and resolution
 * targets as times with the policy and the contract, who handles it (the team by name, or the service when
 * the provider keeps team names private; never the engineer until assigned), whether an approval is waited
 * for, and what the requester can do. Dismiss rewrites the URL without the key, so a reload or a shared link
 * opens the plain ticket. The same four lines go out in the `ticket.created` e-mail.
 */
function CreatedPanel({ ticket, onDismiss }: { ticket: PortalTicket; onDismiss: () => void }) {
  const email = useAuthStore((s) => s.user?.email);
  const response = ticket.slas.find((m) => m.metric === 'response');
  const resolution = ticket.slas.find((m) => m.metric === 'resolution');
  const impactWords = ticket.impact ? IMPACT_WORDS[ticket.impact.key]?.label ?? ticket.impact.label : null;
  const urgencyWords = ticket.urgency ? URGENCY_WORDS[ticket.urgency.key]?.label ?? ticket.urgency.label : null;
  const policy = [ticket.contract?.slaPolicyName ?? ticket.slaPolicy?.name, ticket.contract?.name ?? ticket.scope.contract?.name].filter(Boolean).join(' · ');
  const approval = ticket.approvalStatus === 'pending' ? 'Waiting for one of your organisation’s approvers before work starts.' : ticket.approvalStatus && ticket.approvalStatus !== 'none' ? `Approval: ${ticket.approvalStatus.replace(/_/g, ' ')}.` : 'No approval needed.';
  const handledBy = ticket.handledBy ?? (ticket.team ? ticket.team.name : ticket.service ? `our ${ticket.service.name} team` : 'our service desk');
  return (
    <section className="card relative overflow-hidden px-4 py-3" data-testid="ticket-created-panel" aria-label="What happens next">
      <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-emerald-500" aria-hidden />
      <div className="flex items-start gap-3">
        <span className="h-8 w-8 rounded-md bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0" aria-hidden>
          <PartyPopper className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1 flex flex-col gap-1.5 text-[13px]">
          <p className="font-semibold text-[14px] leading-snug" data-testid="created-headline">
            {ticket.number} raised <span className="font-normal text-muted">— {ticket.title}</span>
          </p>
          {ticket.priority && (
            <p data-testid="created-priority">
              Priority <span className="font-medium">{ticket.priority.label}</span>
              {impactWords && urgencyWords ? <span className="text-muted">, from who is affected ({impactWords}) and how urgent ({urgencyWords})</span> : null}
            </p>
          )}
          {(response || resolution) && (
            <p data-testid="created-targets">
              {response && <span>First response <span className="font-medium" title={fmtDateTime(response.dueAt)}>{relativeTime(response.dueAt)}</span></span>}
              {response && resolution && <span className="text-subtle"> · </span>}
              {resolution && <span>resolution by <span className="font-medium">{fmtDateTime(resolution.dueAt)}</span></span>}
              {policy && <span className="text-muted"> ({policy})</span>}
            </p>
          )}
          <p data-testid="created-handled-by">
            Handled by <span className="font-medium">{handledBy}</span>. <span className="text-muted">{approval}</span>
          </p>
          <p className="text-muted">What you can do: reply here any time, add screenshots or files{email ? <>; we e-mail every update to <span className="text-default">{email}</span></> : null}.</p>
        </div>
        <button type="button" onClick={onDismiss} className="text-subtle hover:text-default inline-flex items-center justify-center h-8 w-8 -mr-2 shrink-0" aria-label="Dismiss" data-testid="created-dismiss">
          <X className="h-4 w-4" />
        </button>
      </div>
    </section>
  );
}

function ReasonDialog({ open, title, label, confirmLabel, required, busy, onClose, onSubmit, intro }: { open: boolean; title: string; label: string; confirmLabel: string; required?: boolean; busy?: boolean; onClose: () => void; onSubmit: (text: string) => Promise<unknown>; intro?: string }) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (open) setText('');
  }, [open]);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} disabled={required && !text.trim()} onClick={() => void onSubmit(text.trim())}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {intro && <div className="text-[13px] text-muted mb-3">{intro}</div>}
      <Field label={label} required={required}>
        <Textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
    </Dialog>
  );
}

export default function PortalTicketDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const setAssistantContext = useUiStore((s) => s.setAssistantContext);
  const ticketQ = useQuery({ queryKey: pk.ticket(id), queryFn: () => portalApi.ticket(id), enabled: !!id, refetchInterval: 60_000 });
  const ticket = ticketQ.data;

  useEffect(() => {
    if (ticket) setAssistantContext({ label: ticket.number, entityType: 'ticket', entityId: ticket.id });
    return () => setAssistantContext(null);
  }, [ticket?.id, ticket?.number, setAssistantContext, ticket]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: pk.ticket(id) });
    qc.invalidateQueries({ queryKey: ['portal', 'tickets'] });
    qc.invalidateQueries({ queryKey: pk.me });
    qc.invalidateQueries({ queryKey: pk.approvals });
  };
  // A reply with files: the files go up first (always visible to the customer's own organisation), then the note naming them.
  const comment = useMutation({
    mutationFn: (input: { body: string; files: File[] }) => commentWithAttachments({ text: input.body, files: input.files, target: { entityType: 'ticket', entityId: id, customerVisible: true }, post: (body) => portalApi.comment(id, body) }),
    onSuccess: (outcome) => {
      // A reply on a ticket that was waiting on the customer sends it back to the service desk (the API changes the status).
      if (ticketQ.data?.status?.key === 'pending_customer') toast.success('Thanks — your reply is with the service desk and the ticket is back in progress');
      invalidate();
      if (outcome.ok.length) qc.invalidateQueries({ queryKey: attachmentsQueryKey('ticket', id) });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const reopen = useMutation({ mutationFn: (reason: string) => portalApi.reopen(id, reason), onSuccess: () => { toast.success('Ticket reopened'); setDialog(null); invalidate(); }, onError: (e: Error) => toast.error(e.message) });
  const confirm = useMutation({ mutationFn: (text: string) => portalApi.confirmClose(id, text), onSuccess: () => { toast.success('Thanks — the ticket is closed'); setDialog(null); invalidate(); }, onError: (e: Error) => toast.error(e.message) });
  const decide = useMutation({
    mutationFn: (v: { approvalId: string; decision: 'approved' | 'rejected' }) => portalApi.decide(id, v.approvalId, v.decision, approvalComment),
    onSuccess: (_r, v) => { toast.success(v.decision === 'approved' ? 'Request approved' : 'Request rejected'); setApprovalComment(''); invalidate(); },
    onError: (e: Error) => toast.error(e.message),
  });
  // The satisfaction rating: one answer per ticket; the dashboards and the "To rate" list change with it.
  const rate = useMutation({
    mutationFn: (b: { rating: number; comment: string | null }) => surveysApi.answer(id, b),
    onSuccess: () => { toast.success('Thank you for the rating'); invalidate(); qc.invalidateQueries({ queryKey: ['dashboards'] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const [dialog, setDialog] = useState<null | 'reopen' | 'confirm'>(null);
  const [approvalComment, setApprovalComment] = useState('');
  const entries = useMemo(() => (ticket?.timeline ?? []).map(fromTimeline), [ticket?.timeline]);
  // ?survey=1 (the notification and the email for signed-in users) lands on the rating card once per ticket, not after every refetch.
  const [search, setSearch] = useSearchParams();
  const wantsSurvey = search.get('survey') === '1';
  // The confirmation after raising a ticket; dismissing it rewrites the URL without the key.
  const justCreated = search.get('created') === '1';
  const dismissCreated = () => {
    const next = new URLSearchParams(search);
    next.delete('created');
    setSearch(next, { replace: true });
  };
  const ticketId = ticket?.id;
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!wantsSurvey || !ticketId || scrolledTo.current === ticketId) return;
    scrolledTo.current = ticketId;
    document.getElementById('survey-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [wantsSurvey, ticketId]);

  if (ticketQ.isLoading) return <LoadingBlock label="Loading ticket…" />;
  if (ticketQ.isError || !ticket) return <ErrorBlock error={ticketQ.error} retry={() => ticketQ.refetch()} />;

  const cat = ticket.status?.category ?? 'open';
  const isResolved = cat === 'resolved';
  const closedLike = cat === 'closed' || cat === 'cancelled';
  const ended = isResolved || closedLike;
  const a = ticket.actions;
  // The rating card: shown while the customer may rate, and afterwards with the answer; a pending survey the customer can no longer answer reads as closed.
  const sv = ticket.survey;
  const surveyState = sv && sv.status !== 'none' ? { status: sv.status === 'pending' && !a.rate ? ('expired' as const) : sv.status, rating: sv.rating, comment: sv.comment, answeredAt: sv.answeredAt, expiresAt: sv.expiresAt } : { status: 'none' as const, rating: null, answeredAt: null };
  const showSurvey = !!sv && sv.status !== 'cancelled' && (a.rate || sv.status === 'answered');
  const fmtValue = (v: unknown) => (v === true ? 'Yes' : v === false ? 'No' : v === null || v === undefined || v === '' ? null : Array.isArray(v) ? v.join(', ') : String(v));
  const who = ticket.assignee ? `${ticket.assignee.firstName ?? ticket.assignee.name}${ticket.team ? ` · ${ticket.team.name}` : ''}` : ticket.team?.name ?? null;

  // ---- header: the one or two things a customer can do, plus a short state line
  const primary = (
    <>
      {a.confirmClose && <Button size="sm" icon={<CheckCircle2 className="h-3.5 w-3.5" />} onClick={() => setDialog('confirm')}>Confirm it&apos;s fixed</Button>}
      {a.reopen && <Button size="sm" variant="outline" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => setDialog('reopen')}>Reopen</Button>}
    </>
  );
  const controls = (
    <>
      <TicketStatusBadge status={ticket.status} />
      <PriorityBadge priority={ticket.priority} />
      {ticket.category && <Badge color="slate" className="whitespace-normal text-left">{ticket.pathLabel ?? ticket.category.label}</Badge>}
      {ticket.status?.key === 'pending_customer' && <Badge color="amber">Waiting for your reply</Badge>}
      {ticket.approvalStatus && ticket.approvalStatus !== 'none' && <Badge color={ticket.approvalStatus === 'approved' ? 'green' : ticket.approvalStatus === 'rejected' ? 'red' : 'amber'}>Approval: {ticket.approvalStatus}</Badge>}
      {isResolved && a.confirmClose && <span className="text-[12.5px] text-emerald-700">Confirm the fix to close, or reopen if it still fails · closes automatically after a few days</span>}
      {closedLike && !a.reopen && ticket.resolvedAt && <span className="text-[12.5px] text-muted">Reopen window of {a.reopenWindowDays} days has passed · raise a new ticket if it returns</span>}
    </>
  );

  // ---- form: what it is about and who has it (Details), then the text, files and the outcome
  const sections: FormSection[] = [
    {
      key: 'details',
      title: 'Details',
      fields: [
        { label: 'Raised by', value: ticket.requester ? (ticket.isMine ? `You (${ticket.requester.name})` : ticket.requester.name) : ticket.requesterContact?.name },
        { label: 'Site', value: ticket.site?.name },
        { label: 'Service', value: ticket.service?.name },
        { label: 'Type', value: ticket.typeLabel },
        { label: 'Category', value: ticket.pathLabel ?? ticket.category?.label },
        { label: 'Affected', value: [...ticket.cis.map((c) => c.name), ...ticket.assets.map((x) => `${x.name} (${x.tag})`)].join(', '), hidden: !ticket.cis.length && !ticket.assets.length },
      ],
      right: [
        { label: 'Status', value: <TicketStatusBadge status={ticket.status} /> },
        { label: 'Priority', value: <PriorityBadge priority={ticket.priority} /> },
        { label: 'Engineer', value: who ?? <span className="text-muted">Being assigned</span> },
        { label: 'Raised', value: <span title={fmtDateTime(ticket.createdAt)}>{fmtDateTime(ticket.createdAt)}</span> },
        { label: 'Last update', value: <span title={fmtDateTime(ticket.lastActivityAt)}>{relativeTime(ticket.lastActivityAt)}</span> },
        { label: 'Due', value: ticket.dueAt ? fmtDateTime(ticket.dueAt) : null, hidden: !ticket.dueAt || ended },
        { label: 'Resolved', value: ticket.resolvedAt ? fmtDateTime(ticket.resolvedAt) : null, hidden: !ticket.resolvedAt },
        { label: 'Closed', value: ticket.closedAt ? fmtDateTime(ticket.closedAt) : null, hidden: !ticket.closedAt },
      ],
    },
    // A known issue the ticket is linked to: the customer wording only.
    {
      key: 'known-issue',
      title: 'Known issue',
      description: ticket.knownError?.linked?.title,
      hidden: !ticket.knownError?.linked,
      columns: 1,
      actions: ticket.knownError?.linked ? <Link to={`/knowledge/known-errors/${ticket.knownError.linked.id}`} className="text-[12px] text-brand-700 hover:underline">Read more</Link> : undefined,
      fields: [
        { label: 'What you may notice', kind: 'prose', value: ticket.knownError?.linked?.summary ?? '' },
        { label: 'In the meantime', kind: 'prose', value: ticket.knownError?.linked?.workaround ?? '' },
      ],
    },
    {
      key: 'resolution',
      title: 'Resolution',
      hidden: !ended || (!ticket.resolutionNotes && !ticket.resolutionCode),
      fields: [
        { label: 'What we did', kind: 'prose', value: ticket.resolutionNotes ?? '', span: 2 },
        { label: 'Resolution code', value: ticket.resolutionCode?.label, hidden: !ticket.resolutionCode },
        { label: 'Fixed on', value: ticket.resolvedAt ? fmtDateTime(ticket.resolvedAt) : null, hidden: !ticket.resolvedAt },
      ],
    },
    {
      key: 'description',
      title: 'Description',
      columns: 1,
      fields: [{ label: 'Description', kind: 'prose', value: ticket.description ?? '' }],
    },
    {
      key: 'request',
      title: 'Request details',
      description: ticket.catalogItem?.name,
      hidden: ticket.form.length === 0,
      fields: ticket.form.map((f): FieldDef => ({ label: f.label, value: fmtValue(f.value), kind: f.type === 'textarea' ? 'prose' : 'text', span: f.type === 'textarea' ? 2 : 1 })),
    },
    {
      key: 'attachments',
      fields: [],
      children: (
        <div className="py-2.5">
          <AttachmentsSection entityType="ticket" entityId={ticket.id} canUpload={a.comment || ticket.attachments.canUpload} showVisibility={false} />
        </div>
      ),
    },
    // A change ticket: the window only; plans, risk, CAB and conflicts stay internal.
    {
      key: 'planned-window',
      title: 'Planned window',
      columns: 2,
      hidden: !ticket.change,
      fields: [
        { label: 'Scheduled start', value: ticket.change?.scheduledStart ? fmtDateTime(ticket.change.scheduledStart) : <span className="text-muted">To be scheduled</span> },
        { label: 'Scheduled end', value: ticket.change?.scheduledEnd ? fmtDateTime(ticket.change.scheduledEnd) : null, hidden: !ticket.change?.scheduledEnd },
        { label: 'Expected downtime', value: ticket.change?.downtimeExpectedMinutes != null ? (ticket.change.downtimeExpectedMinutes ? fmtDuration(ticket.change.downtimeExpectedMinutes) : 'None expected') : null, hidden: ticket.change?.downtimeExpectedMinutes == null },
        { label: 'Type', value: ticket.change?.changeType === 'emergency' ? <Badge color="red">Emergency</Badge> : ticket.change?.changeType === 'standard' ? 'Standard' : 'Normal' },
        { label: 'Actual start', value: ticket.change?.actualStart ? fmtDateTime(ticket.change.actualStart) : null, hidden: !ticket.change?.actualStart },
        { label: 'Actual end', value: ticket.change?.actualEnd ? fmtDateTime(ticket.change.actualEnd) : null, hidden: !ticket.change?.actualEnd },
      ],
    },
  ];

  const pending = a.approve ? ticket.pendingForMe[0] : undefined;
  const details = (
    <>
      <SlaCard slas={ticket.slas} policyName={ticket.slaPolicy?.name ?? null} fulfilment={ticket.fulfilment} />
      <ScopeCard ticket={ticket} />
      {ticket.approvals.length > 0 && (
        <RailCard title={<><ClipboardCheck className="h-3.5 w-3.5 text-subtle" /> Approval</>}>
          <div className="flex flex-col gap-2">
            {ticket.approvals.map((ap) => (
              <div key={ap.id} className="text-[12.5px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{ap.stepName ?? `Step ${ap.step}`}</span>
                  <Badge color={{ pending: 'amber', approved: 'green', rejected: 'red' }[ap.status] ?? 'slate'}>{ap.status}</Badge>
                </div>
                <div className="text-muted">
                  {ap.status === 'pending' ? `Waiting for ${ap.approverLabel}` : `${ap.decidedByName ?? ap.approverLabel}${ap.decidedAt ? ` · ${fmtDateTime(ap.decidedAt)}` : ''}`}
                </div>
                {ap.comment && <div className="text-muted italic">“{ap.comment}”</div>}
              </div>
            ))}
            {pending && (
              <div className="mt-1 pt-2 border-t border-default">
                <Textarea value={approvalComment} onChange={(e) => setApprovalComment(e.target.value)} placeholder="Comment (optional)" className="min-h-[56px] text-[12.5px]" />
                <div className="flex gap-2 mt-2">
                  <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} loading={decide.isPending} onClick={() => decide.mutate({ approvalId: pending.id, decision: 'approved' })}>
                    Approve
                  </Button>
                  <Button size="sm" variant="danger" icon={<X className="h-3.5 w-3.5" />} loading={decide.isPending} onClick={() => decide.mutate({ approvalId: pending.id, decision: 'rejected' })}>
                    Reject
                  </Button>
                </div>
              </div>
            )}
          </div>
        </RailCard>
      )}
    </>
  );

  return (
    <>
      <RecordLayout
        header={
          <RecordHeader
            crumbs={[{ label: 'My tickets', to: '/portal/tickets' }, { label: ticket.number }]}
            number={ticket.number}
            title={ticket.title}
            badges={
              <>
                <TypeBadge type={ticket.type} />
                {ticket.isMajor && <Badge color="red" className="gap-1"><Flame className="h-3 w-3" /> Major incident</Badge>}
                {ticket.reopenCount > 0 && <Badge color="slate">Reopened ×{ticket.reopenCount}</Badge>}
              </>
            }
            controls={controls}
            primary={primary}
            createdAt={ticket.createdAt}
            createdBy={ticket.requester ? (ticket.isMine ? 'you' : ticket.requester.name) : ticket.requesterContact?.name ?? null}
            updatedAt={ticket.updatedAt}
          >
            <RecordRibbon items={glance(ticket)} columns={4} />
            {ticket.type === 'request' && <FulfilmentLine fulfilment={ticket.fulfilment} />}
          </RecordHeader>
        }
        main={
          <>
            {justCreated && <CreatedPanel ticket={ticket} onDismiss={dismissCreated} />}
            {showSurvey && sv && (
              <SurveyCard id="survey-card" compact question={sv.question} commentPrompt={sv.commentPrompt} state={surveyState} onRate={a.rate ? (r, c) => rate.mutateAsync({ rating: r, comment: c }) : undefined} busy={rate.isPending} />
            )}
            <RecordForm sections={sections} />
          </>
        }
        aside={
          <RailTabs
            tabs={[
              {
                key: 'activity',
                label: 'Conversation',
                icon: MessageSquare,
                badge: entries.length,
                content: (
                  <ActivityStream
                    title="Conversation"
                    entries={entries}
                    emptyText="No updates yet."
                    maxHeight="calc(100vh - 220px)"
                    composer={a.comment ? { canComment: true, canWorkNote: false, canAttach: true, submitting: comment.isPending, placeholder: 'Write a reply to the service desk…', hints: { comment: 'Sent to the service desk' }, onSubmit: (v) => comment.mutateAsync({ body: v.body, files: v.files }) } : undefined}
                  />
                ),
              },
              { key: 'details', label: 'Details', icon: Info, content: details },
            ]}
          />
        }
      />

      <ReasonDialog open={dialog === 'reopen'} onClose={() => setDialog(null)} title={`Reopen ${ticket.number}`} label="What is still wrong?" confirmLabel="Reopen ticket" required busy={reopen.isPending} onSubmit={(t) => reopen.mutateAsync(t)} />
      <ReasonDialog open={dialog === 'confirm'} onClose={() => setDialog(null)} title="Confirm the fix" intro={`Closes the ticket in your name; you can reopen it within ${a.reopenWindowDays} days if the problem returns.`} label="Comment (optional)" confirmLabel="Yes, it's fixed" busy={confirm.isPending} onSubmit={(t) => confirm.mutateAsync(t)} />
    </>
  );
}

// ---------------------------------------------------------------- at a glance

/** What a customer checks first: how long it has been open, whether we have replied, when it is due, when it was fixed. */
function glance(ticket: PortalTicket): { label: string; value: string; tone?: 'good' | 'warn' | 'bad'; hint?: string }[] {
  const ended = ticket.resolvedAt ?? ticket.closedAt ?? null;
  const age = minutesBetween(ticket.createdAt, ended ?? new Date());
  const firstResponse = ticket.firstResponseAt ? minutesBetween(ticket.createdAt, ticket.firstResponseAt) : null;
  const overdue = !!ticket.dueAt && !ended && new Date(ticket.dueAt) < new Date();
  return [
    { label: ended ? 'Time to fix' : 'Open for', value: fmtDuration(age) },
    { label: 'First reply', value: firstResponse === null ? (ended ? '—' : 'pending') : fmtDuration(firstResponse), tone: firstResponse === null && !ended ? 'warn' : undefined, hint: ticket.firstResponseAt ? fmtDateTime(ticket.firstResponseAt) : undefined },
    { label: 'Due', value: ended ? '—' : ticket.dueAt ? relativeTime(ticket.dueAt) : '—', tone: overdue ? 'bad' : undefined, hint: ticket.dueAt ? fmtDateTime(ticket.dueAt) : undefined },
    { label: 'Last update', value: relativeTime(ticket.lastActivityAt), hint: fmtDateTime(ticket.lastActivityAt) },
  ];
}
