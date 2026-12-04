import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Pencil, Trash2, ShieldCheck, CheckCircle2, ClipboardCheck } from 'lucide-react';
import { Button, Badge, ConfirmDialog, FilterGroup, FilterOptions, type Column, type AppliedFilter } from '@/components/ui';
import { SectionHeader } from '@/components/admin/AdminLayout';
import { ConfigTable, ActiveDot, MonoCell, MutedCell } from '@/components/admin/ConfigTable';
import { ConfigToolbar } from '@/components/admin/ConfigToolbar';
import { FormDialog, useEditor, type FieldSpec } from '@/components/admin/FormDialog';
import { MultiSelect } from '@/components/admin/inputs';
import { useAdminMutation } from '@/components/admin/api';
import { useLookups, useCustomersLookup } from '@/hooks/useLookups';
import { useConfigFilter } from '@/hooks/useConfigFilter';
import { useListState } from '@/hooks/useListState';
import { relativeTime } from '@/lib/format';
import { changesApi, changeKeys, type ChangeTemplate } from '@/components/changes/api';
import { CandidateBadge } from '@/components/changes/TemplateCard';
import { ClassificationPicker } from '@/components/tickets/ClassificationPicker';
import { pathLabelOf } from '@/lib/optionPath';

type Values = Record<string, unknown>;
const TYPE_OPTIONS = [
  { value: 'standard', label: 'Standard (pre-approved)' },
  { value: 'normal', label: 'Normal' },
  { value: 'emergency', label: 'Emergency' },
];
/** The view the page opens on: the active templates; Proposed is the CAB's review list, All the whole table. */
type Show = 'active' | 'proposed' | 'all';
const SHOW_LABEL: Record<Show, string> = { active: 'Active', proposed: 'Proposed', all: 'All' };
const showOf = (v?: string): Show => (v === 'proposed' || v === 'all' ? v : 'active');
const FILTER_KEYS = ['q', 'show', 'changeType', 'approval', 'candidate', 'page'];
const CANDIDATE_OPTIONS = [
  { value: 'low', label: 'Candidate · Low' },
  { value: 'medium', label: 'Candidate · Medium' },
  { value: 'none', label: 'Not a candidate' },
];
const candidateOf = (r: ChangeTemplate) => (r.candidate ? (r.candidateRisk ?? 'medium') : 'none');
/** The delete confirmation on a loaded default says what a tombstone does; a hand-made template needs no such note. */
const deleteCopy = (r: ChangeTemplate) => (r.system ? 'This is a loaded default: deleting it writes a tombstone, so it does not return on the next seed or upgrade. Deactivate it instead to keep the row. Changes already raised from it keep their details.' : 'Changes already raised from it keep their details.');

/**
 * Standard change templates: repeatable changes raised from a pattern, pre-approved when the template says so. The 107
 * standard-change candidates of the change activity master load inactive and the CAB activates the ones it approves,
 * one by one or for the filtered view; the Show pill (Active, Proposed, All), the search, type, approval and candidate
 * filters live in the URL (`show`, `q`, `changeType`, `approval`, `candidate`).
 */
export default function ChangeTemplatesPage() {
  const q = useQuery({ queryKey: changeKeys.templates({ all: true }), queryFn: () => changesApi.templates({ all: true }) });
  const editor = useEditor<ChangeTemplate>();
  const lookups = useLookups();
  const customers = useCustomersLookup();
  const { state, set } = useListState();
  const show = showOf(state.show);
  const invalidate = [['changes']];
  const create = useAdminMutation((body: Values) => changesApi.createTemplate(body), { invalidate, success: 'Template created' });
  const update = useAdminMutation(({ id, ...body }: Values & { id: string }) => changesApi.updateTemplate(id, body), { invalidate, success: 'Template updated' });
  const remove = useAdminMutation((id: string) => changesApi.deleteTemplate(id), { invalidate, success: 'Template deleted' });
  const [bulkOpen, setBulkOpen] = useState(false);
  const activate = useAdminMutation((ids: string[]) => changesApi.bulkActive(ids, true), {
    invalidate,
    onSuccess: (r) => {
      setBulkOpen(false);
      toast.success(`${r.updated} template${r.updated === 1 ? '' : 's'} activated`);
    },
  });
  const customerOpts = (customers.data?.items ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.code }));
  const riskOpts = lookups.options('change_risk').map((o) => ({ value: o.id, label: o.label }));
  const serviceOpts = (lookups.lookups?.services ?? []).map((s) => ({ value: s.id, label: s.name }));
  const all = useMemo(() => q.data?.items ?? [], [q.data]);
  const counts = q.data?.counts;
  // The Show pill sets the base of the view (as Include inactive does elsewhere): active templates, the proposals, or everything.
  const view = useMemo(() => all.filter(show === 'active' ? (r) => r.isActive : show === 'proposed' ? (r) => r.proposed : () => true), [all, show]);
  const f = useConfigFilter(view, {
    search: [(r) => r.name, (r) => r.key, (r) => r.description, (r) => r.riskLabel, (r) => r.path ?? pathLabelOf(r.categoryId, lookups.byId, r.categoryLabel ?? ''), (r) => r.serviceName, (r) => r.titleTemplate, (r) => (r.candidate ? 'candidate' : ''), (r) => (r.proposed ? 'proposed' : '')],
    selects: [
      { key: 'changeType', label: 'Type', options: TYPE_OPTIONS.map((o) => ({ value: o.value, label: o.label.split(' (')[0]! })), predicate: (r, v) => r.changeType === v },
      { key: 'approval', label: 'Approval', options: [{ value: 'pre', label: 'Pre-approved' }, { value: 'workflow', label: 'Workflow' }], predicate: (r, v) => (r.skipApproval ? 'pre' : 'workflow') === v },
      { key: 'candidate', label: 'Candidate', options: CANDIDATE_OPTIONS, predicate: (r, v) => candidateOf(r) === v },
    ],
    noun: show === 'active' ? ['active template', 'active templates'] : show === 'proposed' ? ['proposed template', 'proposed templates'] : ['template', 'templates'],
    searchPlaceholder: 'Search templates, activities, services',
  });
  const showChip: AppliedFilter[] = show === 'active' ? [] : [{ key: 'show', label: `Show: ${SHOW_LABEL[show]}`, onRemove: () => set({ show: undefined }) }];
  const applied = [...showChip, ...f.toolbar.applied];
  const clearAll = () => set(Object.fromEntries(FILTER_KEYS.map((k) => [k, undefined])));
  const inactiveInView = f.matching.filter((r) => !r.isActive);
  const isLoadedDefault = (r: ChangeTemplate | null) => !!r?.system;

  const fields: FieldSpec<Values>[] = [
    { key: 'name', label: 'Name', type: 'text', required: true, placeholder: 'Firewall firmware patch' },
    { key: 'key', label: 'Key', type: 'key', required: true, disabled: (v) => !!v.id, hint: isLoadedDefault(editor.row) ? 'Loaded default; the key is stable, everything else is yours to change' : undefined },
    { key: 'description', label: 'Description', type: 'textarea', rows: 2, span: 2, placeholder: 'When to use this template' },
    { key: 'changeType', label: 'Change type', type: 'select', options: TYPE_OPTIONS, required: true },
    { key: 'riskId', label: 'Risk', type: 'select', options: riskOpts },
    {
      key: 'classification',
      label: 'Classification',
      type: 'custom',
      span: 2,
      hint: 'Service area › category › activity of the changes raised from it; the activity may be left open. A change activity shows the master\'s guidance under the field.',
      render: ({ values, setValues, disabled }) => (
        <ClassificationPicker
          value={{ categoryId: (values.categoryId as string) || null, subcategoryId: (values.subcategoryId as string) || null }}
          onChange={(v) => setValues({ categoryId: v.categoryId ?? '', subcategoryId: v.subcategoryId ?? '' })}
          ticketType="change"
          levels="leaf-optional"
          disabled={disabled}
          placeholder="Any category"
          data-testid="template-classification"
        />
      ),
    },
    { key: 'serviceId', label: 'Service', type: 'select', options: serviceOpts, hint: 'Prefilled on the change' },
    { key: 'downtimeExpectedMinutes', label: 'Expected downtime (min)', type: 'number', min: 0 },
    { key: 'titleTemplate', label: 'Default title', type: 'text', span: 2, section: 'Prefilled change' },
    { key: 'descriptionTemplate', label: 'Default description', type: 'textarea', rows: 2, span: 2 },
    { key: 'justification', label: 'Justification', type: 'textarea', rows: 2, span: 2 },
    { key: 'implementationPlan', label: 'Implementation plan', type: 'textarea', rows: 4, span: 2 },
    { key: 'testPlan', label: 'Test plan', type: 'textarea', rows: 3, span: 2 },
    { key: 'backoutPlan', label: 'Backout plan', type: 'textarea', rows: 3, span: 2 },
    { key: 'communicationPlan', label: 'Communication plan', type: 'textarea', rows: 2, span: 2 },
    { key: 'skipApproval', label: 'Pre-approved (no approval workflow)', type: 'boolean', section: 'Availability' },
    { key: 'isActive', label: 'Active', type: 'boolean', hint: editor.row?.proposed ? 'A proposal from the change activity master: switch it on once the CAB has approved the model' : undefined },
    { key: 'customerIds', label: 'Offered to', type: 'custom', span: 2, hint: 'Empty = every customer', render: ({ value, onChange, disabled }) => <MultiSelect value={(value as string[]) ?? []} onChange={(ids) => onChange(ids)} options={customerOpts} disabled={disabled} placeholder="Search customers…" /> },
  ];
  const initial: Values = editor.row
    ? { ...editor.row, riskId: editor.row.riskId ?? '', categoryId: editor.row.categoryId ?? '', subcategoryId: editor.row.subcategoryId ?? '', serviceId: editor.row.serviceId ?? '' }
    : { name: '', key: '', description: '', changeType: 'standard', riskId: '', categoryId: '', subcategoryId: '', serviceId: '', downtimeExpectedMinutes: '', titleTemplate: '', descriptionTemplate: '', justification: '', implementationPlan: '', testPlan: '', backoutPlan: '', communicationPlan: '', skipApproval: true, isActive: true, customerIds: [] };
  async function submit(v: Values) {
    const str = (k: string) => ((v[k] as string) || '').trim() || null;
    const body = {
      name: v.name, key: v.key, description: str('description'), changeType: v.changeType || 'standard', riskId: (v.riskId as string) || null, categoryId: (v.categoryId as string) || null, subcategoryId: (v.subcategoryId as string) || null, serviceId: (v.serviceId as string) || null,
      downtimeExpectedMinutes: v.downtimeExpectedMinutes === '' || v.downtimeExpectedMinutes == null ? null : Number(v.downtimeExpectedMinutes),
      titleTemplate: str('titleTemplate'), descriptionTemplate: str('descriptionTemplate'), justification: str('justification'), implementationPlan: str('implementationPlan'), testPlan: str('testPlan'), backoutPlan: str('backoutPlan'), communicationPlan: str('communicationPlan'),
      skipApproval: !!v.skipApproval, isActive: !!v.isActive, customerIds: (v.customerIds as string[]) ?? [],
    };
    if (editor.row) await update.mutateAsync({ id: editor.row.id, ...body });
    else await create.mutateAsync(body);
  }
  const columns: Column<ChangeTemplate>[] = [
    {
      key: 'name',
      header: 'Template',
      render: (r) => (
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="font-medium truncate">{r.name}</span>
            <CandidateBadge t={r} />
          </div>
          <MonoCell>{r.key}</MonoCell>
        </div>
      ),
    },
    { key: 'changeType', header: 'Type', render: (r) => <Badge color={r.changeType === 'emergency' ? 'red' : r.changeType === 'standard' ? 'green' : 'slate'}>{r.changeType}</Badge> },
    { key: 'risk', header: 'Risk', render: (r) => <MutedCell>{r.riskLabel ?? '—'}</MutedCell> },
    { key: 'classification', header: 'Classification', render: (r) => <div className="text-muted text-[12.5px] max-w-[26rem] truncate" title={r.path ?? undefined}>{r.path ?? (r.categoryId ? pathLabelOf(r.categoryId, lookups.byId, r.categoryLabel ?? '…') : '—')}</div> },
    { key: 'approval', header: 'Approval', render: (r) => (r.skipApproval ? <Badge color="green"><ShieldCheck className="h-3 w-3" /> pre-approved</Badge> : <Badge color="amber">workflow</Badge>) },
    { key: 'customers', header: 'Offered to', render: (r) => <MutedCell>{r.customerIds.length ? `${r.customerIds.length} customer${r.customerIds.length === 1 ? '' : 's'}` : 'Every customer'}</MutedCell> },
    { key: 'used', header: 'Used', width: '80px', render: (r) => <span className="tabular-nums text-[12.5px]">{r.usageCount}</span> },
    { key: 'lastUsed', header: 'Last used', width: '120px', render: (r) => <MutedCell>{r.lastUsedAt ? relativeTime(r.lastUsedAt) : 'never'}</MutedCell> },
    {
      key: 'isActive',
      header: 'Status',
      width: '150px',
      render: (r) => (
        <span className="inline-flex items-center gap-2">
          <ActiveDot active={r.isActive} />
          {r.proposed && <Badge color="indigo" data-testid="proposed-pill">Proposed</Badge>}
        </span>
      ),
    },
  ];
  const showOptions = [
    { value: 'active', label: 'Active', count: counts?.active },
    { value: 'proposed', label: 'Proposed', count: counts?.proposed },
    { value: 'all', label: 'All', count: counts?.total },
  ];
  return (
    <div>
      <SectionHeader
        title="Standard change templates"
        description="Repeatable changes raised from a pattern: the plans are prefilled on the new-change form and a pre-approved template skips the approval workflow. Proposed standard changes from the change activity master stay inactive until the CAB activates them; a Low-risk candidate is pre-approved once active, a Medium-risk one keeps the approval workflow."
        actions={<Button icon={<Plus className="h-4 w-4" />} onClick={editor.create}>New template</Button>}
      />
      {q.data?.allInactive && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-default bg-surface-2 px-3 py-2 text-[12.5px]" data-testid="templates-review-hint">
          <ClipboardCheck className="h-4 w-4 text-subtle shrink-0" aria-hidden />
          <span>Review the candidates and activate the ones your CAB approves.</span>
          <span className="text-muted">{counts?.proposed ?? 0} proposed from the change activity master, none active yet.</span>
          {show !== 'proposed' && (
            <Button size="sm" variant="outline" onClick={() => set({ show: 'proposed' })} data-testid="templates-show-proposed">
              Show the proposals
            </Button>
          )}
        </div>
      )}
      <ConfigToolbar
        {...f.toolbar}
        applied={applied}
        onClear={clearAll}
        extra={
          <FilterGroup label="Show">
            <FilterOptions options={showOptions} value={show} onChange={(v) => set({ show: v && v !== 'active' ? String(v) : undefined })} />
          </FilterGroup>
        }
      >
        {inactiveInView.length > 0 && (
          <Button variant="outline" size="sm" icon={<CheckCircle2 className="h-3.5 w-3.5" />} onClick={() => setBulkOpen(true)} title="Activate every inactive template in the current view" data-testid="templates-activate-view">
            Activate the {inactiveInView.length} inactive in this view
          </Button>
        )}
      </ConfigToolbar>
      <ConfigTable<ChangeTemplate>
        columns={columns}
        rows={f.rows}
        pager={f.pager}
        loading={q.isLoading}
        error={q.error}
        retry={() => q.refetch()}
        onRowClick={editor.edit}
        emptyTitle={applied.length ? 'No templates match' : show === 'proposed' ? 'No proposals left to review' : 'No templates yet'}
        emptyDescription={applied.length ? 'Try another search, or clear the conditions in the breadcrumb above.' : show === 'proposed' ? 'Every candidate from the change activity master has been activated or deleted.' : 'Add the standard changes your engineers raise every month.'}
        actions={[
          { label: 'Edit', icon: <Pencil className="h-4 w-4" />, inline: true, onClick: editor.edit },
          { label: 'Delete', icon: <Trash2 className="h-4 w-4" />, danger: true, confirm: (r) => ({ title: `Delete "${r.name}"?`, description: deleteCopy(r), confirmLabel: 'Delete' }), onClick: (r) => remove.mutate(r.id) },
        ]}
      />
      <FormDialog<Values> open={editor.open} onClose={editor.close} title={editor.row ? `Edit ${editor.row.name}` : 'New change template'} fields={fields} initial={initial} onSubmit={submit} variant="drawer" width="max-w-3xl" />
      <ConfirmDialog
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        onConfirm={() => activate.mutate(inactiveInView.map((r) => r.id))}
        loading={activate.isPending}
        title={`Activate ${inactiveInView.length} template${inactiveInView.length === 1 ? '' : 's'}?`}
        confirmLabel="Activate"
        description={
          <div className="flex flex-col gap-2">
            <div>
              Every inactive template in the current view{applied.length ? ` (${applied.map((a) => (typeof a.label === 'string' ? a.label : '')).filter(Boolean).join(', ')})` : ''} becomes available on the new-change form and in the change catalog.
            </div>
            <div className="text-muted">A Low-risk candidate is pre-approved once active; a Medium-risk one keeps the approval workflow. The move is audited once with every key.</div>
          </div>
        }
      />
    </div>
  );
}
