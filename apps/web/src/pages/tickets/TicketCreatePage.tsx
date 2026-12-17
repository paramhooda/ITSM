import { useEffect, useMemo, useState, useRef } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Flame, Save, X, ShieldCheck, ShieldQuestion, Layers } from 'lucide-react';
import { missingLine } from '@itsm/shared';
import { PageHeader, Button, Card, Field, Input, Textarea, Select, Checkbox, Badge, MissingLine } from '@/components/ui';
import { useLookups, useEngineers, useCustomersLookup, useEnforcement, type ConfigOption, type CustomerLookupItem } from '@/hooks/useLookups';
import { customerStateWords } from '@/components/customers/onboarding';
import { useAuthStore } from '@/stores/auth';
import { get } from '@/api/client';
import { cn } from '@/lib/utils';
import { ticketsApi, itemsOf } from '@/components/tickets/api';
import { changesApi, changeKeys, type ChangeTemplate } from '@/components/changes/api';
import { CandidateBadge } from '@/components/changes/TemplateCard';
import { ConflictList } from '@/components/changes/ChangeRiskCard';
import { CatalogForm } from '@/components/tickets/CatalogForm';
import { CatalogItemPicker } from '@/components/tickets/CatalogItemPicker';
import { EntityPicker, type PickerItem } from '@/components/tickets/EntityPicker';
import { ScopeBadge } from '@/components/tickets/ScopeBadge';
import { PriorityBadge } from '@/components/tickets/PriorityBadge';
import { TypeBadge } from '@/components/tickets/TicketStatusBadge';
import { effectiveFormOf, formComplete, catalogPathOf, type TicketType, type CatalogItem, type ScopeStatus } from '@/components/tickets/types';
import { ClassifyDraftButton } from '@/components/ai/ClassifyDraftButton';
import { ClassificationPicker, type ClassificationLevels } from '@/components/tickets/ClassificationPicker';
import { RequesterPicker, useRequesterCandidates } from '@/components/tickets/RequesterPicker';
import { createBlockers, defaultRequesterContact, derivedDomain, isRequired, requiredFields, type CreationFacts } from '@/components/tickets/creationRules';
import { pathLabel } from '@/lib/optionPath';
import { FilePicker, pastedFiles } from '@/components/attachments/FilePicker';
import { addFiles, uploadAttachments, reportUploadFailures, UPLOAD_HINT } from '@/components/attachments/upload';
import { KnownErrorSuggestions } from '@/components/known-errors/KnownErrorSuggestions';

const TYPES: { key: TicketType; label: string; hint: string }[] = [
  { key: 'incident', label: 'Incident', hint: 'Something is broken or degraded' },
  { key: 'request', label: 'Service request', hint: 'Access, software, provisioning…' },
  { key: 'problem', label: 'Problem', hint: 'Root cause of recurring incidents' },
  { key: 'change', label: 'Change', hint: 'Planned modification with approval' },
];

interface FormState {
  type: TicketType;
  customerId: string;
  siteId: string;
  serviceId: string;
  contractId: string;
  title: string;
  description: string;
  categoryId: string;
  subcategoryId: string;
  impactId: string;
  urgencyId: string;
  priorityId: string;
  securitySeverityId: string;
  requesterContactId: string;
  requesterUserId: string;
  assignedTeamId: string;
  assigneeId: string;
  catalogItemId: string;
  formData: Record<string, unknown>;
  tags: string;
  isMajor: boolean;
  changeType: string;
  riskId: string;
  scheduledStart: string;
  scheduledEnd: string;
  implementationPlan: string;
  backoutPlan: string;
  justification: string;
  changeTemplateId: string;
  symptoms: string;
}

const empty = (type: TicketType, customerId = ''): FormState => ({ type, customerId, siteId: '', serviceId: '', contractId: '', title: '', description: '', categoryId: '', subcategoryId: '', impactId: '', urgencyId: '', priorityId: '', securitySeverityId: '', requesterContactId: '', requesterUserId: '', assignedTeamId: '', assigneeId: '', catalogItemId: '', formData: {}, tags: '', isMajor: false, changeType: 'normal', riskId: '', scheduledStart: '', scheduledEnd: '', implementationPlan: '', backoutPlan: '', justification: '', changeTemplateId: '', symptoms: '' });

const nn = (v: string) => (v ? v : null);
/** "Restart Service · Server › OS Administration · Candidate · Low · pre-approved": the option text of a template in the select (a name alone repeats eleven times in the master). */
function templateOptionLabel(t: ChangeTemplate, byId: (id?: string | null) => ConfigOption | undefined) {
  const path = t.path ?? pathLabel(byId(t.categoryId), byId) ?? '';
  const where = path.endsWith(t.name) ? path.slice(0, Math.max(0, path.length - t.name.length - 3)) : path;
  const candidate = t.candidate ? `Candidate · ${t.candidateRisk === 'low' ? 'Low' : t.candidateRisk === 'high' ? 'High' : 'Medium'}` : null;
  return [t.name, where || null, candidate, t.riskLabel && !candidate ? `risk ${t.riskLabel.toLowerCase()}` : null, t.skipApproval ? 'pre-approved' : null].filter(Boolean).join(' · ');
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Prefill parameters (from the assistant or a link): ids must be well formed, text is capped. */
const idParam = (v: string | null) => (v && UUID.test(v) ? v : '');
const textParam = (v: string | null, max: number) => (v ?? '').slice(0, max);

export default function TicketCreatePage() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const qc = useQueryClient();
  const user = useAuthStore((s) => s.user)!;
  const can = useAuthStore((s) => s.can);
  const isCustomer = user.userType === 'customer';
  const { options, byId, lookups } = useLookups();
  const engineers = useEngineers();
  // Under `customer_live_before_tickets = all` the picker lists live customers only (the API refuses the rest); under `portal` the staff form still lists them and says so.
  const liveRule = useEnforcement()['enforcement.customer_live_before_tickets'];
  const customers = useCustomersLookup({ live: liveRule === 'all' });
  const [f, setF] = useState<FormState>(() => ({
    ...empty((search.get('type') as TicketType) || 'incident', isCustomer ? (user.customerId ?? '') : idParam(search.get('customerId'))),
    title: textParam(search.get('title'), 300),
    description: textParam(search.get('description'), 20000),
    priorityId: isCustomer ? '' : idParam(search.get('priorityId')),
    serviceId: idParam(search.get('serviceId')),
    siteId: idParam(search.get('siteId')),
    categoryId: idParam(search.get('categoryId')),
    catalogItemId: idParam(search.get('catalogItemId')),
    changeTemplateId: idParam(search.get('templateId')),
  }));
  const mounted = useRef(false);
  const [cis, setCis] = useState<PickerItem[]>([]);
  const [assets, setAssets] = useState<PickerItem[]>([]);
  // Files chosen now are uploaded to the ticket right after it is created.
  const [files, setFiles] = useState<File[]>([]);
  const [filesVisible, setFilesVisible] = useState(true);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  // The Team field follows the routing's suggestion until the engineer touches it; an untouched suggestion is sent as "automatic" so the record says which rule chose the team.
  const teamTouched = useRef(false);
  // The Requester follows the customer's primary contact (the site's contact when one is picked) until the engineer picks or clears one.
  const requesterTouched = useRef(false);
  const patch = (p: Partial<FormState>) => setF((s) => ({ ...s, ...p }));
  const enforcement = useEnforcement();

  const customerItems = itemsOf<CustomerLookupItem>(customers.data);
  const pickedCustomer = customerItems.find((c) => c.id === f.customerId);
  const customerState = pickedCustomer ? customerStateWords(pickedCustomer) : null;
  const sites = useQuery({ queryKey: ['customers', f.customerId, 'sites'], queryFn: () => get<unknown>(`/customers/${f.customerId}/sites`).then((d) => itemsOf<{ id: string; name: string; code: string }>(d)), enabled: !!f.customerId, retry: false });
  const contracts = useQuery({ queryKey: ['contracts', 'lookup', f.customerId], queryFn: () => get<unknown>('/contracts', { customerId: f.customerId, status: 'active', pageSize: 100 }).then((d) => itemsOf<{ id: string; number: string; name: string }>(d)), enabled: !!f.customerId && !isCustomer, retry: false });
  // The chosen request type by id (prefilled from a link or picked in the CatalogItemPicker, which seeds this cache); the list itself is browsed inside the picker.
  const catalogItemQ = useQuery({ queryKey: ['catalog', 'item', f.catalogItemId], queryFn: () => get<CatalogItem>(`/catalog/items/${f.catalogItemId}`), enabled: f.type === 'request' && !!f.catalogItemId, staleTime: 60_000, retry: false });
  const matrix = useQuery({ queryKey: ['config', 'priority-matrix'], queryFn: () => get<{ impactId: string; urgencyId: string; priorityId: string }[]>('/config/priority-matrix'), staleTime: 5 * 60_000 });
  const scope = useQuery({
    queryKey: ['tickets', 'scope-preview', f.customerId, f.serviceId, f.siteId, f.categoryId, cis[0]?.id],
    queryFn: () => ticketsApi.scopePreview({ customerId: f.customerId, serviceId: nn(f.serviceId), siteId: nn(f.siteId), ticketCategoryId: nn(f.categoryId), primaryCiId: cis[0]?.id ?? null }),
    enabled: !!f.customerId && (!!f.serviceId || !!f.siteId),
    retry: false,
  });

  const catalogItem = f.type === 'request' && f.catalogItemId ? catalogItemQ.data ?? null : null;
  const catalogForm = useMemo(() => effectiveFormOf(catalogItem), [catalogItem]);
  const category = byId(f.categoryId);
  const services = lookups?.services ?? [];
  // The creation rules read the form the way the API reads the request: the domain is the category's, else the chosen service's.
  const facts: CreationFacts = { isCustomer, categoryDomain: category?.domain ?? null, categoryIsRoot: category?.type === 'ticket_service_area', serviceDomain: services.find((sv) => sv.id === f.serviceId)?.domain ?? null, catalogItem: catalogItem ? { ticketCategoryId: catalogItem.ticketCategoryId ?? null, defaultPriorityId: catalogItem.defaultPriorityId ?? null } : null };
  const isSoc = derivedDomain(facts) === 'soc';
  const marks = requiredFields(enforcement, f, facts);
  const matrixPriority = useMemo(() => {
    if (!f.impactId || !f.urgencyId) return null;
    const cell = (matrix.data ?? []).find((c) => c.impactId === f.impactId && c.urgencyId === f.urgencyId);
    return cell ? byId(cell.priorityId) ?? null : null;
  }, [f.impactId, f.urgencyId, matrix.data, byId]);
  const effectivePriority = matrixPriority ?? byId(f.priorityId) ?? (catalogItem?.defaultPriorityId ? byId(catalogItem.defaultPriorityId) : undefined) ?? options('ticket_priority').find((p) => p.isDefault);

  // When a catalog item is chosen, pre-fill its classification, service and fulfilment team (the engineer can still change them).
  useEffect(() => {
    if (!catalogItem) return;
    patch({ categoryId: catalogItem.ticketCategoryId ?? catalogItem.categoryId ?? f.categoryId, serviceId: catalogItem.serviceId ?? f.serviceId, assignedTeamId: catalogItem.teamId ?? f.assignedTeamId, assigneeId: catalogItem.teamId && catalogItem.teamId !== f.assignedTeamId ? '' : f.assigneeId, formData: {} });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogItem?.id]);
  useEffect(() => {
    if (f.type !== 'request' && f.catalogItemId) patch({ catalogItemId: '', formData: {} });
  }, [f.type, f.catalogItemId]);
  // Standard change templates: the plans are prefilled; a pre-approved template skips approval on the server.
  const templates = useQuery({ queryKey: changeKeys.templates({ customerId: f.customerId || 'all' }), queryFn: () => changesApi.templates({ customerId: f.customerId || undefined }), enabled: f.type === 'change' && !isCustomer, staleTime: 60_000 });
  const template = useMemo(() => (templates.data?.items ?? []).find((t) => t.id === f.changeTemplateId) ?? null, [templates.data, f.changeTemplateId]);
  useEffect(() => {
    if (!template) return;
    // The template classifies the change fully (category and activity); a template without an activity keeps the form's leaf only while the category stays the same.
    const categoryId = template.categoryId ?? f.categoryId;
    const subcategoryId = template.subcategoryId ?? (categoryId === f.categoryId ? f.subcategoryId : '');
    patch({ changeType: template.changeType, riskId: template.riskId ?? f.riskId, implementationPlan: template.implementationPlan ?? f.implementationPlan, backoutPlan: template.backoutPlan ?? f.backoutPlan, justification: template.justification ?? f.justification, categoryId, subcategoryId, serviceId: template.serviceId ?? f.serviceId, title: f.title || template.titleTemplate || '', description: f.description || template.descriptionTemplate || '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template?.id]);
  // What the routing would decide (the rules, the service default, the contract team, the fallback) for the ticket being typed; the
  // Team field shows it as its suggestion. Requests follow their catalog item's team instead, and customers never see the field.
  const previewInput = !isCustomer && f.type !== 'request' && f.customerId && (f.categoryId || f.serviceId) ? { ticketType: f.type, customerId: f.customerId, categoryId: nn(f.categoryId), subcategoryId: nn(f.subcategoryId), serviceId: nn(f.serviceId), siteId: nn(f.siteId), priorityId: matrixPriority ? matrixPriority.id : nn(f.priorityId) } : null;
  const assignPreview = useQuery({ queryKey: ['tickets', 'assignment-preview', previewInput], queryFn: () => ticketsApi.assignmentPreview(previewInput!), enabled: !!previewInput, staleTime: 30_000, retry: false });
  const suggestedTeamId = previewInput ? assignPreview.data?.teamId ?? null : null;
  useEffect(() => {
    if (teamTouched.current || isCustomer || f.type === 'request') return;
    // Nothing to preview any more (the customer or the classification was cleared): an untouched suggestion goes with it.
    if (!previewInput) {
      if (f.assignedTeamId) patch({ assignedTeamId: '', assigneeId: '' });
      return;
    }
    if (!assignPreview.data) return;
    const next = assignPreview.data.teamId ?? '';
    if (next !== f.assignedTeamId) patch({ assignedTeamId: next, assigneeId: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignPreview.data?.teamId, !!previewInput, f.type]);
  // The suggestion stands (untouched, no engineer chosen): the server routes the ticket itself and the record says which rule chose the team.
  const teamSuggested = !teamTouched.current && !!suggestedTeamId && f.assignedTeamId === suggestedTeamId && !f.assigneeId;
  const suggestionLine = teamSuggested && assignPreview.data ? (assignPreview.data.source === 'rule' ? `Suggested by the rule "${assignPreview.data.ruleName}"` : assignPreview.data.source === 'service' ? "Suggested: the service's default team" : assignPreview.data.source === 'contract' ? "Suggested: the contract's team" : 'Suggested: the fallback team') : null;
  // Clashes with other windows and blackouts, checked as the window is typed.
  const previewKey = f.type === 'change' && f.customerId && f.scheduledStart ? { customerId: f.customerId, scheduledStart: new Date(f.scheduledStart).toISOString(), scheduledEnd: f.scheduledEnd ? new Date(f.scheduledEnd).toISOString() : undefined, changeType: f.changeType, ciIds: cis.map((c) => c.id) } : null;
  const conflictPreview = useQuery({ queryKey: ['changes', 'preview', previewKey], queryFn: () => changesApi.previewConflicts(previewKey!), enabled: !!previewKey && !Number.isNaN(new Date(f.scheduledStart).getTime()), staleTime: 15_000 });
  useEffect(() => {
    // The first run keeps a prefilled site; later customer changes reset what depends on the customer.
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    setCis([]);
    setAssets([]);
    requesterTouched.current = false;
    patch({ siteId: '', contractId: '', requesterContactId: '', requesterUserId: '' });
  }, [f.customerId]);
  // The proposed requester: the customer's primary contact, or the site's contact once a site is picked, until the engineer touches the field.
  const candidates = useRequesterCandidates(!isCustomer && f.customerId ? f.customerId : null);
  useEffect(() => {
    if (isCustomer || !f.customerId || !candidates.contactsReady || requesterTouched.current) return;
    const proposed = defaultRequesterContact(candidates.contacts, f.siteId || null) ?? '';
    if (proposed !== f.requesterContactId || (proposed && f.requesterUserId)) patch({ requesterContactId: proposed, requesterUserId: proposed ? '' : f.requesterUserId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates.contacts, candidates.contactsReady, f.siteId, f.customerId]);

  // A request classifies to the activity sub (the catalog item is the leaf); a problem may stop at the catalog; an incident or change goes to the leaf.
  const classificationLevels: ClassificationLevels = f.type === 'request' ? 'category' : f.type === 'problem' ? 'leaf-optional' : 'leaf';
  const teamEngineers = (engineers.data ?? []).filter((e) => !f.assignedTeamId || e.teamIds.includes(f.assignedTeamId));

  const create = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = {
        type: f.type,
        customerId: f.customerId,
        siteId: nn(f.siteId),
        serviceId: nn(f.serviceId),
        contractId: nn(f.contractId),
        title: f.title.trim(),
        description: f.description.trim() || null,
        categoryId: nn(f.categoryId),
        subcategoryId: nn(f.subcategoryId),
        impactId: nn(f.impactId),
        urgencyId: nn(f.urgencyId),
        priorityId: matrixPriority ? null : nn(f.priorityId),
        securitySeverityId: isSoc ? nn(f.securitySeverityId) : null,
        requesterContactId: isCustomer ? null : nn(f.requesterContactId),
        requesterUserId: isCustomer ? null : nn(f.requesterUserId),
        assignedTeamId: teamSuggested ? null : nn(f.assignedTeamId),
        assigneeId: nn(f.assigneeId),
        catalogItemId: f.type === 'request' ? nn(f.catalogItemId) : null,
        formData: f.type === 'request' && f.catalogItemId ? f.formData : {},
        tags: f.tags.split(',').map((t) => t.trim()).filter(Boolean),
        isMajor: f.type === 'incident' ? f.isMajor : false,
        primaryCiId: cis[0]?.id ?? null,
        ciIds: cis.map((c) => c.id),
        primaryAssetId: assets[0]?.id ?? null,
        assetIds: assets.map((a) => a.id),
      };
      if (f.type === 'change' && f.changeTemplateId) body.changeTemplateId = f.changeTemplateId;
      if (f.type === 'change') body.change = { changeType: f.changeType, riskId: nn(f.riskId), scheduledStart: nn(f.scheduledStart) ? new Date(f.scheduledStart).toISOString() : null, scheduledEnd: nn(f.scheduledEnd) ? new Date(f.scheduledEnd).toISOString() : null, implementationPlan: f.implementationPlan || null, backoutPlan: f.backoutPlan || null, justification: f.justification || null };
      if (f.type === 'problem') body.problem = { symptoms: f.symptoms || null };
      const t = await ticketsApi.create(body);
      let attached = 0;
      if (files.length) {
        const r = await uploadAttachments(files, { entityType: 'ticket', entityId: t.id, customerId: t.customerId, customerVisible: isCustomer ? true : filesVisible }, (done, total, name) => setUploadNote(name ? `Uploading ${done + 1}/${total}…` : null));
        reportUploadFailures(r);
        attached = r.ok.length;
      }
      return { ticket: t, attached };
    },
    onSuccess: ({ ticket: t, attached }) => {
      toast.success(`${t.number} created${attached ? ` · ${attached} file${attached === 1 ? '' : 's'} attached` : ''}`);
      navigate(isCustomer ? `/portal/tickets/${t.id}` : `/tickets/${t.id}`);
    },
    // A refusal names the rule's fields (`details.missing`): the toast prints the same line the form shows under Create.
    onError: (e: Error & { details?: { missing?: string[] } }) => toast.error(e.message, { description: e.details?.missing?.length && !e.message.includes('Missing:') ? missingLine(e.details.missing) : undefined }),
  });

  // Create waits for the columns the API cannot do without (a customer, a title, a request's complete form) and for the creation
  // rules of Administration → Settings → Enforcement, computed by the same shared function the API refuses with; the line under
  // the button names what is still missing.
  const blockers = createBlockers(enforcement, f, facts, { formComplete: f.type !== 'request' || !f.catalogItemId || (!!catalogItem && formComplete(catalogForm, f.formData)) });
  const valid = blockers.length === 0;
  const scopeStatus = (scope.data?.status ?? 'unknown') as ScopeStatus;

  return (
    <div className="max-w-6xl">
      <PageHeader
        title="New ticket"
        breadcrumb={<span className="hover:underline cursor-pointer" onClick={() => navigate(-1)}>Tickets</span>}
        actions={
          <div className="flex flex-col items-end gap-1.5 min-w-0">
            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={() => navigate(-1)} icon={<X className="h-4 w-4" />}>
                Cancel
              </Button>
              <Button onClick={() => create.mutate()} loading={create.isPending} disabled={!valid} icon={<Save className="h-4 w-4" />} data-testid="ticket-create">
                {uploadNote ?? `Create ${TYPES.find((t) => t.key === f.type)?.label.toLowerCase()}`}
              </Button>
            </div>
            <MissingLine items={blockers} className="text-right max-w-[22rem]" testId="create-missing" />
          </div>
        }
      />

      {/* type selector */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
        {TYPES.filter((t) => !isCustomer || t.key === 'incident' || t.key === 'request').map((t) => (
          <button key={t.key} onClick={() => patch({ type: t.key })} className={cn('card text-left px-3 py-2 transition-colors', f.type === t.key ? 'border-brand-500 ring-2 ring-brand-500/20' : 'hover:border-brand-300')}>
            <div className="flex items-center gap-2">
              <TypeBadge type={t.key} short className="px-1 py-0 text-[10px]" />
              <span className="font-medium text-[13px]">{t.label}</span>
            </div>
            <div className="text-[11.5px] text-muted mt-0.5">{t.hint}</div>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-4 items-start">
        <div className="flex flex-col gap-4">
          <Card title="Details">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {!isCustomer && (
                <Field label="Customer" required /* ui-lint: schema-required (a column of the ticket, not a rule) */>
                  <Select value={f.customerId} onChange={(e) => patch({ customerId: e.target.value })} placeholder="Select customer…" options={customerItems.map((c) => ({ value: c.id, label: `${c.name} (${c.code})` }))} />
                  {customerState && pickedCustomer && (
                    <div className="text-[12.5px] text-amber-700 flex flex-wrap items-center gap-x-2" data-testid="customer-state" data-rule="enforcement.customer_live_before_tickets" role="status">
                      <span>{pickedCustomer.name} {customerState}.</span>
                      {can('customers:manage') && <Link to={`/customers/${pickedCustomer.id}/setup`} className="font-medium text-brand-700 hover:underline">Continue setup</Link>}
                    </div>
                  )}
                </Field>
              )}
              <Field label="Site">
                <Select value={f.siteId} onChange={(e) => patch({ siteId: e.target.value })} placeholder={f.customerId ? 'Any site' : 'Select a customer first'} disabled={!f.customerId} options={(sites.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
              </Field>
              {!isCustomer && (
                <Field label="Requester" className="sm:col-span-2" rule="enforcement.ticket_requester_required" required={isRequired(marks, 'requesterContactId')} hint={f.customerId && !f.requesterContactId && !f.requesterUserId && candidates.contactsReady && !candidates.contacts.some((c) => c.isPrimary) ? 'This customer has no primary contact: pick one of its contacts or add the caller.' : f.type === 'problem' || f.type === 'change' ? 'Optional on a problem or a change: the record shows who raised it.' : undefined}>
                  <RequesterPicker
                    customerId={f.customerId}
                    siteId={f.siteId || null}
                    value={{ contactId: f.requesterContactId || null, userId: f.requesterUserId || null }}
                    onChange={(v) => {
                      requesterTouched.current = true;
                      patch({ requesterContactId: v.contactId ?? '', requesterUserId: v.userId ?? '' });
                    }}
                  />
                </Field>
              )}
              <Field label="Service">
                <Select value={f.serviceId} onChange={(e) => patch({ serviceId: e.target.value })} placeholder="Select service…" options={services.map((s) => ({ value: s.id, label: s.name }))} />
              </Field>
              {!isCustomer && (
                <Field label="Contract" hint={scope.data?.contract && !f.contractId ? `Auto: ${scope.data.contract.number}${scope.data.contract.slaPolicyName ? ` · ${scope.data.contract.slaPolicyName}` : ''}` : undefined}>
                  <Select value={f.contractId} onChange={(e) => patch({ contractId: e.target.value })} placeholder="Automatic" disabled={!f.customerId} options={(contracts.data ?? []).map((c) => ({ value: c.id, label: `${c.number} · ${c.name}` }))} />
                </Field>
              )}
              {f.type === 'request' && (
                <Field label="Request type" className="sm:col-span-2" hint={f.catalogItemId && !catalogItem ? (catalogItemQ.isError ? 'This request type is not available; pick another.' : 'Loading the request type…') : undefined}>
                  <CatalogItemPicker
                    value={catalogItem}
                    portal={isCustomer}
                    onChange={(item) => {
                      if (item) qc.setQueryData(['catalog', 'item', item.id], item);
                      patch({ catalogItemId: item?.id ?? '', formData: {} });
                    }}
                  />
                  {catalogItem && (
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-muted" data-testid="catalog-item-summary">
                      {catalogPathOf(catalogItem) && <span>{catalogPathOf(catalogItem)}</span>}
                      {catalogItem.fulfilmentClassLabel && <span title="Fulfilment class: the resolution clock inside the customer's SLA policy">Target: {catalogItem.fulfilmentClassLabel}</span>}
                      {catalogItem.approvalWorkflowName && <span>Approval: {catalogItem.approvalWorkflowName}</span>}
                      {catalogItem.teamName && <span>Team: {catalogItem.teamName}</span>}
                    </div>
                  )}
                </Field>
              )}
              <Field label="Title" required /* ui-lint: schema-required (a column of the ticket, not a rule) */ className="sm:col-span-2">
                <Input autoFocus value={f.title} onChange={(e) => patch({ title: e.target.value })} placeholder="Short, specific summary" maxLength={300} />
              </Field>
              {catalogItem && catalogForm.length > 0 && (
                <div className="sm:col-span-2 rounded-lg border border-default bg-surface-2/40 p-3" data-testid="catalog-item-form">
                  <div className="text-[12.5px] font-medium mb-0.5">{catalogItem.name} form</div>
                  {!catalogItem.formSchema?.length && <div className="text-[11.5px] text-muted mb-2">This request type has no form of its own, so the one Details field is required.</div>}
                  <CatalogForm schema={catalogForm} value={f.formData} onChange={(formData) => patch({ formData })} />
                </div>
              )}
              <Field label="Description" className="sm:col-span-2" rule="enforcement.ticket_description_required" required={isRequired(marks, 'description')} hint={isRequired(marks, 'description') && enforcement['enforcement.ticket_description_min_chars'] > 1 ? `At least ${enforcement['enforcement.ticket_description_min_chars']} characters` : undefined}>
                <Textarea
                  value={f.description}
                  onChange={(e) => patch({ description: e.target.value })}
                  placeholder={f.type === 'incident' ? 'What is affected, since when, what has been tried…' : 'Details'}
                  className="min-h-[120px]"
                  onPaste={(e) => {
                    const fs = pastedFiles(e);
                    if (fs.length) {
                      e.preventDefault();
                      setFiles((cur) => addFiles(cur, fs));
                    }
                  }}
                />
              </Field>
              <Field label="Attachments" className="sm:col-span-2" hint={`${UPLOAD_HINT} · a screenshot pasted into the description is attached too`}>
                <FilePicker files={files} onChange={setFiles} disabled={create.isPending} />
                {!isCustomer && files.length > 0 && <Checkbox checked={filesVisible} onChange={(e) => setFilesVisible(e.target.checked)} label="Visible to the customer" className="mt-1" />}
              </Field>
            </div>
          </Card>

          <Card title="Classification" actions={<ClassifyDraftButton title={f.title} description={f.description} customerId={f.customerId || undefined} type={f.type} onApply={(r) => patch({ categoryId: r.categoryId ?? '', subcategoryId: r.subcategoryId ?? '', impactId: r.impactId ?? '', urgencyId: r.urgencyId ?? '', priorityId: !isCustomer && r.priorityId ? r.priorityId : f.priorityId })} />}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Classification" className="sm:col-span-2" rule="enforcement.ticket_classification_required" required={isRequired(marks, 'categoryId') || isRequired(marks, 'subcategoryId')} hint={category && category.domain !== 'general' ? `${category.domain.toUpperCase().replace('_', ' ')} domain` : isRequired(marks, 'subcategoryId') ? 'Down to the type or activity' : isRequired(marks, 'categoryId') ? 'A category below the service area' : undefined}>
                <ClassificationPicker required={isRequired(marks, 'categoryId') || isRequired(marks, 'subcategoryId')} value={{ categoryId: f.categoryId || null, subcategoryId: f.subcategoryId || null }} onChange={(v) => patch({ categoryId: v.categoryId ?? '', subcategoryId: v.subcategoryId ?? '' })} ticketType={f.type} levels={classificationLevels} placeholder={f.type === 'request' ? 'Service area › category…' : f.type === 'change' ? 'Service area › category › activity…' : 'Service area › category › type…'} />
              </Field>
              <Field label="Impact" rule="enforcement.ticket_impact_urgency_required" required={isRequired(marks, 'impactId')}>
                <Select value={f.impactId} onChange={(e) => patch({ impactId: e.target.value })} placeholder="Select…" options={options('ticket_impact').map((o) => ({ value: o.id, label: o.label }))} />
              </Field>
              <Field label="Urgency" rule="enforcement.ticket_impact_urgency_required" required={isRequired(marks, 'urgencyId')}>
                <Select value={f.urgencyId} onChange={(e) => patch({ urgencyId: e.target.value })} placeholder="Select…" options={options('ticket_urgency').map((o) => ({ value: o.id, label: o.label }))} />
              </Field>
              {!isCustomer && (
                <Field label="Priority" hint={matrixPriority ? 'Derived from impact × urgency' : undefined}>
                  <div className="flex items-center gap-2">
                    <Select value={matrixPriority ? matrixPriority.id : f.priorityId} onChange={(e) => patch({ priorityId: e.target.value })} disabled={!!matrixPriority} placeholder="Default" options={options('ticket_priority').map((o) => ({ value: o.id, label: o.label }))} />
                  </div>
                </Field>
              )}
              <Field label="Effective priority">
                <div className="h-[34px] flex items-center">
                  <PriorityBadge priority={effectivePriority ? { id: effectivePriority.id, key: effectivePriority.key, label: effectivePriority.label, color: effectivePriority.color ?? null, level: effectivePriority.level } : null} />
                </div>
              </Field>
              {isSoc && (
                <Field label="Security severity" rule="enforcement.security_severity_required" required={isRequired(marks, 'securitySeverityId')} hint={category?.domain === 'soc' ? undefined : 'The chosen service is a security service'}>
                  <Select value={f.securitySeverityId} onChange={(e) => patch({ securitySeverityId: e.target.value })} placeholder="Select…" options={options('security_severity').map((o) => ({ value: o.id, label: o.label }))} />
                </Field>
              )}
              {!isCustomer && (
                <Field label="Tags" hint="Comma separated">
                  <Input value={f.tags} onChange={(e) => patch({ tags: e.target.value })} placeholder="outage, vip" />
                </Field>
              )}
              {f.type === 'incident' && !isCustomer && (
                <div className="sm:col-span-2">
                  <Checkbox checked={f.isMajor} onChange={(e) => patch({ isMajor: e.target.checked })} label={<span className="inline-flex items-center gap-1"><Flame className="h-3.5 w-3.5 text-red-500" /> Major incident</span>} />
                </div>
              )}
            </div>
          </Card>

          {f.type === 'change' && (
            <Card title="Change">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {!isCustomer && (
                  <Field label="Standard change template" className="sm:col-span-2" hint={template ? undefined : 'Prefills the classification and the plans; a pre-approved template skips approval'}>
                    <Select value={f.changeTemplateId} onChange={(e) => patch({ changeTemplateId: e.target.value })} placeholder="No template" options={(templates.data?.items ?? []).map((t) => ({ value: t.id, label: templateOptionLabel(t, byId) }))} data-testid="change-template" />
                    {template && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted" data-testid="change-template-summary">
                        {(template.path ?? pathLabel(byId(template.categoryId), byId)) && (
                          <span className="inline-flex items-center gap-1 min-w-0"><Layers className="h-3.5 w-3.5 text-subtle shrink-0" /> <span className="truncate">{template.path ?? pathLabel(byId(template.categoryId), byId)}</span></span>
                        )}
                        <CandidateBadge t={template} />
                        {template.skipApproval ? <Badge color="green"><ShieldCheck className="h-3 w-3" /> Pre-approved: no approval workflow</Badge> : <Badge color="amber"><ShieldQuestion className="h-3 w-3" /> Needs approval</Badge>}
                        {template.riskLabel && <Badge color="slate">Risk: {template.riskLabel}</Badge>}
                        {template.description && template.description !== template.path && <span className="basis-full">{template.description}</span>}
                      </div>
                    )}
                    <div className="mt-1 text-[12px]"><Link to="/operations/change-catalog" className="text-brand-700 hover:underline">Browse the catalog</Link></div>
                  </Field>
                )}
                <Field label="Change type">
                  <Select value={f.changeType} onChange={(e) => patch({ changeType: e.target.value })} options={[{ value: 'standard', label: 'Standard (pre-approved)' }, { value: 'normal', label: 'Normal' }, { value: 'emergency', label: 'Emergency' }]} />
                </Field>
                <Field label="Risk">
                  <Select value={f.riskId} onChange={(e) => patch({ riskId: e.target.value })} placeholder="Default" options={options('change_risk').map((o) => ({ value: o.id, label: o.label }))} />
                </Field>
                <Field label="Planned start">
                  <Input type="datetime-local" value={f.scheduledStart} onChange={(e) => patch({ scheduledStart: e.target.value })} />
                </Field>
                <Field label="Planned end">
                  <Input type="datetime-local" value={f.scheduledEnd} onChange={(e) => patch({ scheduledEnd: e.target.value })} />
                </Field>
                {previewKey && conflictPreview.data && (
                  <div className="sm:col-span-2">
                    {conflictPreview.data.conflicts.length ? <ConflictList conflicts={conflictPreview.data.conflicts} /> : <div className="text-[12.5px] text-emerald-700">No clash with another change or a blackout window.</div>}
                  </div>
                )}
                <Field label="Justification" className="sm:col-span-2">
                  <Textarea value={f.justification} onChange={(e) => patch({ justification: e.target.value })} />
                </Field>
                <Field label="Implementation plan">
                  <Textarea value={f.implementationPlan} onChange={(e) => patch({ implementationPlan: e.target.value })} />
                </Field>
                <Field label="Backout plan">
                  <Textarea value={f.backoutPlan} onChange={(e) => patch({ backoutPlan: e.target.value })} />
                </Field>
              </div>
            </Card>
          )}
          {f.type === 'problem' && (
            <Card title="Problem">
              <Field label="Symptoms">
                <Textarea value={f.symptoms} onChange={(e) => patch({ symptoms: e.target.value })} placeholder="Observed symptoms and affected incidents" />
              </Field>
            </Card>
          )}
        </div>

        <div className="flex flex-col gap-4 lg:sticky lg:top-4">
          {f.type === 'incident' && <KnownErrorSuggestions q={f.title} customerId={f.customerId || undefined} serviceId={f.serviceId || undefined} title="Known errors with a workaround" />}
          <Card title="Scope">
            {!f.customerId || (!f.serviceId && !f.siteId) ? (
              <div className="text-[12.5px] text-muted">Select a customer and service (or site) to preview the scope classification.</div>
            ) : scope.isFetching && !scope.data ? (
              <div className="text-[12.5px] text-muted">Evaluating…</div>
            ) : scope.isError ? (
              <div className="text-[12.5px] text-muted">Scope preview unavailable.</div>
            ) : (
              <div className="flex flex-col gap-2">
                <ScopeBadge status={scopeStatus} detail={scope.data?.contract?.number} />
                <div className="text-[12.5px] text-muted">{scope.data?.reason}</div>
                {scope.data?.contract?.slaPolicyName && <div className="text-[12px] text-subtle">SLA policy: {scope.data.contract.slaPolicyName}</div>}
                {(scope.data?.explanations ?? []).map((line) => (
                  <div key={line} className="text-[12.5px] text-amber-700" data-testid="scope-explanation" data-rule="enforcement.customer_contract_before_tickets">{line}.</div>
                ))}
                <div className="text-[11.5px] text-subtle inline-flex items-center gap-1">
                  <AlertTriangle className="h-3 w-3" /> Scope is informational and never blocks work.
                </div>
              </div>
            )}
          </Card>

          {!isCustomer && (
            <Card title="Assignment" actions={<span className="text-[11px] text-subtle">Optional · rules apply otherwise</span>}>
              <div className="flex flex-col gap-3">
                <Field label="Team" hint={suggestionLine ? `${suggestionLine} · change it to override` : undefined}>
                  <Select
                    value={f.assignedTeamId}
                    onChange={(e) => {
                      teamTouched.current = true;
                      patch({ assignedTeamId: e.target.value, assigneeId: '' });
                    }}
                    placeholder="Automatic"
                    options={(lookups?.teams ?? []).map((t) => ({ value: t.id, label: t.name }))}
                    data-testid="ticket-team"
                  />
                </Field>
                <Field label="Engineer">
                  <Select value={f.assigneeId} onChange={(e) => patch({ assigneeId: e.target.value })} placeholder="Unassigned" options={teamEngineers.map((u) => ({ value: u.id, label: u.name }))} />
                </Field>
              </div>
            </Card>
          )}

          <Card title="Affected items">
            <div className="flex flex-col gap-3">
              <Field label="Configuration items" hint={cis.length ? 'First item is the primary CI' : undefined}>
                <EntityPicker
                  multiple
                  queryKey={`cis-${f.customerId}`}
                  disabled={!f.customerId}
                  placeholder={f.customerId ? 'Search CIs by name, hostname, IP…' : 'Select a customer first'}
                  value={cis}
                  onChange={setCis}
                  search={async (q) => itemsOf<{ id: string; name: string; hostname?: string | null; ipAddress?: string | null }>(await get<unknown>('/cmdb/cis', { customerId: f.customerId, q, pageSize: 20 })).map((c) => ({ id: c.id, label: c.name, sublabel: [c.hostname, c.ipAddress].filter(Boolean).join(' · ') || null }))}
                />
              </Field>
              <Field label="Assets">
                <EntityPicker
                  multiple
                  queryKey={`assets-${f.customerId}`}
                  disabled={!f.customerId}
                  placeholder={f.customerId ? 'Search assets by tag, name, serial…' : 'Select a customer first'}
                  value={assets}
                  onChange={setAssets}
                  search={async (q) => itemsOf<{ id: string; tag: string; name: string; serialNumber?: string | null }>(await get<unknown>('/assets', { customerId: f.customerId, q, pageSize: 20 })).map((a) => ({ id: a.id, label: `${a.tag} · ${a.name}`, sublabel: a.serialNumber ?? null }))}
                />
              </Field>
            </div>
          </Card>
          {category && <Badge color="slate" className="self-start">Domain: {category.domain}</Badge>}
        </div>
      </div>
    </div>
  );
}
