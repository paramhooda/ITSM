import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check, X, Clock, BellRing, Undo2, ChevronRight, UserCheck } from 'lucide-react';
import { Button, Textarea, Badge, Dialog, Field, MissingLine } from '@/components/ui';
import { useEnforcement } from '@/hooks/useLookups';
import { fmtDate, fmtDateTime, relativeTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { APPROVAL_STATUS_COLORS } from '@/lib/statusColors';
import { ticketsApi } from '../api';
import type { Approval, TicketDetail } from '../types';
import { CommentDialog } from './ActionDialogs';
import { approverLabel, currentApproval, type NextActionSettings } from './nextAction';

const STATUS_LABEL: Record<string, string> = { pending: 'Pending', waiting: 'Waiting for the earlier step', approved: 'Approved', rejected: 'Rejected', skipped: 'Skipped', superseded: 'Superseded', cancelled: 'Withdrawn', expired: 'Expired', not_required: 'Pre-approved' };

/**
 * The approval of the ticket, for the rail's Approval group: the current step (its name, the approver, who asked and
 * when, the purpose, the due date, when the approvers were last reminded), **Approve / Reject…** only for an addressee
 * (`canDecide`, the API's `isEligible`), **Approve on behalf…** for a holder of `changes:approve` or `requests:approve`
 * (`ticket.permissions.approve`) who is not an addressee: a customer's phoned decision, recorded as a traced act with
 * a note (`enforcement.approve_on_behalf_note_required`; the activity names the addressee and the decider), **Remind /
 * Withdraw…** for the desk while a step is pending, and the earlier steps and batches collapsed under "History".
 * Mutations invalidate the ticket and the approvals inbox.
 */
export function ApprovalCard({ ticket, settings, isCustomer, compact, onRequest }: { ticket: TicketDetail; settings: Pick<NextActionSettings, 'rejectionNoteRequired'>; isCustomer: boolean; /** No card chrome (inside a rail group). */ compact?: boolean; /** Offered on a rejected or withdrawn request so the desk can ask again from here. */ onRequest?: () => void }) {
  const qc = useQueryClient();
  const enf = useEnforcement();
  const [comment, setComment] = useState('');
  const [deciding, setDeciding] = useState<string | null>(null);
  const [onBehalf, setOnBehalf] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [history, setHistory] = useState(false);
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['tickets', ticket.id] });
    qc.invalidateQueries({ queryKey: ['approvals'] });
  };
  const decide = useMutation({
    mutationFn: (input: { id: string; decision: 'approved' | 'rejected'; onBehalf?: boolean }) => ticketsApi.decide(ticket.id, input.id, { decision: input.decision, comment: comment.trim() || null, ...(input.onBehalf ? { onBehalf: true } : {}) }),
    onSuccess: (_r, v) => {
      toast.success(v.onBehalf ? (v.decision === 'approved' ? 'Approved on behalf of the addressee' : 'Rejected on behalf of the addressee') : v.decision === 'approved' ? 'Approved' : 'Rejected');
      setComment('');
      setDeciding(null);
      setOnBehalf(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const remind = useMutation({ mutationFn: () => ticketsApi.remindApproval(ticket.id), onSuccess: (r) => { toast.success(r.reminded ? 'Approvers reminded' : 'Reminder recorded (no recipient could be reached)'); invalidate(); }, onError: (e: Error) => toast.error(e.message) });
  const withdraw = useMutation({ mutationFn: (reason: string) => ticketsApi.withdrawApproval(ticket.id, { reason: reason || null }), onSuccess: () => { toast.success('Approval request withdrawn'); setWithdrawing(false); invalidate(); }, onError: (e: Error) => toast.error(e.message) });

  const { batch, pending } = currentApproval(ticket.approvals);
  if (!batch.length) return null;
  const canAsk = !isCustomer && (ticket.permissions.update || ticket.permissions.change);
  const noteRequired = settings.rejectionNoteRequired === 'all' || (settings.rejectionNoteRequired === 'portal' && isCustomer);
  // A right holder who is not an addressee decides on behalf: the explicit act, with a note while the rule is on.
  const canOnBehalf = !isCustomer && !!ticket.permissions.approve && !pending?.canDecide;
  const behalfNoteRequired = enf['enforcement.approve_on_behalf_note_required'];
  const behalfMissing = behalfNoteRequired && !comment.trim() ? ['a note'] : [];
  // The step that reads as "current": the pending one, else the last decided one of the latest batch.
  const current = pending ?? batch[0]!;
  const others = batch.filter((a) => a.id !== current.id);
  const older = ticket.approvals.filter((a) => a.status === 'superseded');
  const rows = [...others, ...older];

  const stepLine = (a: Approval) => {
    const who = a.decidedByUser && a.status !== 'pending' && a.status !== 'waiting' ? `${STATUS_LABEL[a.status] ?? a.status} by ${a.decidedByUser.name}${a.decidedAt ? ` · ${fmtDateTime(a.decidedAt)}` : ''}` : STATUS_LABEL[a.status] ?? a.status;
    return `${approverLabel(a, ticket.customer?.name)} · ${who}${a.comment ? ` — "${a.comment}"` : ''}`;
  };

  return (
    <div className={cn(!compact && 'card')} data-testid="approval-card" data-approval-status={ticket.approvalStatus ?? 'none'}>
      <div className={cn(compact ? 'flex flex-col gap-2' : 'px-4 py-3 flex flex-col gap-2')}>
        <div className="flex items-start gap-2 min-w-0">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium truncate">{current.stepName ?? `Step ${current.step}`}</div>
            <div className="text-[12.5px] text-muted">
              {current.status === 'pending' ? <span className="text-default">{`Waiting for ${approverLabel(current, ticket.customer?.name)}`}</span> : approverLabel(current, ticket.customer?.name)}
            </div>
          </div>
          <Badge color={APPROVAL_STATUS_COLORS[current.status] ?? 'slate'} className="shrink-0">
            {current.status === 'pending' && <Clock className="h-3 w-3" />}
            {STATUS_LABEL[current.status] ?? current.status}
          </Badge>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[12px]">
          {current.purpose && (<><dt className="text-muted">Purpose</dt><dd className="min-w-0 break-words">{current.purpose}</dd></>)}
          <dt className="text-muted">Requested</dt>
          <dd><span title={fmtDateTime(current.createdAt)}>{`${current.requestedByUser ? `by ${current.requestedByUser.name} · ` : ''}${relativeTime(current.createdAt)}`}</span></dd>
          {current.dueAt && (<><dt className="text-muted">Due</dt><dd className={cn(current.status === 'pending' && new Date(current.dueAt).getTime() < Date.now() && 'text-red-600')}>{fmtDate(current.dueAt)}</dd></>)}
          {current.remindedAt && (<><dt className="text-muted">Reminded</dt><dd title={fmtDateTime(current.remindedAt)}>{relativeTime(current.remindedAt)}</dd></>)}
          {current.decidedByUser && current.status !== 'pending' && (<><dt className="text-muted">Decided</dt><dd>by {current.decidedByUser.name}{current.decidedAt ? ` · ${fmtDateTime(current.decidedAt)}` : ''}</dd></>)}
          {current.comment && current.status !== 'pending' && (<><dt className="text-muted">Note</dt><dd className="min-w-0 break-words">{current.comment}</dd></>)}
        </dl>
        {current.status === 'pending' && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {current.canDecide && deciding !== current.id && (
              <Button size="sm" onClick={() => setDeciding(current.id)} data-testid="approval-decide">Decide…</Button>
            )}
            {canOnBehalf && (
              <Button size="sm" variant="outline" icon={<UserCheck className="h-3.5 w-3.5" />} onClick={() => { setComment(''); setOnBehalf(current.id); }} data-testid="approval-on-behalf">Approve on behalf…</Button>
            )}
            {canAsk && (
              <>
                <Button size="sm" variant="outline" icon={<BellRing className="h-3.5 w-3.5" />} onClick={() => remind.mutate()} loading={remind.isPending} data-testid="approval-remind">Remind</Button>
                <Button size="sm" variant="ghost" icon={<Undo2 className="h-3.5 w-3.5" />} onClick={() => setWithdrawing(true)} data-testid="approval-withdraw">Withdraw…</Button>
              </>
            )}
          </div>
        )}
        {current.status !== 'pending' && onRequest && canAsk && (ticket.approvalStatus === 'rejected' || ticket.approvalStatus === 'withdrawn') && (
          <div><Button size="sm" variant="outline" onClick={onRequest} data-testid="approval-request-again">Request approval…</Button></div>
        )}
        {deciding === current.id && (
          <div className="flex flex-col gap-2" data-testid="approval-decision">
            <Textarea autoFocus value={comment} onChange={(e) => setComment(e.target.value)} placeholder={noteRequired ? 'Note (required to reject)' : 'Note (optional for approval, recommended for rejection)'} className="min-h-[56px]" data-testid="approval-note" />
            <div className="flex items-center gap-2">
              <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} onClick={() => decide.mutate({ id: current.id, decision: 'approved' })} loading={decide.isPending} data-testid="approval-approve">Approve</Button>
              <Button size="sm" variant="danger" icon={<X className="h-3.5 w-3.5" />} onClick={() => decide.mutate({ id: current.id, decision: 'rejected' })} loading={decide.isPending} disabled={noteRequired && !comment.trim()} title={noteRequired && !comment.trim() ? 'A note is required to reject' : undefined} data-testid="approval-reject">Reject</Button>
              <Button size="sm" variant="ghost" onClick={() => setDeciding(null)}>Cancel</Button>
            </div>
          </div>
        )}
        {rows.length > 0 && (
          <div className="pt-1 border-t border-default/60">
            <button type="button" onClick={() => setHistory((h) => !h)} aria-expanded={history} className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-default" data-testid="approval-history-toggle">
              <ChevronRight className={cn('h-3 w-3 transition-transform', history && 'rotate-90')} /> History <span className="tnum text-subtle">{rows.length}</span>
            </button>
            {history && (
              <ul className="mt-1 flex flex-col gap-1">
                {rows.map((a) => (
                  <li key={a.id} className="flex items-start gap-2 text-[12px] text-muted">
                    <span className="h-5 w-5 rounded-full bg-surface-2 text-[10.5px] font-semibold flex items-center justify-center shrink-0 text-default">{a.step}</span>
                    <span className="min-w-0 break-words"><span className="text-default">{a.stepName ?? `Step ${a.step}`}</span> · {stepLine(a)}{a.purpose && a.status === 'superseded' ? ` · ${a.purpose}` : ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      <CommentDialog open={withdrawing} onClose={() => setWithdrawing(false)} title={`Withdraw the approval request on ${ticket.number}`} confirmLabel="Withdraw" label="Reason (told to the approvers and posted as a work note)" busy={withdraw.isPending} onSubmit={(v) => withdraw.mutate(v.comment)} />
      {/* Approve on behalf: the decision of someone who is not the addressee, said so and noted; the timeline reads "{step} approved on behalf of {addressee} by {name}: {note}". */}
      <Dialog
        open={onBehalf === current.id}
        onClose={() => setOnBehalf(null)}
        title={`Decide on behalf of ${approverLabel(current, ticket.customer?.name)} on ${ticket.number}`}
        width="max-w-md"
        footer={
          <>
            <MissingLine items={behalfMissing} className="flex-1 min-w-0" testId="on-behalf-missing" />
            <Button variant="ghost" onClick={() => setOnBehalf(null)}>Cancel</Button>
            <Button variant="danger" icon={<X className="h-3.5 w-3.5" />} onClick={() => decide.mutate({ id: current.id, decision: 'rejected', onBehalf: true })} loading={decide.isPending} disabled={behalfMissing.length > 0} data-testid="on-behalf-reject">Reject</Button>
            <Button icon={<Check className="h-3.5 w-3.5" />} onClick={() => decide.mutate({ id: current.id, decision: 'approved', onBehalf: true })} loading={decide.isPending} disabled={behalfMissing.length > 0} data-testid="on-behalf-approve">Approve</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3" data-testid="on-behalf-dialog">
          <p className="text-[12.5px] text-muted">You are not the addressee of this step. The decision is recorded as yours, on behalf of {approverLabel(current, ticket.customer?.name)}, and the note says how it reached you (a phone call, an e-mail, a meeting).</p>
          <Field label="How the decision reached you" rule="enforcement.approve_on_behalf_note_required">
            <Textarea autoFocus value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Approved by phone by the customer's IT manager at 14:10; e-mail confirmation to follow" className="min-h-[72px]" data-testid="on-behalf-note" />
          </Field>
        </div>
      </Dialog>
    </div>
  );
}
