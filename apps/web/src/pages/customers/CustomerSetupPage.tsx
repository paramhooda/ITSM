import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Plus, Rocket, FileSignature, Users, MapPin, Building2 } from 'lucide-react';
import { toast } from 'sonner';
import { PageHeader, Button, Card, Badge, Dialog, ConfirmDialog, MissingLine, LoadingBlock, ErrorBlock, EmptyState, DataTable, Select, Field, type Column } from '@/components/ui';
import { get, post, put, patch, ApiError } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { useEnforcement } from '@/hooks/useLookups';
import { cn } from '@/lib/utils';
import { fmtDate } from '@/lib/format';
import { CustomerForm, type CustomerPayload } from '@/components/customers/CustomerForm';
import { SiteForm, type SitePayload } from '@/components/customers/SiteForm';
import { ContactForm, type ContactPayload } from '@/components/customers/ContactForm';
import { PortalUserForm, type PortalUserPayload } from '@/components/customers/PortalUserForm';
import { OptionalAttachmentList } from '@/components/customers/OptionalModules';
import { ContractForm, ServiceCoverageEditor, SiteMultiSelect, type ContractPayload } from '@/components/contracts/ContractForm';
import { ContractStatusBadge } from '@/components/contracts/ContractBits';
import { ScopeTable, BulkScopeForm, type ScopeItemPayload } from '@/components/contracts/ScopeTable';
import { EntitlementForm, type EntitlementPayload } from '@/components/contracts/EntitlementForms';
import { EscalationMatrixEditor } from '@/components/contracts/EscalationMatrixEditor';
import { activationMissing } from '@/components/contracts/activation';
import { formatAddress, type CustomerDetail, type Site, type Contact, type PortalUser, type CreatedPortalUser } from '@/components/customers/types';
import type { ContractDetail, ContractListItem, Paginated, ServiceCoverageInput, EscalationLevel } from '@/components/contracts/types';
import { ONBOARDING_STEPS, goLiveActivates, goLiveBlocking, parseStep, stepMissingRequired, stepState, suggestedMatrix, type OnboardingState, type OnboardingStep, type GoLiveResult } from '@/components/customers/onboarding';

const FORM_ID = 'setup-step-form';
const DOC_TYPES = [{ value: 'agreement', label: 'Signed agreement' }, { value: 'sow', label: 'Statement of work' }, { value: 'other', label: 'Other' }];
type Step = OnboardingStep | 6;

/** The words of an API refusal: the message for the toast, every missing item for the line under the buttons. */
const refusal = (e: unknown): { message: string; missing: string[] } => {
  const err = e as ApiError & { details?: { missing?: string[]; allMissing?: string[] } };
  return { message: err?.message ?? 'Request failed', missing: err?.details?.allMissing ?? err?.details?.missing ?? [] };
};

/**
 * The guided customer setup (DESIGN.md, *Four page kinds*: the Stepper row). Six steps that write the real rows as they
 * go, so leaving loses nothing: details, sites and contacts, portal users, contract, services and scope, review and go
 * live. `/customers/new` is step 1 before the customer exists; `/customers/:id/setup?step=n` resumes a customer still
 * being set up (the first incomplete step by default). The step rail lists the steps with done ticks and becomes a
 * horizontal strip under `md`; the footer is Back, Save and continue (Go live on step 6) and Finish later. Every save
 * goes through the existing endpoints; a refusal reads as the toast plus the missing line, in the API's words.
 */
export default function CustomerSetupPage() {
  const { id } = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const can = useAuthStore((s) => s.can);
  const isNew = !id;

  const customer = useQuery({ queryKey: ['customers', id], queryFn: () => get<CustomerDetail>(`/customers/${id}`), enabled: !!id });
  const onboarding = useQuery({ queryKey: ['customers', id, 'onboarding'], queryFn: () => get<OnboardingState>(`/customers/${id}/onboarding`), enabled: !!id });
  const requested = search.get('step');
  const step: Step = isNew ? 1 : requested ? parseStep(requested) : onboarding.data?.nextStep ?? 1;
  // One navigation per move: the router's functional updater reads the params of the last render, so two calls in a row would lose the first.
  const goStep = (n: Step, extra: Record<string, string> = {}) => { setSearch((p) => { const q = new URLSearchParams(p); q.set('step', String(n)); for (const [k, v] of Object.entries(extra)) q.set(k, v); return q; }, { replace: false }); window.scrollTo({ top: 0 }); };
  const invalidate = () => { qc.invalidateQueries({ queryKey: ['customers'] }); qc.invalidateQueries({ queryKey: ['contracts'] }); };
  const [refused, setRefused] = useState<string[]>([]);
  useEffect(() => setRefused([]), [step]);
  const fail = (e: unknown) => { const r = refusal(e); setRefused(r.missing); toast.error(r.message); };

  // Step 5 saves what is still dirty when the footer moves on; the step registers the handler.
  const beforeContinue = useRef<(() => Promise<boolean>) | null>(null);

  // ---- create (step 1 before the customer exists)
  const pendingSkip = useRef(false);
  const [confirmSkip, setConfirmSkip] = useState(false);
  const create = useMutation({
    mutationFn: async (body: CustomerPayload) => {
      const { teamIds, ...rest } = body;
      const skip = pendingSkip.current;
      const c = await post<CustomerDetail>('/customers', { ...rest, onboarding: skip ? 'skip' : 'start' });
      if (teamIds?.length) await put(`/customers/${c.id}/teams`, { teamIds });
      return { c, skip, parked: !!rest.statusId };
    },
    onSuccess: ({ c, skip, parked }) => {
      invalidate();
      pendingSkip.current = false;
      if (skip) { toast.success(`${c.name} created as live`); navigate(`/customers/${c.id}`); return; }
      if (parked) { toast.success(`${c.name} parked as a prospect`); navigate(`/customers/${c.id}`); return; }
      toast.success(`Customer ${c.code} created`);
      navigate(`/customers/${c.id}/setup?step=2`);
    },
    onError: (e) => { pendingSkip.current = false; fail(e); },
  });
  const update = useMutation({
    mutationFn: async (body: CustomerPayload) => {
      const { teamIds, ...rest } = body;
      await patch(`/customers/${id}`, rest);
      if (teamIds) await put(`/customers/${id}/teams`, { teamIds });
    },
    onSuccess: () => { invalidate(); toast.success('Details saved'); goStep(2); },
    onError: fail,
  });
  const complete = useMutation({
    mutationFn: (body: { contractId?: string; skip?: boolean }) => post<GoLiveResult>(`/customers/${id}/onboarding/complete`, body),
    onSuccess: (r) => {
      invalidate();
      const bits = [r.activated ? `contract ${r.activated.number} activated` : null, r.welcomed > 0 ? `${r.welcomed} welcome ${r.welcomed === 1 ? 'e-mail' : 'e-mails'} sent` : null].filter(Boolean);
      toast.success(r.skipped ? `${customer.data?.name ?? 'Customer'} is live (setup skipped)` : `${customer.data?.name ?? 'Customer'} is live${bits.length ? ` · ${bits.join(' · ')}` : ''}`);
      navigate(`/customers/${id}`);
    },
    onError: fail,
  });
  const requestSkip = () => {
    setConfirmSkip(false);
    if (isNew) {
      pendingSkip.current = true;
      (document.getElementById(FORM_ID) as HTMLFormElement | null)?.requestSubmit();
    } else complete.mutate({ skip: true });
  };

  if (!isNew && customer.isLoading) return <LoadingBlock />;
  if (!isNew && (customer.isError || !customer.data)) return <ErrorBlock error={customer.error} retry={() => customer.refetch()} />;
  const c = customer.data;
  const state = onboarding.data;
  const items = state?.items ?? [];
  const live = state?.live ?? false;
  const meta = ONBOARDING_STEPS.find((s) => s.step === step)!;
  const stepMissing = state ? stepMissingRequired(items, step) : [];
  const formStep = step === 1 || step === 4;
  const saving = create.isPending || update.isPending || complete.isPending;

  const [goLiveContract, setGoLiveContract] = [search.get('contract') ?? '', (v: string) => setSearch((p) => { const n = new URLSearchParams(p); if (v) n.set('contract', v); else n.delete('contract'); return n; }, { replace: true })];
  // What go-live would still refuse on: the API activates the chosen (or sole) draft before it re-checks, so a draft counts.
  const blocking = state ? goLiveBlocking(state, goLiveContract) : [];
  const canGoLive = can('customers:manage') && !!state && blocking.length === 0 && !live;

  const next = async () => {
    if (step === 6) { complete.mutate(goLiveContract ? { contractId: goLiveContract } : {}); return; }
    if (beforeContinue.current && !(await beforeContinue.current())) return;
    goStep((step + 1) as Step);
  };

  const rail = (
    <nav aria-label="Setup steps" className="md:w-64 shrink-0" data-testid="step-rail">
      <ol className="flex md:flex-col gap-1 overflow-x-auto md:overflow-visible -mx-4 px-4 md:mx-0 md:px-0 pb-1 md:pb-0">
        {ONBOARDING_STEPS.map((s) => {
          const st = s.step === 6 ? (live ? 'done' : state && blocking.length === 0 ? 'recommended' : 'empty') : state ? stepState(items, s.step) : 'empty';
          // A tick means nothing required is left on a step someone has worked: green when every item is done, amber while
          // recommended ones wait. A step nobody has touched yet (portal users before any exist) keeps its number.
          const ticked = st === 'done' || (st === 'recommended' && s.step !== 6 && items.some((i) => i.step === s.step && i.done));
          const current = s.step === step;
          const reachable = !isNew || s.step === 1;
          return (
            <li key={s.step} className="shrink-0">
              <button
                type="button"
                disabled={!reachable}
                onClick={() => goStep(s.step)}
                aria-current={current ? 'step' : undefined}
                data-testid={`step-${s.step}`}
                data-state={st}
                className={cn('w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors', current ? 'bg-brand-50 text-brand-800' : reachable ? 'hover:bg-surface-2 text-default' : 'text-subtle cursor-default')}
              >
                <span className={cn('h-6 w-6 rounded-full inline-flex items-center justify-center text-[12px] font-semibold shrink-0 border', st === 'done' ? 'bg-emerald-500 border-emerald-500 text-white' : ticked ? 'bg-amber-400 border-amber-400 text-white' : current ? 'bg-brand-600 border-brand-600 text-white' : st === 'missing' ? 'border-red-300 text-red-700' : 'border-default text-muted')}>
                  {ticked ? <Check className="h-3.5 w-3.5" /> : s.step}
                </span>
                <span className="min-w-0">
                  <span className="md:hidden font-medium whitespace-nowrap">{s.short}</span>
                  <span className="hidden md:block font-medium">{s.label}</span>
                  <span className="hidden md:block text-[11.5px] text-muted leading-snug">{s.hint}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );

  return (
    <div className="max-w-6xl">
      <PageHeader
        title={c?.name ?? 'New customer'}
        breadcrumb={<Link to="/customers/accounts" className="hover:underline">Customers</Link>}
        subtitle={<span>Guided setup · Step {step} of {ONBOARDING_STEPS.length} · {meta.label}{c && <> · <Link to={`/customers/${c.id}`} className="text-brand-700 hover:underline">Open record</Link></>}</span>}
        actions={c && state && <Badge color={live ? 'green' : state.status === 'prospect' ? 'gray' : 'blue'} dot data-testid="setup-status">{live ? 'Live' : state.status === 'prospect' ? 'Prospect' : 'Onboarding'}</Badge>}
      />
      <div className="flex flex-col md:flex-row gap-5 items-start">
        {rail}
        <Card className="flex-1 min-w-0 w-full" data-testid={`setup-step-${step}`}>
          <div className="mb-4">
            <h2 className="text-[15px] font-semibold text-default">{meta.label}</h2>
            <p className="text-[12.5px] text-muted mt-0.5">{meta.hint}</p>
          </div>

          {step === 1 && (
            <>
              <CustomerForm key={c?.id ?? 'new'} mode={isNew ? 'create' : 'edit'} withTeams initial={c} formId={FORM_ID} hideActions submitting={saving} onSubmit={(b) => (isNew ? create.mutate(b) : update.mutate(b))} onCancel={() => navigate(c ? `/customers/${c.id}` : '/customers/accounts')} />
              {!live && (
                <div className="mt-4 text-[12.5px] text-muted">
                  Moving this customer in from another tool?{' '}
                  <button type="button" className="text-brand-700 hover:underline" onClick={() => setConfirmSkip(true)} data-testid="skip-setup">
                    {isNew ? 'Skip setup and create as live' : 'Skip setup and go live'}
                  </button>
                </div>
              )}
            </>
          )}
          {step === 2 && c && <SitesContactsStep customer={c} state={state} onChanged={invalidate} fail={fail} />}
          {step === 3 && c && <PortalUsersStep customer={c} state={state} live={live} onChanged={invalidate} fail={fail} />}
          {step === 4 && c && <ContractStep customer={c} state={state} formId={FORM_ID} onSaved={(contractId) => { invalidate(); goStep(5, { contract: contractId }); }} fail={fail} />}
          {step === 5 && c && <ScopeStep customer={c} state={state} contractId={goLiveContract} onContract={setGoLiveContract} register={(fn) => { beforeContinue.current = fn; }} onChanged={invalidate} fail={fail} />}
          {step === 6 && c && <ReviewStep state={state} live={live} contractId={goLiveContract} onContract={setGoLiveContract} onSkip={() => setConfirmSkip(true)} onFix={(to) => navigate(to)} />}

          <div className="mt-6 pt-4 border-t border-default flex flex-wrap items-center gap-2 justify-end" data-testid="step-footer">
            <MissingLine items={refused.length ? refused : step === 6 ? [] : stepMissing} className="mr-auto" testId="step-missing" />
            {step > 1 && !isNew && (
              <Button type="button" variant="ghost" icon={<ChevronLeft className="h-4 w-4" />} onClick={() => goStep((step - 1) as Step)}>Back</Button>
            )}
            {!isNew && !live && (
              <Button type="button" variant="outline" onClick={() => navigate(`/customers/${c!.id}`)} data-testid="finish-later">Finish later</Button>
            )}
            {step === 6 ? (
              live ? (
                <Button type="button" onClick={() => navigate(`/customers/${c!.id}`)}>Open record</Button>
              ) : (
                <Button type="button" icon={<Rocket className="h-4 w-4" />} onClick={next} loading={complete.isPending} disabled={!canGoLive} data-testid="go-live" title={canGoLive ? undefined : blocking.length ? `Missing: ${blocking.map((i) => i.label).join(', ')}` : undefined}>Go live</Button>
              )
            ) : formStep ? (
              <Button type="submit" form={FORM_ID} loading={saving} icon={<ChevronRight className="h-4 w-4" />} data-testid="save-continue">{isNew ? 'Create and continue' : 'Save and continue'}</Button>
            ) : (
              <Button type="button" onClick={next} icon={<ChevronRight className="h-4 w-4" />} data-testid="save-continue">Save and continue</Button>
            )}
          </div>
        </Card>
      </div>

      <ConfirmDialog
        open={confirmSkip}
        onClose={() => setConfirmSkip(false)}
        onConfirm={requestSkip}
        loading={saving}
        title={isNew ? 'Create as live without the setup?' : 'Go live without the setup?'}
        confirmLabel={isNew ? 'Create as live' : 'Skip and go live'}
        description="The customer is stamped live at once: tickets can be raised, portal users are welcomed and the go-live checks (account manager, team, site, primary contact, approver, active contract) are not made. Meant for a customer moved in from another tool; the skip is audited."
      />
    </div>
  );
}

// ---------------------------------------------------------------- shared bits

function ItemLine({ state, keys }: { state: OnboardingState | undefined; keys: string[] }) {
  if (!state) return null;
  const rows = state.items.filter((i) => keys.includes(i.key));
  if (!rows.length) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] mb-4" data-testid="step-items">
      {rows.map((i) => (
        <li key={i.key} className={cn('inline-flex items-center gap-1.5', i.done ? 'text-emerald-700' : i.required ? 'text-red-700' : 'text-amber-700')}>
          <span className={cn('h-1.5 w-1.5 rounded-full', i.done ? 'bg-emerald-500' : i.required ? 'bg-red-500' : 'bg-amber-500')} />
          {i.label}{i.count !== undefined && i.count > 0 ? ` (${i.count})` : ''}{!i.done && !i.required ? ' · recommended' : ''}
        </li>
      ))}
    </ul>
  );
}

/** A section title; `rule` writes the registry key as `data-rule` and the mark the rule asks for, as `Field` does for a field. */
function SectionHead({ icon, title, action, rule, required }: { icon: ReactNode; title: ReactNode; action?: ReactNode; rule?: string; required?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 mb-2" data-rule={rule}>
      <h3 className="text-[13px] font-semibold text-default inline-flex items-center gap-1.5">{icon}{title}{required && <span className="text-red-500" data-testid="required-mark" aria-hidden>*</span>}</h3>
      {action}
    </div>
  );
}

// ---------------------------------------------------------------- step 2

function SitesContactsStep({ customer, state, onChanged, fail }: { customer: CustomerDetail; state: OnboardingState | undefined; onChanged: () => void; fail: (e: unknown) => void }) {
  const id = customer.id;
  const enf = useEnforcement();
  const [adding, setAdding] = useState<'site' | 'contact' | null>(null);
  const sites = useQuery({ queryKey: ['customers', id, 'sites', false], queryFn: () => get<Site[]>(`/customers/${id}/sites`) });
  const contacts = useQuery({ queryKey: ['customers', id, 'contacts', false], queryFn: () => get<Contact[]>(`/customers/${id}/contacts`) });
  const addSite = useMutation({ mutationFn: (b: SitePayload) => post<Site>(`/customers/${id}/sites`, b), onSuccess: (s) => { onChanged(); setAdding(null); toast.success(`Site ${s.name} added`); }, onError: fail });
  const addContact = useMutation({ mutationFn: (b: ContactPayload) => post<Contact>(`/customers/${id}/contacts`, b), onSuccess: (x) => { onChanged(); setAdding(null); toast.success(`Contact ${x.name} added`); }, onError: fail });
  const siteCols: Column<Site>[] = [
    { key: 'name', header: 'Site', render: (s) => <span className="font-medium flex items-center gap-2">{s.name}{s.isPrimary && <Badge color="blue">Primary</Badge>}</span> },
    { key: 'address', header: 'Address', render: (s) => <span className="text-muted">{formatAddress(s.address) || '—'}</span> },
    { key: 'timezone', header: 'Timezone', render: (s) => <span className="text-muted">{s.timezone ?? '—'}</span> },
  ];
  const contactCols: Column<Contact>[] = [
    { key: 'name', header: 'Name', render: (x) => <span className="font-medium flex items-center gap-2">{x.name}{x.isPrimary && <Badge color="blue">Primary</Badge>}{x.isEscalation && <Badge color="amber">Escalation L{x.escalationLevel ?? 1}</Badge>}</span> },
    { key: 'email', header: 'E-mail', render: (x) => <span className="text-muted">{x.email ?? '—'}</span> },
    { key: 'phone', header: 'Phone', render: (x) => <span className="text-muted">{x.mobile ?? x.phone ?? '—'}</span> },
    { key: 'site', header: 'Site', render: (x) => <span className="text-muted">{x.siteName ?? 'Any'}</span> },
  ];
  const noPrimaryContact = !!contacts.data && !contacts.data.some((x) => x.isPrimary && x.isActive);
  return (
    <div className="flex flex-col gap-5">
      <ItemLine state={state} keys={['site', 'primary_contact', 'escalation_contacts']} />
      <section>
        <SectionHead icon={<MapPin className="h-3.5 w-3.5 text-subtle" />} title="Sites" rule="enforcement.customer_site_required" required={enf['enforcement.customer_site_required'] === true} action={<Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAdding('site')} data-testid="add-site">Add site</Button>} />
        <div className="card overflow-hidden">
          <DataTable columns={siteCols} rows={sites.data ?? []} loading={sites.isLoading} dense empty={<EmptyState title="No sites yet" description="Where the customer is: the first site becomes the primary site." />} />
        </div>
      </section>
      <section>
        <SectionHead icon={<Users className="h-3.5 w-3.5 text-subtle" />} title="Contacts" rule="enforcement.customer_contact_required" required={enf['enforcement.customer_contact_required'] === true} action={<Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAdding('contact')} data-testid="add-contact">Add contact</Button>} />
        <div className="card overflow-hidden">
          <DataTable columns={contactCols} rows={contacts.data ?? []} loading={contacts.isLoading} dense empty={<EmptyState title="No contacts yet" description="Who to call: mark one as the primary contact; escalation levels 1 and 2 are recommended." />} />
        </div>
        {noPrimaryContact && (contacts.data?.length ?? 0) > 0 && <div className="text-[12.5px] text-amber-700 mt-2">No primary contact yet: add one or mark an existing contact as primary on the record.</div>}
      </section>
      <Dialog open={adding === 'site'} onClose={() => setAdding(null)} title="New site" width="max-w-2xl">
        {adding === 'site' && <SiteForm initial={{ isPrimary: (sites.data?.length ?? 0) === 0 }} onSubmit={(b) => addSite.mutate(b)} onCancel={() => setAdding(null)} submitting={addSite.isPending} />}
      </Dialog>
      <Dialog open={adding === 'contact'} onClose={() => setAdding(null)} title="New contact" width="max-w-2xl">
        {adding === 'contact' && <ContactForm initial={{ isPrimary: noPrimaryContact || (contacts.data?.length ?? 0) === 0 }} sites={sites.data ?? []} onSubmit={(b) => addContact.mutate(b)} onCancel={() => setAdding(null)} submitting={addContact.isPending} />}
      </Dialog>
    </div>
  );
}

// ---------------------------------------------------------------- step 3

function PortalUsersStep({ customer, state, live, onChanged, fail }: { customer: CustomerDetail; state: OnboardingState | undefined; live: boolean; onChanged: () => void; fail: (e: unknown) => void }) {
  const id = customer.id;
  const enf = useEnforcement();
  const [adding, setAdding] = useState(false);
  const [temp, setTemp] = useState<{ email: string; password: string } | null>(null);
  const users = useQuery({ queryKey: ['customers', id, 'users'], queryFn: () => get<PortalUser[]>(`/customers/${id}/users`) });
  const contacts = useQuery({ queryKey: ['customers', id, 'contacts', false], queryFn: () => get<Contact[]>(`/customers/${id}/contacts`) });
  const add = useMutation({
    mutationFn: (b: PortalUserPayload) => post<CreatedPortalUser>(`/customers/${id}/users`, b),
    onSuccess: (u) => {
      onChanged();
      setAdding(false);
      if (u.temporaryPassword) setTemp({ email: u.email, password: u.temporaryPassword });
      toast.success(u.welcomeDeferred ? `${u.name} added; the welcome goes out at go-live` : `${u.name} added and welcomed`);
    },
    onError: fail,
  });
  const list = users.data ?? [];
  const approverRequired = enf['enforcement.customer_approver_required'] === true && !list.some((u) => u.canApprove || u.roles.some((r) => r.key === 'customer_admin'));
  const cols: Column<PortalUser>[] = [
    { key: 'name', header: 'Name', render: (u) => <div><div className="font-medium">{u.name}</div>{u.title && <div className="text-xs text-muted">{u.title}</div>}</div> },
    { key: 'email', header: 'E-mail', render: (u) => <span className="text-muted">{u.email}</span> },
    { key: 'roles', header: 'Role', render: (u) => <span className="flex flex-wrap gap-1">{u.roles.map((r) => <Badge key={r.key} color="slate">{r.name}</Badge>)}{u.canApprove && <Badge color="amber">Approver</Badge>}</span> },
    { key: 'status', header: 'Status', render: (u) => <Badge color={u.status === 'active' ? 'green' : u.status === 'invited' ? 'blue' : 'gray'}>{u.status}</Badge> },
  ];
  return (
    <div>
      <ItemLine state={state} keys={['portal_user', 'approver', 'primary_contact_user']} />
      <SectionHead icon={<Users className="h-3.5 w-3.5 text-subtle" />} title="Portal users" action={<Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAdding(true)} data-testid="add-portal-user">Add portal user</Button>} />
      <div className="card overflow-hidden">
        <DataTable columns={cols} rows={list} loading={users.isLoading} dense empty={<EmptyState title="No portal users yet" description="Optional: a customer without portal users raises tickets through the desk. Where the portal is used, someone must be able to approve." />} />
      </div>
      <Dialog open={adding} onClose={() => setAdding(false)} title="Add portal user" width="max-w-2xl">
        {adding && <PortalUserForm contacts={contacts.data ?? []} approverRequired={approverRequired} customerLive={live} onSubmit={(b) => add.mutate(b)} onCancel={() => setAdding(false)} submitting={add.isPending} />}
      </Dialog>
      <Dialog open={!!temp} onClose={() => setTemp(null)} title="Temporary password" footer={<Button onClick={() => setTemp(null)}>Done</Button>}>
        <p className="text-[13px] text-muted mb-3">The welcome e-mail went to {temp?.email}. The password is shown once; share it only if the e-mail does not arrive.</p>
        <code className="block font-mono text-[15px] tracking-wide px-3 py-2 rounded-lg bg-surface-2 border border-default select-all" data-testid="temp-password">{temp?.password}</code>
      </Dialog>
    </div>
  );
}

// ---------------------------------------------------------------- step 4

function ContractStep({ customer, state, formId, onSaved, fail }: { customer: CustomerDetail; state: OnboardingState | undefined; formId: string; onSaved: (contractId: string) => void; fail: (e: unknown) => void }) {
  const id = customer.id;
  const contracts = useQuery({ queryKey: ['contracts', 'customer', id], queryFn: () => get<Paginated<ContractListItem>>(`/customers/${id}/contracts`) });
  const list = contracts.data?.items ?? [];
  const working = state?.activatable?.id ?? state?.contracts.drafts[0]?.id ?? state?.contracts.covering[0]?.id ?? list[0]?.id ?? '';
  const [picked, setPicked] = useState<string | 'new' | null>(null);
  const chosen = picked ?? (working || 'new');
  const detail = useQuery({ queryKey: ['contracts', chosen], queryFn: () => get<ContractDetail>(`/contracts/${chosen}`), enabled: chosen !== 'new' });
  const create = useMutation({ mutationFn: (b: ContractPayload) => post<ContractDetail>('/contracts', b), onSuccess: (k) => { toast.success(`Contract ${k.number} created as a draft`); onSaved(k.id); }, onError: fail });
  const update = useMutation({ mutationFn: (b: ContractPayload) => patch<ContractDetail>(`/contracts/${chosen}`, b), onSuccess: (k) => { toast.success(`Contract ${k.number} saved`); onSaved(k.id); }, onError: fail });
  if (contracts.isLoading) return <LoadingBlock />;
  return (
    <div data-rule="enforcement.customer_contract_required">
      <ItemLine state={state} keys={['contract', 'contract_sla', 'contract_hours']} />
      {list.length > 0 && (
        <Field label="Contract" hint="The agreement this setup works on; the draft is activated at go-live" className="mb-4 max-w-md">
          <Select value={chosen} onChange={(e) => setPicked(e.target.value as string | 'new')} options={[...list.map((k) => ({ value: k.id, label: `${k.number} · ${k.name} (${k.statusLabel.toLowerCase()})` })), { value: 'new', label: 'New contract…' }]} data-testid="contract-pick" />
        </Field>
      )}
      {chosen === 'new' ? (
        <ContractForm key="new" mode="create" embedded formId={formId} customerId={id} defaultOwnerId={customer.accountManagerId ?? undefined} defaultName={`Managed services · ${customer.name}`} onSubmit={(b) => create.mutate(b)} onCancel={() => undefined} submitting={create.isPending} />
      ) : detail.data ? (
        <>
          <div className="flex items-center gap-2 mb-3 text-[12.5px] text-muted"><ContractStatusBadge status={detail.data.status} label={detail.data.statusLabel} color={detail.data.statusColor} /> {fmtDate(detail.data.startDate)} – {fmtDate(detail.data.endDate)}</div>
          <ContractForm key={detail.data.id} mode="edit" embedded formId={formId} initial={detail.data} onSubmit={(b) => update.mutate(b)} onCancel={() => undefined} submitting={update.isPending} />
        </>
      ) : (
        <LoadingBlock />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- step 5

function ScopeStep({ customer, state, contractId, onContract, register, onChanged, fail }: { customer: CustomerDetail; state: OnboardingState | undefined; contractId: string; onContract: (id: string) => void; register: (fn: (() => Promise<boolean>) | null) => void; onChanged: () => void; fail: (e: unknown) => void }) {
  const id = customer.id;
  const enf = useEnforcement();
  const qc = useQueryClient();
  const contracts = useQuery({ queryKey: ['contracts', 'customer', id], queryFn: () => get<Paginated<ContractListItem>>(`/customers/${id}/contracts`) });
  const list = contracts.data?.items ?? [];
  const working = contractId || state?.activatable?.id || state?.contracts.drafts[0]?.id || state?.contracts.covering[0]?.id || list[0]?.id || '';
  const detail = useQuery({ queryKey: ['contracts', working], queryFn: () => get<ContractDetail>(`/contracts/${working}`), enabled: !!working });
  const sites = useQuery({ queryKey: ['customers', id, 'sites', false], queryFn: () => get<Site[]>(`/customers/${id}/sites`) });
  const contacts = useQuery({ queryKey: ['customers', id, 'contacts', false], queryFn: () => get<Contact[]>(`/customers/${id}/contacts`) });
  const k = detail.data;
  const [services, setServices] = useState<ServiceCoverageInput[] | null>(null);
  const [siteIds, setSiteIds] = useState<string[] | null>(null);
  const [dialog, setDialog] = useState<'scope' | 'entitlement' | null>(null);
  useEffect(() => { setServices(null); setSiteIds(null); }, [k?.id]);
  const curServices = services ?? (k?.services ?? []).map((s) => ({ serviceId: s.serviceId, slaPolicyId: s.slaPolicyId, teamId: s.teamId, supportHoursCalendarId: s.supportHoursCalendarId }));
  const curSites = siteIds ?? (k?.sites ?? []).map((s) => s.id);
  const refresh = () => { onChanged(); qc.invalidateQueries({ queryKey: ['contracts', working] }); };
  const saveServices = useMutation({ mutationFn: () => put(`/contracts/${working}/services`, { services: curServices }), onSuccess: () => { refresh(); setServices(null); toast.success('Covered services saved'); }, onError: fail });
  const saveSites = useMutation({ mutationFn: () => put(`/contracts/${working}/sites`, { siteIds: curSites }), onSuccess: () => { refresh(); setSiteIds(null); toast.success('Covered sites saved'); }, onError: fail });
  const bulk = useMutation({ mutationFn: (rows: ScopeItemPayload[]) => post<unknown[]>(`/contracts/${working}/scope/bulk`, { items: rows }), onSuccess: (r) => { refresh(); setDialog(null); toast.success(`${(r as unknown[]).length} scope lines added`); }, onError: fail });
  const entitlement = useMutation({ mutationFn: (b: EntitlementPayload) => post(`/contracts/${working}/entitlements`, b), onSuccess: () => { refresh(); setDialog(null); toast.success('Entitlement added'); }, onError: fail });
  const matrix = useMutation({ mutationFn: (m: EscalationLevel[]) => patch(`/contracts/${working}`, { escalationMatrix: m }), onSuccess: () => { refresh(); toast.success('Escalation matrix saved'); }, onError: fail });

  // The footer's Save and continue writes what is still dirty here (services, sites) before moving on.
  useEffect(() => {
    register(async () => {
      if (!working) return true;
      try {
        if (services) await saveServices.mutateAsync();
        if (siteIds) await saveSites.mutateAsync();
        return true;
      } catch {
        return false;
      }
    });
    return () => register(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [services, siteIds, working]);

  if (contracts.isLoading || (working && detail.isLoading)) return <LoadingBlock />;
  if (!working || !k) {
    return <EmptyState icon={<FileSignature className="h-5 w-5" />} title="No contract yet" description="Services and scope hang off a contract: go back a step and create one." action={<Button variant="outline" onClick={() => onContract('')}>Back to the contract</Button>} />;
  }
  const toActivate = activationMissing({ slaPolicyId: k.slaPolicyId, supportHoursCalendarId: k.supportHoursCalendarId, services: curServices, policyIs24x7: k.slaPolicyId ? !(state?.items.find((i) => i.key === 'contract_hours')?.done === false) : null }, enf);
  return (
    <div className="flex flex-col gap-5">
      <ItemLine state={state} keys={['contract_services', 'scope', 'entitlements', 'matrix', 'agreement']} />
      {list.length > 1 && (
        <Field label="Contract" className="max-w-md">
          <Select value={working} onChange={(e) => onContract(e.target.value)} options={list.map((x) => ({ value: x.id, label: `${x.number} · ${x.name} (${x.statusLabel.toLowerCase()})` }))} />
        </Field>
      )}
      <section>
        <SectionHead icon={<FileSignature className="h-3.5 w-3.5 text-subtle" />} title="Covered services" rule="enforcement.contract_services_required" required={enf['enforcement.contract_services_required'] === true} action={services && <Button size="sm" onClick={() => saveServices.mutate()} loading={saveServices.isPending} data-testid="save-services">Save services</Button>} />
        <ServiceCoverageEditor value={curServices} onChange={setServices} />
        {toActivate.length > 0 && <div className="text-[12.5px] text-muted mt-2">Needed to activate {k.number}: {toActivate.join(', ')}.</div>}
      </section>
      <section>
        <SectionHead icon={<Building2 className="h-3.5 w-3.5 text-subtle" />} title="Covered sites" action={siteIds && <Button size="sm" onClick={() => saveSites.mutate()} loading={saveSites.isPending}>Save sites</Button>} />
        <SiteMultiSelect customerId={id} value={curSites} onChange={setSiteIds} />
      </section>
      <section>
        <SectionHead icon={<Check className="h-3.5 w-3.5 text-subtle" />} title="Scope lines" action={<Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setDialog('scope')} data-testid="add-scope">Add scope lines</Button>} />
        {k.scopeGroups.length ? <ScopeTable groups={k.scopeGroups} filterable={false} /> : <div className="text-[12.5px] text-muted">No scope lines yet: what is in and out of scope, so an engineer sees it on the ticket.</div>}
      </section>
      <section>
        <SectionHead icon={<Check className="h-3.5 w-3.5 text-subtle" />} title="Entitlements" action={<Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setDialog('entitlement')} data-testid="add-entitlement">Add entitlement</Button>} />
        {k.entitlements.length ? (
          <ul className="text-[13px] divide-y divide-[var(--border)] card">
            {k.entitlements.map((e) => <li key={e.id} className="px-3 py-1.5 flex items-center justify-between gap-2"><span className="font-medium">{e.name}</span><span className="text-muted tabular-nums">{e.quantity} {e.unit} / {e.period}</span></li>)}
          </ul>
        ) : <div className="text-[12.5px] text-muted">No entitlements yet: visits, hours or incidents the contract includes.</div>}
      </section>
      <section>
        <SectionHead icon={<Users className="h-3.5 w-3.5 text-subtle" />} title="Escalation matrix" />
        <EscalationMatrixEditor value={k.escalationMatrix} contacts={contacts.data ?? []} suggested={suggestedMatrix(contacts.data ?? [])} canEdit onSave={(m) => matrix.mutate(m)} saving={matrix.isPending} />
      </section>
      <section>
        <SectionHead icon={<FileSignature className="h-3.5 w-3.5 text-subtle" />} title="Documents" />
        <OptionalAttachmentList entityType="contract" entityId={k.id} customerId={id} canUpload canDelete compact docTypes={DOC_TYPES} fallback={<div className="text-[12.5px] text-muted">Documents are not available in this build.</div>} />
      </section>
      <Dialog open={dialog === 'scope'} onClose={() => setDialog(null)} title="Add scope lines" width="max-w-3xl">
        {dialog === 'scope' && <BulkScopeForm sites={sites.data ?? []} contractServiceIds={curServices.map((s) => s.serviceId)} onSubmit={(rows) => bulk.mutate(rows)} onCancel={() => setDialog(null)} submitting={bulk.isPending} />}
      </Dialog>
      <Dialog open={dialog === 'entitlement'} onClose={() => setDialog(null)} title="Add entitlement" width="max-w-2xl">
        {dialog === 'entitlement' && <EntitlementForm contractServiceIds={curServices.map((s) => s.serviceId)} onSubmit={(b) => entitlement.mutate(b)} onCancel={() => setDialog(null)} submitting={entitlement.isPending} />}
      </Dialog>
    </div>
  );
}

// ---------------------------------------------------------------- step 6

function ReviewStep({ state, live, contractId, onContract, onSkip, onFix }: { state: OnboardingState | undefined; live: boolean; contractId: string; onContract: (id: string) => void; onSkip: () => void; onFix: (to: string) => void }) {
  if (!state) return <LoadingBlock />;
  const choices = [...state.contracts.drafts.map((k) => ({ ...k, kind: 'draft' as const })), ...state.contracts.covering.map((k) => ({ ...k, kind: 'live' as const }))];
  const needsChoice = !live && (state.contracts.drafts.length > 1 || (state.contracts.drafts.length === 1 && state.contracts.covering.length > 0));
  const effective = contractId || state.activatable?.id || '';
  const activates = goLiveActivates(state, contractId);
  const blocking = goLiveBlocking(state, contractId);
  return (
    <div className="flex flex-col gap-4">
      {live ? (
        <div className="text-[13px] text-emerald-700 inline-flex items-center gap-1.5" data-testid="review-live"><Check className="h-4 w-4" /> This customer is live{state.completedAt ? ` since ${fmtDate(state.completedAt)}` : ''}.</div>
      ) : (
        <div className="text-[13px] text-muted">
          {blocking.length === 0 ? `Everything required is in place. Go live ${activates ? `activates ${activates.number}, ` : ''}moves the customer to Active and sends the portal welcome e-mails.` : `${blocking.length} required ${blocking.length === 1 ? 'item is' : 'items are'} still missing; the recommended ones can wait.`}
        </div>
      )}
      <ol className="flex flex-col gap-3" data-testid="review-list">
        {ONBOARDING_STEPS.filter((s) => s.step !== 6).map((s) => {
          const rows = state.items.filter((i) => i.step === s.step);
          return (
            <li key={s.step} className="card px-4 py-3">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted">Step {s.step} · {s.label}</span>
                {!live && <button type="button" className="text-[12px] text-brand-700 hover:underline" onClick={() => onFix(rows[0]?.to ?? `?step=${s.step}`)}>Edit</button>}
              </div>
              <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-[13px]">
                {rows.map((i) => {
                  // "Active contract" reads as pending rather than missing while the go-live itself will activate the draft.
                  const pending = !i.done && i.key === 'contract' && !!activates;
                  return (
                    <li key={i.key} className="flex items-start gap-2" data-item={i.key} data-done={i.done} data-pending={pending || undefined}>
                      <span className={cn('mt-[3px] h-3.5 w-3.5 rounded-full inline-flex items-center justify-center shrink-0', i.done ? 'bg-emerald-500 text-white' : pending ? 'border-2 border-brand-400' : i.required ? 'border-2 border-red-400' : 'border-2 border-amber-400')}>{i.done && <Check className="h-2.5 w-2.5" />}</span>
                      <span className={cn('min-w-0', pending ? 'text-default' : !i.done && i.required ? 'text-red-700' : !i.done ? 'text-amber-800' : 'text-default')}>
                        {i.label}{i.count !== undefined && i.count > 0 ? <span className="text-muted"> · {i.count}</span> : null}
                        {!i.done && !i.required && <span className="text-muted"> · recommended</span>}
                        {pending && <span className="text-muted"> · activates at go-live</span>}
                        {i.detail && <div className="text-[12px] text-muted">{i.detail}</div>}
                        {!i.done && !live && !pending && <button type="button" className="ml-2 text-[12px] text-brand-700 hover:underline" onClick={() => onFix(i.to)}>Fix</button>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}
      </ol>
      {!live && choices.length > 0 && (
        <Field label="Contract to activate" hint={needsChoice ? 'More than one contract: name the draft to activate, or the live one to keep.' : undefined} className="max-w-md">
          <Select value={effective} onChange={(e) => onContract(e.target.value)} placeholder={needsChoice ? 'Choose a contract…' : 'Automatic'} options={choices.map((k) => ({ value: k.id, label: `${k.number} · ${k.name} (${k.kind === 'draft' ? 'draft, activate' : 'live, keep'})` }))} data-testid="golive-contract" />
        </Field>
      )}
      {!live && (
        <div className="text-[12.5px] text-muted">
          Moved in from another tool?{' '}
          <button type="button" className="text-brand-700 hover:underline" onClick={onSkip} data-testid="skip-setup">Skip the checks and go live</button>
        </div>
      )}
    </div>
  );
}
