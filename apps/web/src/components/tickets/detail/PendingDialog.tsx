import { useEffect, useState } from 'react';
import { Dialog, Button, Field, Select, Textarea, Checkbox, Input } from '@/components/ui';
import { reasonRequiredFor, useLifecycleSettings } from '@/hooks/useLookups';
import { pauseWords, type PauseRule, type PendingBody, type TicketPending, type WaitingOn } from '../types';
import { pendingBodyOf, pendingFormDefaults, pendingParty, type PendingTarget } from './pendingForm';

export type { PendingTarget };

const HOLD_CHOICES: { value: WaitingOn; label: string }[] = [
  { value: 'agreement', label: 'Agreed with the customer' },
  { value: 'internal', label: 'Internal (resources, another team)' },
];

/**
 * Putting a ticket on hold: the party waited on is always recorded and the reason is required
 * only when the lifecycle setting says (by default for a customer wait, where the reason is the
 * message the customer reads); On Hold asks who the hold waits on (agreed with the customer, or
 * internal); a supplier or change wait takes a reference; "Tell the customer" posts the reason as
 * a reply they can read (on by default for a customer wait, never for an internal hold). The line
 * under the form says which clocks stop, from the ticket's SLA policy (`pauseRule`); the boards
 * and the bulk bar carry no policy and say the policy decides.
 *
 * Rewrite mode (`initial`, the wait the ticket is already in): the fields are prefilled from the
 * pending block, the title reads "Edit the wait on {number}", the status is the current one and
 * the API treats the same-status call as a rewrite of the block; "Tell the customer" starts as the
 * block records it, so a corrected date keeps the reason the customer could already read, and an
 * unchanged reason is left out of the body so the timeline gets no second copy (`pendingForm.ts`).
 * `note` prefills the reason from a work note the engineer wrote first ("Note and wait for a
 * supplier…").
 */
export function PendingDialog({ open, onClose, onSubmit, busy, ticketNumber, status, count, pauseRule, initial, note }: { open: boolean; onClose: () => void; onSubmit: (body: PendingBody) => void; busy: boolean; ticketNumber: string; status: PendingTarget | null; /** The bulk bar: how many tickets the one reason applies to. */ count?: number; /** The record: the clock rule of the ticket's SLA policy; absent on the boards and the bulk bar. */ pauseRule?: PauseRule | null; /** Rewrite mode: the wait the ticket is in, prefilled. */ initial?: TicketPending | null; /** The composer's note, offered as the reason. */ note?: string | null }) {
  const settings = useLifecycleSettings();
  const [reason, setReason] = useState('');
  const [waitingOn, setWaitingOn] = useState<WaitingOn | ''>('');
  const [expectedAt, setExpectedAt] = useState('');
  const [reference, setReference] = useState('');
  const [tell, setTell] = useState(false);
  const rewrite = !!initial;
  const party: WaitingOn | '' = status ? pendingParty(status, { waitingOn }) : '';
  useEffect(() => {
    if (open) {
      const d = pendingFormDefaults(status, initial, note);
      setReason(d.reason);
      setWaitingOn(d.waitingOn);
      setExpectedAt(d.expectedAt);
      setReference(d.reference);
      setTell(d.tell);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, status?.id, initial]);
  if (!status) return null;
  const isHold = status.key === 'on_hold';
  const internal = party === 'internal';
  const takesReference = status.key === 'pending_vendor' || status.key === 'pending_change';
  const reasonRequired = reasonRequiredFor(settings, party || null);
  const ready = (!reasonRequired || reason.trim().length > 0) && (!isHold || !!waitingOn);
  const slaLine = !status.pausesSla ? 'Clocks keep running: this status does not pause the SLA.' : pauseRule ? pauseWords(pauseRule, party) : "Clocks pause as the ticket's SLA policy says.";
  const submit = () => onSubmit(pendingBodyOf(status, { reason, waitingOn, expectedAt, reference, tell }, initial));
  const title = rewrite ? `Edit the wait on ${ticketNumber}` : `Put ${count ? `${count} ticket${count > 1 ? 's' : ''}` : ticketNumber} on hold · ${status.label}`;
  return (
    <Dialog open={open} onClose={onClose} title={title} width="max-w-md" footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={submit} disabled={!ready} loading={busy} data-testid="pending-submit">{rewrite ? 'Save' : status.label}</Button></>}>
      <div className="flex flex-col gap-3" data-testid="pending-dialog" data-mode={rewrite ? 'rewrite' : 'enter'}>
        <Field label="Reason" required={reasonRequired} hint={reasonRequired ? 'What is being waited for; shown on the record and the timeline.' : 'Optional: what is being waited for; shown on the record and the timeline.'}>
          <Textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} className="min-h-[90px]" placeholder={status.key === 'pending_customer' ? 'What the customer needs to send or confirm' : 'What the ticket is waiting for'} data-testid="pending-reason" />
        </Field>
        {isHold && (
          <Field label="Waiting on" required hint="An agreed hold stops the clocks; an internal hold keeps them running and is not shown to the customer.">
            <Select value={waitingOn} onChange={(e) => setWaitingOn(e.target.value as WaitingOn | '')} placeholder="Choose…" options={HOLD_CHOICES} data-testid="pending-waiting-on" />
          </Field>
        )}
        <Field label="Expected by" hint="Optional: when the wait is expected to end.">
          <Input type="date" value={expectedAt} onChange={(e) => setExpectedAt(e.target.value)} data-testid="pending-expected" />
        </Field>
        {takesReference && (
          <Field label="Reference" hint={status.key === 'pending_vendor' ? "The supplier's or third party's ticket or case number (staff only)." : 'The change number (staff only).'}>
            <Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={200} data-testid="pending-reference" />
          </Field>
        )}
        <Field hint={internal ? 'Kept as a work note: an internal hold is not shown to the customer.' : tell ? (rewrite ? 'Shown to the customer; a changed reason is posted as a reply they can read.' : 'Posted as a reply the customer can read.') : rewrite ? 'Kept internal; a changed reason is posted as a work note.' : 'Kept as a work note.'}>
          <Checkbox label="Tell the customer" checked={internal ? false : tell} disabled={internal} onChange={(e) => setTell(e.target.checked)} data-testid="pending-tell" />
        </Field>
        <p className="text-[12.5px] text-muted" data-testid="pending-sla-line">{slaLine}</p>
      </div>
    </Dialog>
  );
}
