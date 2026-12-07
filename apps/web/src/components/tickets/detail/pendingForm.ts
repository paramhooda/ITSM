import type { PendingBody, TicketPending, WaitingOn } from '../types';

/** The one shape every entry point hands the pending dialog: the status option's key, label and whether it pauses the clocks. */
export interface PendingTarget {
  id: string;
  key: string;
  label: string;
  pausesSla?: boolean;
}

export const WAIT_BY_KEY: Record<string, WaitingOn> = { pending_customer: 'customer', pending_vendor: 'vendor', pending_change: 'change' };

export interface PendingForm {
  reason: string;
  waitingOn: WaitingOn | '';
  expectedAt: string;
  reference: string;
  tell: boolean;
}

const dateInput = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().slice(0, 10) : '');

/**
 * What the pending dialog opens with. Entering a wait: empty fields, the composer's note as the reason when one was
 * written first, "Tell the customer" on for a customer wait. Rewrite mode (`initial`, the wait the ticket is in): every
 * field prefilled from the block, and "Tell the customer" as the block records it (`reasonVisible`), so saving a
 * corrected date or reference keeps what the customer could already read; the engineer unticks it to make the reason
 * internal, or ticks it to post a new reason as a reply.
 */
export function pendingFormDefaults(status: PendingTarget | null, initial: TicketPending | null | undefined, note: string | null | undefined): PendingForm {
  return {
    reason: initial?.reason ?? note ?? '',
    waitingOn: initial && status?.key === 'on_hold' ? initial.waitingOn : '',
    expectedAt: dateInput(initial?.expectedAt),
    reference: initial?.reference ?? '',
    tell: initial ? initial.reasonVisible : !!status && WAIT_BY_KEY[status.key] === 'customer',
  };
}

/** The party the wait is on: the hold's choice, else derived from the status key (a custom wait is internal). */
export function pendingParty(status: PendingTarget, form: Pick<PendingForm, 'waitingOn'>): WaitingOn | '' {
  return status.key === 'on_hold' ? form.waitingOn : (WAIT_BY_KEY[status.key] ?? 'internal');
}

/**
 * The status body the dialog posts. On a rewrite an unchanged reason is left out of the body: the API keeps the
 * stored one and posts no second copy of it to the timeline. An internal hold never tells the customer.
 */
export function pendingBodyOf(status: PendingTarget, form: PendingForm, initial?: TicketPending | null): PendingBody {
  const isHold = status.key === 'on_hold';
  const takesReference = status.key === 'pending_vendor' || status.key === 'pending_change';
  const internal = pendingParty(status, form) === 'internal';
  const reason = form.reason.trim() || null;
  const unchangedReason = !!initial && reason === (initial.reason?.trim() || null);
  return {
    statusId: status.id,
    ...(unchangedReason ? {} : { pendingReason: reason }),
    ...(isHold && form.waitingOn ? { waitingOn: form.waitingOn } : {}),
    expectedAt: form.expectedAt ? new Date(`${form.expectedAt}T00:00:00Z`).toISOString() : null,
    pendingReference: takesReference && form.reference.trim() ? form.reference.trim() : null,
    tellCustomer: internal ? false : form.tell,
  };
}
