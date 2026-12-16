import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Sparkles } from 'lucide-react';
import { Dialog, Button, Field, MissingLine, Select, Textarea } from '@/components/ui';
import { useEnforcement, useLookups } from '@/hooks/useLookups';
import type { ScopeStatus, TicketDetail } from '../types';
import { RESOLVE_KEY, stateRequirements, statusFor, type NextActionSettings } from './nextAction';

/** What the resolve dialog sends: the code and the notes, and whether the viewer takes the ticket first (*Assign to me and resolve*). */
export interface ResolveInput {
  resolutionCodeId: string | null;
  resolutionNotes: string;
  /** The ticket is unassigned and the viewer may assign: the page assigns them before the move, so first-contact resolution stays one step under the engineer rule. */
  assignToMe?: boolean;
}

/**
 * Resolve, Fulfil or Mark implemented: the resolution code (incidents, requests and problems; a change's outcome is its
 * status) and the notes, marked under `enforcement.resolution_code_required` and `enforcement.resolution_notes_required`.
 * While the code rule is on nothing is preselected (the mark and the missing line do the work; a preselected default
 * would satisfy the rule unseen); relaxed, the default code is proposed as before. The notes are always needed on this
 * path (`POST /tickets/:id/resolve` takes them; relaxed, a comment stands in on the status path alone). The submit stays
 * disabled with the "Missing: …" line until the dialog has what the move needs, and the line also names what the
 * ticket itself still lacks (a classification, an engineer, open tasks) when the dialog was reached from a board drop.
 */
export function ResolveDialog({ open, onClose, onSubmit, busy, ticket, settings, onDraftNotes }: { open: boolean; onClose: () => void; onSubmit: (v: ResolveInput) => void; busy: boolean; ticket: TicketDetail; /** The banner's settings (`nextActionSettingsOf`); the record's rules read through them. */ settings: NextActionSettings; /** Grady writes the notes from the work notes (staff with the draft feature). */ onDraftNotes?: () => Promise<{ notes: string; aiGenerated: boolean }> }) {
  const { options } = useLookups();
  const enf = useEnforcement();
  const codes = options('resolution_code');
  const codeRule = enf['enforcement.resolution_code_required'];
  const asksCode = ticket.type !== 'change';
  const [code, setCode] = useState('');
  const [notes, setNotes] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [drafted, setDrafted] = useState<boolean | null>(null);
  useEffect(() => {
    if (open) {
      setCode(codeRule ? '' : codes.find((c) => c.isDefault)?.id ?? '');
      setNotes(ticket.resolutionNotes ?? '');
      setDrafted(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // The move's requirements as the menu and the banner compute them: the blocking ones (the ticket must carry them first) and the engineer rule the dialog meets itself.
  const target = statusFor(ticket.statuses, RESOLVE_KEY[ticket.type], 'resolved');
  const requirements = target ? stateRequirements(ticket, target, settings) : [];
  const selfAssign = requirements.some((r) => r.selfAssign);
  const missing = [
    ...(asksCode && codeRule && !code ? ['a resolution code'] : []),
    ...(!notes.trim() ? ['resolution notes'] : []),
    ...requirements.filter((r) => r.blocking).map((r) => r.label),
  ];
  const draft = async () => {
    if (!onDraftNotes || drafting) return;
    setDrafting(true);
    try {
      const r = await onDraftNotes();
      setNotes(r.notes);
      setDrafted(r.aiGenerated);
    } catch (err) {
      toast.error((err as Error).message || 'Could not draft the notes');
    } finally {
      setDrafting(false);
    }
  };
  const verb = ticket.type === 'request' ? 'Fulfil' : ticket.type === 'change' ? 'Mark implemented' : 'Resolve';
  const submitLabel = selfAssign ? `Assign to me and ${verb === 'Mark implemented' ? 'mark implemented' : verb.toLowerCase()}` : verb;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`${verb} ${ticket.number}`}
      footer={
        <>
          <MissingLine items={missing} className="flex-1 min-w-0" testId="resolve-missing" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => onSubmit({ resolutionCodeId: code || null, resolutionNotes: notes.trim(), ...(selfAssign ? { assignToMe: true } : {}) })} disabled={missing.length > 0} loading={busy} data-testid="resolve-submit">{submitLabel}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {asksCode && (
          <Field label="Resolution code" rule="enforcement.resolution_code_required" hint={codes.length ? undefined : NO_CODES('Resolution codes')}>
            <Select value={code} onChange={(e) => setCode(e.target.value)} placeholder={codeRule ? 'Pick a code…' : '—'} options={codes.map((c) => ({ value: c.id, label: c.label }))} data-testid="resolve-code" />
          </Field>
        )}
        <Field label={<span className="inline-flex items-center gap-2">Resolution notes{onDraftNotes && <Button size="sm" variant="ghost" className="h-6 px-1.5" icon={<Sparkles className="h-3 w-3" />} loading={drafting} onClick={() => void draft()}>Write with Grady</Button>}</span>} rule="enforcement.resolution_notes_required" required /* ui-lint: schema-required (POST /resolve takes the notes; relaxed, a comment stands in on the status path alone) */ hint={drafted === null ? 'Visible to the customer and included in the resolution email.' : drafted ? 'Drafted by Grady from the work notes. Check it before resolving.' : 'Assembled from the work notes (the AI provider is not configured). Check it before resolving.'}>
          <Textarea autoFocus value={notes} onChange={(e) => setNotes(e.target.value)} className="min-h-[110px]" placeholder="What was done to resolve the issue" />
        </Field>
      </div>
    </Dialog>
  );
}

/** Why a required code cannot be picked: every option of its list is inactive (an administrator's edit), said rather than leaving an empty picker. */
const NO_CODES = (list: string) => `No codes are active: an administrator adds them under Administration → Options → ${list}.`;

/**
 * One comment, with a closure code when `codes` are given (Close and Cancel, on the record and on the boards). The code
 * is marked under `enforcement.close_code_required` with nothing preselected while the rule is on (relaxed, the API's
 * default code applies and the placeholder says so); the comment's mark follows the lifecycle setting the caller reads
 * (`required`). The submit stays disabled with the "Missing: …" line until both are given; `blockers` names what the
 * ticket itself must carry first (open tasks before closing), which a board drop can reach this dialog with.
 */
export function CommentDialog({ open, onClose, onSubmit, busy, title, label = 'Comment', confirmLabel = 'Confirm', danger, required, requiredLabel = 'a reason', codes, blockers = [] }: { open: boolean; onClose: () => void; onSubmit: (v: { comment: string; codeId: string | null }) => void; busy: boolean; title: string; label?: string; confirmLabel?: string; danger?: boolean; /** The comment is mandatory (a lifecycle setting such as `tickets.cancel_comment_required`, or the step's own rule). */ required?: boolean; /** The comment's words on the missing line ("a reason", "a note"). */ requiredLabel?: string; codes?: { id: string; label: string }[]; /** Blocking requirements of the move the dialog performs, named on the missing line and holding the submit. */ blockers?: readonly string[] }) {
  const enf = useEnforcement();
  const codeRule = !!codes && enf['enforcement.close_code_required'];
  const [comment, setComment] = useState('');
  const [code, setCode] = useState('');
  useEffect(() => {
    if (open) {
      setComment('');
      setCode('');
    }
  }, [open]);
  const missing = [...(codeRule && !code ? ['a closure code'] : []), ...(required && !comment.trim() ? [requiredLabel] : []), ...blockers];
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-md"
      footer={
        <>
          <MissingLine items={missing} className="flex-1 min-w-0" testId="comment-missing" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={() => onSubmit({ comment: comment.trim(), codeId: code || null })} disabled={missing.length > 0} loading={busy} data-testid="comment-submit">{confirmLabel}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {codes && (codes.length > 0 || codeRule) && (
          <Field label="Closure code" rule="enforcement.close_code_required" hint={codes.length ? undefined : NO_CODES('Closure codes')}>
            <Select value={code} onChange={(e) => setCode(e.target.value)} placeholder={codeRule ? 'Pick a code…' : 'Default'} options={codes.map((c) => ({ value: c.id, label: c.label }))} data-testid="closure-code" />
          </Field>
        )}
        <Field label={label} required={required} /* ui-lint: schema-required (the comment follows the lifecycle setting the caller reads, not an enforcement.* key) */>
          <Textarea autoFocus value={comment} onChange={(e) => setComment(e.target.value)} className="min-h-[90px]" />
        </Field>
      </div>
    </Dialog>
  );
}

export function ScopeDialog({ open, onClose, onSubmit, busy, ticket }: { open: boolean; onClose: () => void; onSubmit: (v: { scopeStatus: ScopeStatus; scopeNote: string }) => void; busy: boolean; ticket: TicketDetail }) {
  const [status, setStatus] = useState<ScopeStatus>(ticket.scopeStatus);
  const [note, setNote] = useState('');
  useEffect(() => {
    if (open) {
      setStatus(ticket.scopeStatus);
      setNote(ticket.scopeClassifiedBy ? ticket.scopeNote ?? '' : '');
    }
  }, [open, ticket]);
  return (
    <Dialog open={open} onClose={onClose} title="Override scope classification" width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={() => onSubmit({ scopeStatus: status, scopeNote: note.trim() })} loading={busy}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="text-[12.5px] text-muted">
          Automatic classification: <span className="font-medium text-default">{ticket.scopeStatus.replace(/_/g, ' ')}</span>
          {ticket.scopeNote && !ticket.scopeClassifiedBy ? ` — ${ticket.scopeNote}` : ''}
        </div>
        <Field label="Scope">
          <Select value={status} onChange={(e) => setStatus(e.target.value as ScopeStatus)} options={[{ value: 'in_scope', label: 'In scope' }, { value: 'out_of_scope', label: 'Out of scope' }, { value: 'unknown', label: 'Unknown' }]} />
        </Field>
        <Field label="Reason" hint="Recorded in the timeline and audit trail. Scope never blocks work on the ticket.">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} className="min-h-[80px]" placeholder="Why is this classification correct?" />
        </Field>
      </div>
    </Dialog>
  );
}
