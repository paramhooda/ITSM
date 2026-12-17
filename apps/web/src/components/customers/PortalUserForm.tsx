import { useState, type FormEvent } from 'react';
import { Button, Checkbox, Field, Input, Select } from '@/components/ui';
import type { Contact } from './types';

export type PortalUserRole = 'customer_user' | 'customer_admin';

export interface PortalUserPayload {
  name: string;
  email: string;
  phone?: string | null;
  title?: string | null;
  role: PortalUserRole;
  canApprove: boolean;
  contactId?: string | null;
}

const ROLE_OPTIONS: { value: PortalUserRole; label: string }[] = [
  { value: 'customer_user', label: 'User' },
  { value: 'customer_admin', label: 'Administrator' },
];

/**
 * The account manager's portal-user form (`POST /customers/:id/users`), the same fields as the customer administrator's
 * invite on Portal → Users: name, work e-mail, phone, job title, role and the approval right. Step 3 of the guided setup
 * and the record's Users tab share it. Picking a contact prefills the fields and links the login to the contact.
 * `approverRequired` marks the approval right when the registry still wants someone who may approve and nobody does yet.
 */
export function PortalUserForm({ contacts, approverRequired, onSubmit, onCancel, submitting, formId, hideActions, customerLive }: { contacts: Contact[]; approverRequired?: boolean; onSubmit: (body: PortalUserPayload) => void; onCancel: () => void; submitting?: boolean; formId?: string; hideActions?: boolean; customerLive?: boolean }) {
  const [f, setF] = useState({ name: '', email: '', phone: '', title: '', role: 'customer_user' as PortalUserRole, canApprove: false, contactId: '' });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));
  const linkable = contacts.filter((c) => !c.portalUser);
  const pickContact = (id: string) => {
    const c = contacts.find((x) => x.id === id);
    setF((s) => ({ ...s, contactId: id, ...(c ? { name: c.name, email: c.email ?? s.email, phone: c.mobile ?? c.phone ?? s.phone, title: c.title ?? s.title } : {}) }));
  };
  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit({ name: f.name.trim(), email: f.email.trim(), phone: f.phone.trim() || null, title: f.title.trim() || null, role: f.role, canApprove: f.role === 'customer_user' && f.canApprove, contactId: f.contactId || null });
  }
  return (
    <form onSubmit={submit} className="space-y-3" id={formId} data-testid="portal-user-form">
      {linkable.length > 0 && (
        <Field label="From a contact" hint="Prefills the fields and links the login to the contact">
          <Select value={f.contactId} onChange={(e) => pickContact(e.target.value)} placeholder="New person" options={linkable.map((c) => ({ value: c.id, label: c.isPrimary ? `${c.name} (primary contact)` : c.name }))} />
        </Field>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Full name" required /* ui-lint: schema-required */>
          <Input value={f.name} onChange={(e) => set('name', e.target.value)} required autoFocus={!linkable.length} />
        </Field>
        <Field label="Work e-mail" required /* ui-lint: schema-required */>
          <Input type="email" value={f.email} onChange={(e) => set('email', e.target.value)} required />
        </Field>
        <Field label="Phone">
          <Input value={f.phone} onChange={(e) => set('phone', e.target.value)} />
        </Field>
        <Field label="Job title">
          <Input value={f.title} onChange={(e) => set('title', e.target.value)} />
        </Field>
      </div>
      <Field label="Role" hint="Administrators approve on behalf of the organisation and manage its portal users.">
        <Select value={f.role} onChange={(e) => set('role', e.target.value as PortalUserRole)} options={ROLE_OPTIONS} />
      </Field>
      {f.role === 'customer_admin' ? (
        <Field label="Customer approver" rule="enforcement.customer_approver_required" required={false}>
          <div className="text-[12.5px] text-muted" data-testid="portal-approver-hint">Administrators approve by their role.</div>
        </Field>
      ) : (
        <Field label="Customer approver" rule="enforcement.customer_approver_required" required={approverRequired ? undefined : false} hint="May approve requests and changes on behalf of the organisation, in addition to raising and tracking tickets.">
          <Checkbox label="May approve" checked={f.canApprove} onChange={(e) => set('canApprove', e.target.checked)} data-testid="portal-user-approver" />
        </Field>
      )}
      <div className="text-[12.5px] text-muted" data-testid="portal-user-welcome-note">
        {customerLive ? 'The welcome e-mail with a temporary password goes out at once.' : 'The welcome e-mail waits for go-live; the login stays dormant until then.'}
      </div>
      {!hideActions && (
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" loading={submitting} disabled={!f.name.trim() || !f.email.trim()}>Add portal user</Button>
        </div>
      )}
    </form>
  );
}
