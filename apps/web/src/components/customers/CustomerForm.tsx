import { useState, type FormEvent } from 'react';
import { Badge, Button, Checkbox, Field, Input, Select, Textarea } from '@/components/ui';
import { useLookups, useEngineers } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { ADDRESS_FIELDS, TIMEZONES, type CustomerDetail } from './types';

export interface CustomerPayload {
  name: string;
  code?: string;
  legalName: string | null;
  typeId: string | null;
  industryId: string | null;
  statusId: string | null;
  accountManagerId: string | null;
  timezone: string;
  website: string | null;
  phone: string | null;
  email: string | null;
  address: Record<string, string>;
  tags: string[];
  notes: string | null;
  /** Create mode (and `withTeams`): the teams serving the customer (`PUT /customers/:id/teams` beside the save; the Service Desk by default). */
  teamIds?: string[];
}

const nz = (s: string) => (s.trim() === '' ? null : s.trim());

/**
 * The customer profile form. In create mode (step 1 of the guided setup) the status is Onboarding until go-live, with a
 * box to park the customer as a prospect instead, and the teams serving the customer are chosen here (Service Desk by
 * default) so staff who see only their customers find it at once. `formId` lets a stepper footer submit the form;
 * `hideActions` drops the form's own buttons.
 */
export function CustomerForm({ initial, onSubmit, onCancel, submitting, mode, formId, hideActions, withTeams }: { initial?: Partial<CustomerDetail>; onSubmit: (body: CustomerPayload) => void; onCancel: () => void; submitting?: boolean; mode: 'create' | 'edit'; formId?: string; hideActions?: boolean; withTeams?: boolean }) {
  const { options, lookups } = useLookups();
  const engineers = useEngineers();
  const teams = lookups?.teams ?? [];
  const serviceDesk = teams.find((t) => t.key === 'service_desk') ?? teams.find((t) => t.teamType === 'service_desk');
  const prospect = options('customer_status', { includeInactive: true }).find((o) => o.key === 'prospect');
  const onboardingStatus = options('customer_status', { includeInactive: true }).find((o) => o.key === 'onboarding');
  // A customer that is not live keeps the setup's status (Onboarding or Prospect) until go-live, in edit mode as in create mode.
  const statusLocked = mode === 'create' || initial?.live === false;
  const [teamIds, setTeamIds] = useState<string[] | null>(initial?.teams ? initial.teams.map((t) => t.id) : null);
  const [parkAsProspect, setParkAsProspect] = useState(mode === 'edit' && initial?.statusKey === 'prospect');
  // A new customer is looked after by its creator only when the creator is an account manager; anyone else chooses one (rule 41's mark asks).
  const meId = useAuthStore((s) => (s.user?.roles.some((r) => r.key === 'account_manager') ? s.user.id : ''));
  const chosenTeams = teamIds ?? (serviceDesk ? [serviceDesk.id] : []);
  const [f, setF] = useState({
    name: initial?.name ?? '',
    code: initial?.code ?? '',
    legalName: initial?.legalName ?? '',
    typeId: initial?.typeId ?? (options('customer_type').find((o) => o.isDefault)?.id ?? ''),
    industryId: initial?.industryId ?? '',
    statusId: initial?.statusId ?? (options('customer_status').find((o) => o.isDefault)?.id ?? ''),
    accountManagerId: initial?.accountManagerId ?? (mode === 'create' ? meId : ''),
    timezone: initial?.timezone ?? 'Asia/Kolkata',
    website: initial?.website ?? '',
    phone: initial?.phone ?? '',
    email: initial?.email ?? '',
    address: { ...(initial?.address ?? {}) } as Record<string, string>,
    tags: (initial?.tags ?? []).join(', '),
    notes: initial?.notes ?? '',
  });
  const set = (k: keyof typeof f, v: string) => setF((s) => ({ ...s, [k]: v }));
  const setAddr = (k: string, v: string) => setF((s) => ({ ...s, address: { ...s.address, [k]: v } }));

  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit({
      name: f.name.trim(),
      code: f.code.trim() || undefined,
      legalName: nz(f.legalName),
      typeId: f.typeId || null,
      industryId: f.industryId || null,
      statusId: mode === 'create' ? (parkAsProspect ? prospect?.id ?? null : null) : statusLocked ? (parkAsProspect ? prospect?.id : onboardingStatus?.id) ?? (f.statusId || null) : f.statusId || null,
      accountManagerId: f.accountManagerId || null,
      timezone: f.timezone,
      website: nz(f.website),
      phone: nz(f.phone),
      email: nz(f.email),
      address: Object.fromEntries(Object.entries(f.address).filter(([, v]) => v && v.trim())),
      tags: f.tags.split(',').map((t) => t.trim()).filter(Boolean),
      notes: nz(f.notes),
      ...(mode === 'create' || withTeams ? { teamIds: chosenTeams } : {}),
    });
  }

  const opt = (type: string) => options(type).map((o) => ({ value: o.id, label: o.label }));
  return (
    <form onSubmit={submit} className="space-y-4" id={formId}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Name" required /* ui-lint: schema-required */ className="sm:col-span-2">
          <Input value={f.name} onChange={(e) => set('name', e.target.value)} required autoFocus placeholder="Customer name" />
        </Field>
        <Field label="Code" hint={mode === 'create' ? 'Leave blank to generate CUST-NNNN' : undefined}>
          <Input value={f.code} onChange={(e) => set('code', e.target.value.toUpperCase())} placeholder="CUST-0001" />
        </Field>
        <Field label="Legal name">
          <Input value={f.legalName} onChange={(e) => set('legalName', e.target.value)} />
        </Field>
        <Field label="Type">
          <Select value={f.typeId} onChange={(e) => set('typeId', e.target.value)} placeholder="—" options={opt('customer_type')} />
        </Field>
        <Field label="Industry">
          <Select value={f.industryId} onChange={(e) => set('industryId', e.target.value)} placeholder="—" options={opt('customer_industry')} />
        </Field>
        {statusLocked ? (
          <Field label="Status" hint="Becomes Active at go-live. Park a prospect to keep the record without starting its setup.">
            <div className="flex flex-wrap items-center gap-3 min-h-9" data-testid="create-status">
              <Badge color={parkAsProspect ? 'gray' : 'blue'} dot>{parkAsProspect ? 'Prospect' : 'Onboarding'}</Badge>
              {prospect && <Checkbox label="Park as a prospect" checked={parkAsProspect} onChange={(e) => setParkAsProspect(e.target.checked)} />}
            </div>
          </Field>
        ) : (
          <Field label="Status">
            <Select value={f.statusId} onChange={(e) => set('statusId', e.target.value)} placeholder="—" options={opt('customer_status')} />
          </Field>
        )}
        <Field label="Account manager" rule="enforcement.customer_account_manager_required">
          <Select value={f.accountManagerId} onChange={(e) => set('accountManagerId', e.target.value)} placeholder="Unassigned" options={(engineers.data ?? []).map((u) => ({ value: u.id, label: u.name }))} />
        </Field>
        <Field label="Timezone">
          <Select value={f.timezone} onChange={(e) => set('timezone', e.target.value)} options={[...new Set([f.timezone, ...TIMEZONES])].map((t) => ({ value: t, label: t }))} />
        </Field>
        <Field label="Website">
          <Input value={f.website} onChange={(e) => set('website', e.target.value)} placeholder="https://" />
        </Field>
        <Field label="Phone">
          <Input value={f.phone} onChange={(e) => set('phone', e.target.value)} />
        </Field>
        <Field label="Email">
          <Input type="email" value={f.email} onChange={(e) => set('email', e.target.value)} />
        </Field>
      </div>
      {(mode === 'create' || withTeams) && (
        <Field label="Teams serving this customer" rule="enforcement.customer_team_required" hint="Members of these teams see the customer; the Service Desk is on by default.">
          {teams.length === 0 ? (
            <div className="text-[13px] text-muted">No teams defined yet.</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="create-teams">
              {teams.map((t) => (
                <label key={t.id} className="flex items-center gap-2 border border-default rounded-lg px-3 py-2 text-[13px] cursor-pointer hover:bg-surface-2">
                  <input type="checkbox" className="h-4 w-4 accent-brand-600" checked={chosenTeams.includes(t.id)} onChange={(e) => setTeamIds(e.target.checked ? [...chosenTeams, t.id] : chosenTeams.filter((x) => x !== t.id))} />
                  <span className="flex-1 truncate">{t.name}</span>
                  <Badge color="slate">{t.teamType.replace(/_/g, ' ')}</Badge>
                </label>
              ))}
            </div>
          )}
        </Field>
      )}
      <div>
        <div className="text-[12px] font-semibold text-muted uppercase tracking-wide mb-2">Address</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {ADDRESS_FIELDS.map((a) => (
            <Field key={a.key} label={a.label} className={a.span === 2 ? 'sm:col-span-2' : undefined}>
              <Input value={f.address[a.key] ?? ''} onChange={(e) => setAddr(a.key, e.target.value)} />
            </Field>
          ))}
        </div>
      </div>
      <Field label="Tags" hint="Comma separated">
        <Input value={f.tags} onChange={(e) => set('tags', e.target.value)} placeholder="strategic, amc" />
      </Field>
      <Field label="Notes">
        <Textarea value={f.notes} onChange={(e) => set('notes', e.target.value)} rows={3} />
      </Field>
      {!hideActions && (
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" loading={submitting} disabled={!f.name.trim()}>
            {mode === 'create' ? 'Create customer' : 'Save changes'}
          </Button>
        </div>
      )}
    </form>
  );
}
