import { describe, it, expect } from 'vitest';
import { pendingBodyOf, pendingFormDefaults, type PendingTarget } from './pendingForm';
import type { TicketPending } from '../types';

/** The rules of the pending dialog's form (entry and rewrite), pinned without a DOM: what it opens with and what it posts. */

const PENDING_CUSTOMER: PendingTarget = { id: 's-pc', key: 'pending_customer', label: 'Pending Customer', pausesSla: true };
const PENDING_VENDOR: PendingTarget = { id: 's-pv', key: 'pending_vendor', label: 'Pending Vendor', pausesSla: true };
const ON_HOLD: PendingTarget = { id: 's-oh', key: 'on_hold', label: 'On Hold', pausesSla: true };

const wait = (over: Partial<TicketPending> = {}): TicketPending => ({ reason: 'Please confirm the mailbox name', waitingOn: 'customer', waitingOnLabel: 'the customer', expectedAt: '2025-12-10T00:00:00.000Z', reference: null, reasonVisible: true, setBy: { id: 'u1', name: 'Priya Sharma' }, setAt: '2025-12-07T09:00:00.000Z', slaPausedSince: '2025-12-07T09:00:00.000Z', ...over });

describe('pendingFormDefaults', () => {
  it('entering a customer wait tells the customer by default; a supplier wait does not', () => {
    expect(pendingFormDefaults(PENDING_CUSTOMER, null, null)).toEqual({ reason: '', waitingOn: '', expectedAt: '', reference: '', tell: true });
    expect(pendingFormDefaults(PENDING_VENDOR, null, 'Case opened with the vendor').tell).toBe(false);
    expect(pendingFormDefaults(PENDING_VENDOR, null, 'Case opened with the vendor').reason).toBe('Case opened with the vendor');
  });

  it('rewrite mode prefills every field and keeps "Tell the customer" as the block records it', () => {
    const shown = pendingFormDefaults(PENDING_CUSTOMER, wait(), null);
    expect(shown).toEqual({ reason: 'Please confirm the mailbox name', waitingOn: '', expectedAt: '2025-12-10', reference: '', tell: true });
    const internal = pendingFormDefaults(PENDING_CUSTOMER, wait({ reasonVisible: false }), null);
    expect(internal.tell).toBe(false);
    // The hold's party comes back with it.
    expect(pendingFormDefaults(ON_HOLD, wait({ waitingOn: 'agreement', reasonVisible: false }), null).waitingOn).toBe('agreement');
  });
});

describe('pendingBodyOf', () => {
  it('a rewrite that corrects the date keeps tellCustomer equal to the block and leaves the unchanged reason out of the body', () => {
    const initial = wait();
    const form = { ...pendingFormDefaults(PENDING_CUSTOMER, initial, null), expectedAt: '2025-12-12' };
    const body = pendingBodyOf(PENDING_CUSTOMER, form, initial);
    expect(body).toEqual({ statusId: 's-pc', expectedAt: '2025-12-12T00:00:00.000Z', pendingReference: null, tellCustomer: true });
    expect('pendingReason' in body).toBe(false);
    // An internal reason stays internal on the same rewrite.
    const kept = pendingBodyOf(PENDING_CUSTOMER, { ...pendingFormDefaults(PENDING_CUSTOMER, wait({ reasonVisible: false }), null), expectedAt: '2025-12-12' }, wait({ reasonVisible: false }));
    expect(kept.tellCustomer).toBe(false);
  });

  it('a changed reason is sent (and posted by the API as a reply or a work note per the checkbox)', () => {
    const initial = wait();
    const body = pendingBodyOf(PENDING_CUSTOMER, { ...pendingFormDefaults(PENDING_CUSTOMER, initial, null), reason: 'Please confirm the mailbox name and the alias' }, initial);
    expect(body.pendingReason).toBe('Please confirm the mailbox name and the alias');
    expect(body.tellCustomer).toBe(true);
  });

  it('entering a wait sends the reason; an internal hold never tells the customer; a supplier wait carries the reference', () => {
    const entry = pendingBodyOf(PENDING_CUSTOMER, { reason: ' Send the screenshot ', waitingOn: '', expectedAt: '', reference: '', tell: true });
    expect(entry).toEqual({ statusId: 's-pc', pendingReason: 'Send the screenshot', expectedAt: null, pendingReference: null, tellCustomer: true });
    const hold = pendingBodyOf(ON_HOLD, { reason: 'Waiting for a spare', waitingOn: 'internal', expectedAt: '', reference: '', tell: true });
    expect(hold).toMatchObject({ waitingOn: 'internal', tellCustomer: false });
    const vendor = pendingBodyOf(PENDING_VENDOR, { reason: 'Case opened', waitingOn: '', expectedAt: '', reference: 'CASE-42', tell: false });
    expect(vendor.pendingReference).toBe('CASE-42');
  });
});
