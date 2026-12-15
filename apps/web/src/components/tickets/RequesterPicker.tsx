import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronDown, Loader2, Plus, Search, UserPlus, X } from 'lucide-react';
import { Avatar, Badge, Button, Dialog, Input, Select } from '@/components/ui';
import { get, post, ApiError } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { cn } from '@/lib/utils';
import { ContactForm, type ContactPayload } from '@/components/customers/ContactForm';
import type { Contact, PortalUser, Site } from '@/components/customers/types';

/** Who asked for the ticket: a contact of the customer or one of its portal users (the two requester columns of a ticket). */
export interface RequesterValue {
  contactId: string | null;
  userId: string | null;
}

export const NO_REQUESTER: RequesterValue = { contactId: null, userId: null };

/** One row of the list: a contact (its portal user folded in when it has one) or a portal user without a contact. */
export interface RequesterRow {
  kind: 'contact' | 'user';
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  siteName: string | null;
  isPrimary: boolean;
  /** The row can also sign in to the portal (a contact linked to a user, or a portal user). */
  portal: boolean;
}

/** The customer's contacts (`GET /customers/:id/contacts`, primary first) and its portal users (`/users`), cached with the customer record's own queries. */
export function useRequesterCandidates(customerId: string | null | undefined) {
  const contacts = useQuery({ queryKey: ['customers', customerId, 'contacts', false], queryFn: () => get<Contact[]>(`/customers/${customerId}/contacts`), enabled: !!customerId, staleTime: 60_000, retry: false });
  const users = useQuery({ queryKey: ['customers', customerId, 'users'], queryFn: () => get<PortalUser[]>(`/customers/${customerId}/users`), enabled: !!customerId, staleTime: 60_000, retry: false });
  const rows = useMemo(() => requesterRows(contacts.data ?? [], users.data ?? []), [contacts.data, users.data]);
  return { contacts: contacts.data ?? [], users: users.data ?? [], rows, loading: contacts.isLoading || users.isLoading, contactsReady: contacts.isSuccess };
}

/** Contacts first (primary at the top, as the API orders them), then the portal users no contact is linked to; a linked user is shown once, on its contact. */
export function requesterRows(contacts: Contact[], users: PortalUser[]): RequesterRow[] {
  const linked = new Set(contacts.map((c) => c.portalUser?.id ?? c.userId).filter((id): id is string => !!id));
  const fromContacts: RequesterRow[] = contacts.map((c) => ({ kind: 'contact', id: c.id, name: c.name, email: c.email, phone: c.mobile ?? c.phone, siteName: c.siteName, isPrimary: c.isPrimary, portal: !!c.portalUser }));
  const fromUsers: RequesterRow[] = users.filter((u) => !linked.has(u.id) && u.status !== 'disabled').map((u) => ({ kind: 'user', id: u.id, name: u.name, email: u.email, phone: u.phone, siteName: null, isPrimary: false, portal: true }));
  return [...fromContacts, ...fromUsers];
}

const matches = (row: RequesterRow, q: string) => !q || `${row.name} ${row.email ?? ''} ${row.phone ?? ''} ${row.siteName ?? ''}`.toLowerCase().includes(q);

/**
 * The Requester field of the staff ticket form (enforcement.ticket_requester_required): one searchable list over the
 * customer's contacts and portal users (primary and portal badges), ending in *Add contact…*, an inline name + phone /
 * e-mail quick-add anyone who may create tickets for the customer can use (`POST /customers/:id/contacts` accepts
 * `tickets:create` for a visible customer), with *More details…* opening the full contact form for `customers:manage`
 * holders. The new contact is selected. The page proposes the customer's primary contact before anyone opens this.
 */
export function RequesterPicker({ customerId, siteId, value, onChange, disabled, id, placeholder = 'Who is asking? Search contacts and portal users…' }: { customerId: string; siteId?: string | null; value: RequesterValue; onChange: (v: RequesterValue) => void; disabled?: boolean; id?: string; placeholder?: string }) {
  const can = useAuthStore((s) => s.can);
  const canManage = can('customers:manage');
  const canQuickAdd = canManage || can('tickets:create');
  const qc = useQueryClient();
  const { rows, loading } = useRequesterCandidates(customerId || null);
  const sites = useQuery({ queryKey: ['customers', customerId, 'sites'], queryFn: () => get<unknown>(`/customers/${customerId}/sites`).then((d) => (Array.isArray(d) ? (d as Site[]) : ((d as { items?: Site[] })?.items ?? []))), enabled: !!customerId, staleTime: 60_000, retry: false });
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [adding, setAdding] = useState(false);
  const [more, setMore] = useState(false);
  const [quick, setQuick] = useState({ name: '', phone: '', email: '', siteId: siteId ?? '' });
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (open && !adding) searchRef.current?.focus();
  }, [open, adding]);

  const chosen = value.contactId ? rows.find((r) => r.kind === 'contact' && r.id === value.contactId) : value.userId ? rows.find((r) => r.kind === 'user' && r.id === value.userId) : undefined;
  const filtered = useMemo(() => rows.filter((r) => matches(r, q.trim().toLowerCase())), [rows, q]);

  const close = () => {
    setOpen(false);
    setAdding(false);
    setQ('');
    setActive(0);
  };
  const pick = (row: RequesterRow) => {
    onChange(row.kind === 'contact' ? { contactId: row.id, userId: null } : { contactId: null, userId: row.id });
    close();
  };
  const startAdd = () => {
    setQuick({ name: q.trim(), phone: '', email: '', siteId: siteId ?? '' });
    setAdding(true);
  };
  const addContact = useMutation({
    mutationFn: (body: ContactPayload) => post<Contact>(`/customers/${customerId}/contacts`, body),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ['customers', customerId, 'contacts'] });
      onChange({ contactId: c.id, userId: null });
      toast.success(`${c.name} added as a contact of the customer`);
      setMore(false);
      close();
    },
    onError: (e: unknown) => toast.error(e instanceof ApiError ? e.message : 'Could not add the contact'),
  });
  const quickValid = quick.name.trim().length > 0 && (quick.phone.trim().length > 0 || quick.email.trim().length > 0);
  const submitQuick = () => {
    if (!quickValid) return;
    addContact.mutate({ name: quick.name.trim(), siteId: quick.siteId || null, email: quick.email.trim() || null, phone: quick.phone.trim() || null, mobile: null, title: null, department: null, isPrimary: false, isEscalation: false, escalationLevel: null, notes: null });
  };
  const siteOptions = (sites.data ?? []).map((s) => ({ value: s.id, label: s.name }));

  return (
    <div ref={ref} className="relative" data-testid="requester-picker">
      {chosen ? (
        <div className="input h-auto min-h-[34px] py-1 flex items-center gap-2" data-testid="requester-value" data-kind={chosen.kind} data-id={chosen.id}>
          <Avatar name={chosen.name} size="xs" />
          <span className="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[13px] truncate">{chosen.name}</span>
            {chosen.email && <span className="text-[11.5px] text-subtle truncate hidden sm:inline">{chosen.email}</span>}
            <RowBadges row={chosen} />
          </span>
          {!disabled && (
            <>
              <button type="button" className="text-[12px] text-brand-700 hover:underline shrink-0" onClick={() => setOpen(true)} data-testid="requester-change">
                Change
              </button>
              <button type="button" className="text-subtle hover:text-default shrink-0" onClick={() => onChange(NO_REQUESTER)} aria-label="Clear the requester" data-testid="requester-clear">
                <X className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>
      ) : (
        <button type="button" id={id} disabled={disabled || !customerId} onClick={() => setOpen(true)} className={cn('input h-[34px] flex items-center justify-between gap-2 text-left', !customerId && 'text-subtle')} data-testid="requester-trigger" aria-haspopup="listbox" aria-expanded={open}>
          <span className="truncate text-[13px] text-subtle">{customerId ? placeholder : 'Select a customer first'}</span>
          <ChevronDown className="h-4 w-4 text-subtle shrink-0" />
        </button>
      )}
      {open && (
        <div className="absolute z-30 mt-1 w-full card shadow-lg py-1" data-testid="requester-panel">
          {adding ? (
            <div className="px-3 py-2 flex flex-col gap-2" data-testid="requester-quick-add">
              <div className="text-[12.5px] font-medium inline-flex items-center gap-1.5"><UserPlus className="h-3.5 w-3.5 text-subtle" /> New contact of the customer</div>
              <Input autoFocus placeholder="Name" value={quick.name} onChange={(e) => setQuick((s) => ({ ...s, name: e.target.value }))} data-testid="requester-add-name" onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submitQuick())} />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <Input placeholder="Phone" value={quick.phone} onChange={(e) => setQuick((s) => ({ ...s, phone: e.target.value }))} data-testid="requester-add-phone" onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submitQuick())} />
                <Input type="email" placeholder="E-mail" value={quick.email} onChange={(e) => setQuick((s) => ({ ...s, email: e.target.value }))} data-testid="requester-add-email" onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submitQuick())} />
              </div>
              {siteOptions.length > 0 && <Select value={quick.siteId} onChange={(e) => setQuick((s) => ({ ...s, siteId: e.target.value }))} placeholder="Any site" options={siteOptions} data-testid="requester-add-site" aria-label="Site" />}
              <div className="text-[11.5px] text-subtle">A name and a phone number or an e-mail address; the contact is saved on the customer record.</div>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button size="sm" onClick={submitQuick} disabled={!quickValid} loading={addContact.isPending} data-testid="requester-add-submit">
                  Add and select
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                  Back
                </Button>
                {canManage && (
                  <button type="button" className="ml-auto text-[12px] text-brand-700 hover:underline" onClick={() => setMore(true)} data-testid="requester-more">
                    More details…
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="relative px-2 pb-1">
                <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-subtle" />
                <input
                  ref={searchRef}
                  className="input pl-8 h-8 py-0 text-[13px]"
                  placeholder="Search by name, e-mail or phone…"
                  value={q}
                  data-testid="requester-search"
                  onChange={(e) => {
                    setQ(e.target.value);
                    setActive(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, filtered.length));
                    if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (filtered[active]) pick(filtered[active]);
                      else if (active === filtered.length && canQuickAdd) startAdd();
                    }
                    if (e.key === 'Escape') close();
                  }}
                />
                {loading && <Loader2 className="absolute right-4 top-1/2 -translate-y-1/2 h-3.5 w-3.5 animate-spin text-subtle" />}
              </div>
              <div className="max-h-64 overflow-y-auto" role="listbox">
                {!loading && filtered.length === 0 && <div className="px-3 py-2 text-[12.5px] text-muted">{rows.length === 0 ? 'This customer has no contacts or portal users yet.' : 'No match.'}</div>}
                {filtered.map((r, i) => (
                  <button key={`${r.kind}-${r.id}`} type="button" role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onClick={() => pick(r)} className={cn('w-full text-left px-3 py-1.5 flex items-center gap-2', i === active && 'bg-surface-2')} data-testid="requester-option" data-kind={r.kind} data-primary={r.isPrimary || undefined}>
                    <Avatar name={r.name} size="xs" />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] truncate">{r.name}</div>
                      <div className="text-[11.5px] text-muted truncate">{[r.email, r.phone, r.siteName].filter(Boolean).join(' · ') || (r.kind === 'user' ? 'Portal user' : 'Contact')}</div>
                    </div>
                    <RowBadges row={r} />
                  </button>
                ))}
                {canQuickAdd && (
                  <button type="button" onMouseEnter={() => setActive(filtered.length)} onClick={startAdd} className={cn('w-full text-left px-3 py-2 flex items-center gap-2 border-t border-default text-[13px] text-brand-700', active === filtered.length && 'bg-surface-2')} data-testid="requester-add">
                    <Plus className="h-3.5 w-3.5" /> Add contact…{q.trim() ? <span className="text-subtle truncate">"{q.trim()}"</span> : null}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {canManage && (
        <Dialog open={more} onClose={() => setMore(false)} title="New contact" width="max-w-2xl">
          <ContactForm initial={{ name: quick.name, phone: quick.phone, email: quick.email, siteId: quick.siteId || null }} sites={sites.data ?? []} submitting={addContact.isPending} onCancel={() => setMore(false)} onSubmit={(body) => addContact.mutate(body)} />
        </Dialog>
      )}
    </div>
  );
}

function RowBadges({ row }: { row: RequesterRow }) {
  return (
    <span className="inline-flex items-center gap-1 shrink-0">
      {row.isPrimary && <Badge color="blue">Primary</Badge>}
      {row.portal && <Badge color="slate">Portal</Badge>}
    </span>
  );
}
