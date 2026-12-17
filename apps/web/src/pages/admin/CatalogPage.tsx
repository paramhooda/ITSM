import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Pencil, Copy, Trash2, Eye, EyeOff, Users } from 'lucide-react';
import { get, post, patch, del } from '@/api/client';
import { Button, Badge, Tabs, Dialog, Field, Select, type Column } from '@/components/ui';
import { useLookups, useCustomersLookup, useEnforcement } from '@/hooks/useLookups';
import { useConfigFilter } from '@/hooks/useConfigFilter';
import { SectionHeader } from '@/components/admin/AdminLayout';
import { ConfigTable, ActiveDot, MutedCell, MonoCell } from '@/components/admin/ConfigTable';
import { ConfigToolbar } from '@/components/admin/ConfigToolbar';
import { FormDialog, FormFields, useEditor, ruleMissing, type FieldSpec } from '@/components/admin/FormDialog';
import { FormSchemaBuilder, type FormFieldDef } from '@/components/admin/FormSchemaBuilder';
import { useAdminMutation, slugify } from '@/components/admin/api';
import { useSlaPolicies } from '@/components/sla/api';
import { useConfigKind } from '@/components/admin/api';
import { ClassificationPicker } from '@/components/tickets/ClassificationPicker';
import { pathLabelOf, joinPath } from '@/lib/optionPath';
import { AttentionChip } from '@/components/record/RecordAttention';
import { catalogItemAttention } from '@/components/record/attention';

interface CatalogItem {
  id: string;
  key: string;
  name: string;
  description: string | null;
  categoryId: string | null;
  categoryLabel: string | null;
  icon: string | null;
  formSchema: FormFieldDef[];
  slaPolicyId: string | null;
  slaPolicyName: string | null;
  teamId: string | null;
  teamName: string | null;
  approvalWorkflowId: string | null;
  approvalWorkflowName: string | null;
  ticketCategoryId: string | null;
  ticketCategoryLabel: string | null;
  /** `[rootLabel, subLabel]` of the activity sub the item is classified under; the Main pill filters on `rootId`. */
  ticketCategoryPath: string[] | null;
  rootId: string | null;
  rootLabel: string | null;
  defaultPriorityId: string | null;
  serviceId: string | null;
  fulfilmentInstructions: string | null;
  /** The `fulfilment_class` option (F1 to F4) that sets the request's resolution clock inside the customer's policy. */
  fulfilmentClassId: string | null;
  fulfilmentClassLabel: string | null;
  /** Provenance of a loaded default (`system`, `sourceId`, `assignmentGroup`, …); an administrator's own item carries none. */
  metadata: Record<string, unknown> | null;
  /** The master's assignment group a loaded default came from (`metadata.assignmentGroup`), the Source group column and pill. */
  sourceGroup: string | null;
  customerIds: string[];
  portalVisible: boolean;
  isActive: boolean;
  sortOrder: number;
  ticketCount: number;
}

type Values = Record<string, unknown>;

/** A row loaded from the catalog masters: its key is stable (the seed finds it by key) and deleting it writes a tombstone. */
const isLoadedDefault = (i: Pick<CatalogItem, 'metadata'> | null | undefined) => i?.metadata?.system === true;
/** The Category column: the classification path from the row, or walked through the lookups while the row has none. */
const categoryPath = (i: CatalogItem, byId: Parameters<typeof pathLabelOf>[1]) => (i.ticketCategoryPath?.length ? joinPath(i.ticketCategoryPath) : i.ticketCategoryId ? pathLabelOf(i.ticketCategoryId, byId, i.ticketCategoryLabel ?? '…') : '');

export default function CatalogPage() {
  const q = useQuery({ queryKey: ['catalog', 'items'], queryFn: () => get<{ items: CatalogItem[] }>('/catalog/items') });
  const editor = useEditor<CatalogItem>();
  const lookups = useLookups();
  const enf = useEnforcement();
  const customers = useCustomersLookup();
  const policies = useSlaPolicies();
  const workflows = useConfigKind<{ id: string; name: string; isActive: boolean }>('approval-workflows');
  const invalidate = [['catalog']];
  const create = useAdminMutation((body: Values) => post<CatalogItem>('/catalog/items', body), { invalidate, success: 'Catalog item created' });
  const update = useAdminMutation(({ id, ...body }: Values & { id: string }) => patch<CatalogItem>(`/catalog/items/${id}`, body), { invalidate, success: 'Catalog item updated' });
  const remove = useAdminMutation((id: string) => del(`/catalog/items/${id}`), { invalidate, success: 'Catalog item deleted' });
  const clone = useAdminMutation((id: string) => post<CatalogItem>(`/catalog/items/${id}/clone`, {}), { invalidate, success: 'Catalog item cloned (inactive until published)', onSuccess: (item) => editor.edit(item) });
  // The toolbar's bulk action: one team (or none) for every row of the current view, sent as ids so the server moves exactly what the page shows.
  const bulkTeam = useAdminMutation((body: { ids: string[]; teamId: string | null }) => post<{ updated: number; teamName: string | null }>('/catalog/items/bulk-team', body), { invalidate, onSuccess: (r) => { toast.success(`${r.updated} item${r.updated === 1 ? '' : 's'} now ${r.teamName ? `fulfilled by ${r.teamName}` : 'without a team (assignment rules decide)'}`); setTeamDialog(false); } });
  const [tab, setTab] = useState<'details' | 'form'>('details');
  const [teamDialog, setTeamDialog] = useState(false);
  const [bulkTeamId, setBulkTeamId] = useState('');

  const all = useMemo(() => q.data?.items ?? [], [q.data]);
  const distinct = (pick: (i: CatalogItem) => [string | null, string | null]) => {
    const seen = new Map<string, string>();
    for (const i of all) {
      const [value, label] = pick(i);
      if (value && label && !seen.has(value)) seen.set(value, label);
    }
    return [...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  };
  const f = useConfigFilter(all, {
    search: [(i) => i.name, (i) => i.key, (i) => i.description, (i) => i.categoryLabel, (i) => categoryPath(i, lookups.byId), (i) => i.sourceGroup, (i) => i.teamName, (i) => i.slaPolicyName, (i) => i.fulfilmentClassLabel, (i) => i.approvalWorkflowName],
    selects: [
      { key: 'root', label: 'Main', options: distinct((i) => [i.rootId, i.rootLabel]), predicate: (i, v) => i.rootId === v },
      { key: 'category', label: 'Category', options: distinct((i) => [i.categoryId, i.categoryLabel]), predicate: (i, v) => i.categoryId === v },
      { key: 'source', label: 'Source group', options: distinct((i) => [i.sourceGroup, i.sourceGroup]), predicate: (i, v) => i.sourceGroup === v },
      { key: 'team', label: 'Team', options: distinct((i) => [i.teamId, i.teamName]), predicate: (i, v) => i.teamId === v },
      { key: 'portal', label: 'Portal', options: [{ value: 'visible', label: 'Visible in the portal' }, { value: 'hidden', label: 'Hidden from the portal' }], predicate: (i, v) => i.portalVisible === (v === 'visible') },
    ],
    // The doors on Administration → Overview ("Catalog items without a team", "… without a category") land here with these on.
    flags: [
      { key: 'withoutTeam', label: 'Without a fulfilment team', predicate: (i) => !i.teamId },
      { key: 'withoutCategory', label: 'Without a ticket category', predicate: (i) => !i.ticketCategoryId },
    ],
    active: (i) => i.isActive,
    noun: ['item', 'items'],
    searchPlaceholder: 'Search catalog items',
  });
  // An active item is what the rules read: an inactive one may stay incomplete (it is counted on the Overview instead).
  const whenActive = (v: Values) => !!v.isActive;

  const detailFields: FieldSpec<Values>[] = [
    { key: 'name', label: 'Name', type: 'text', required: true },
    // A loaded default keeps its key (the seed and the tombstones find the row by it); everything else on it is the administrator's to change.
    { key: 'key', label: 'Key', type: 'key', required: true, disabled: () => isLoadedDefault(editor.row), hint: isLoadedDefault(editor.row) ? 'Loaded default; the key is stable, everything else is yours to change' : 'Used by the API and integrations' },
    { key: 'description', label: 'Description', type: 'textarea', rows: 2, hint: 'Shown to requesters in the portal' },
    { key: 'categoryId', label: 'Catalog category', type: 'select', options: lookups.options('service_category').map((o) => ({ value: o.id, label: o.label })) },
    { key: 'icon', label: 'Icon', type: 'text', placeholder: 'lucide icon name', mono: true },
    { key: 'ticketCategoryId', label: 'Ticket category', type: 'custom', span: 2, section: 'Resulting ticket', rule: 'enforcement.catalog_item_category_required', ruleApplies: whenActive, hint: 'Service area › category the request is classified under', render: ({ value, onChange, disabled }) => <ClassificationPicker value={{ categoryId: (value as string) || null, subcategoryId: null }} onChange={(v) => onChange(v.categoryId)} ticketType="request" levels="category" disabled={disabled} placeholder="Not classified" /> },
    { key: 'defaultPriorityId', label: 'Default priority', type: 'select', options: lookups.options('ticket_priority').map((o) => ({ value: o.id, label: o.label })) },
    { key: 'fulfilmentClassId', label: 'Fulfilment class', type: 'select', options: lookups.options('fulfilment_class').map((o) => ({ value: o.id, label: o.label })), hint: 'Sets the resolution clock inside the customer\'s SLA policy (business days follow that policy\'s calendar: a calendar day on a 24x7 policy). Empty keeps the policy\'s request target.' },
    { key: 'serviceId', label: 'Service', type: 'select', options: (lookups.lookups?.services ?? []).map((s) => ({ value: s.id, label: s.name })) },
    { key: 'teamId', label: 'Fulfilment team', type: 'select', rule: 'enforcement.catalog_item_team_required', ruleApplies: whenActive, options: (lookups.lookups?.teams ?? []).map((t) => ({ value: t.id, label: t.name })), hint: 'The team a request of this item is routed to; an active item without one is counted on the Overview' },
    { key: 'slaPolicyId', label: 'SLA policy', type: 'select', options: (policies.data?.items ?? []).map((p) => ({ value: p.id, label: p.name })), hint: 'Overrides contract and service policies' },
    { key: 'approvalWorkflowId', label: 'Approval workflow', type: 'select', options: (workflows.data ?? []).filter((w) => w.isActive).map((w) => ({ value: w.id, label: w.name })) },
    { key: 'fulfilmentInstructions', label: 'Fulfilment instructions', type: 'textarea', rows: 4, hint: 'Internal guidance for the engineer; never shown to customers' },
    { key: 'customerIds', label: 'Restrict to customers', type: 'multiselect', section: 'Availability', options: (customers.data?.items ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.code })), hint: customers.isError ? 'Customer list unavailable' : 'Empty = offered to every customer' },
    { key: 'portalVisible', label: 'Portal', type: 'boolean', placeholder: 'Visible in the customer portal' },
    { key: 'isActive', label: 'Active', type: 'boolean', placeholder: 'Can be requested' },
    { key: 'sortOrder', label: 'Order', type: 'number', min: 0 },
  ];

  const initial: Values = editor.row
    ? { ...editor.row, formSchema: editor.row.formSchema ?? [] }
    : { key: '', name: '', description: '', categoryId: null, icon: '', ticketCategoryId: null, defaultPriorityId: null, fulfilmentClassId: null, serviceId: null, teamId: null, slaPolicyId: null, approvalWorkflowId: null, fulfilmentInstructions: '', customerIds: [], portalVisible: true, isActive: true, sortOrder: ((q.data?.items.length ?? 0) + 1) * 10, formSchema: [] };

  async function submit(v: Values) {
    const body = {
      key: v.key, name: v.name, description: v.description || null, categoryId: v.categoryId || null, icon: v.icon || null, ticketCategoryId: v.ticketCategoryId || null, defaultPriorityId: v.defaultPriorityId || null, fulfilmentClassId: v.fulfilmentClassId || null, serviceId: v.serviceId || null, teamId: v.teamId || null, slaPolicyId: v.slaPolicyId || null, approvalWorkflowId: v.approvalWorkflowId || null, fulfilmentInstructions: v.fulfilmentInstructions || null, customerIds: (v.customerIds as string[]) ?? [], portalVisible: !!v.portalVisible, isActive: !!v.isActive, sortOrder: Number(v.sortOrder ?? 0),
      formSchema: ((v.formSchema as FormFieldDef[]) ?? []).map((f) => ({ key: f.key, label: f.label, type: f.type, required: !!f.required, ...(f.type === 'select' ? { options: (f.options ?? []).map((o) => o.trim()).filter(Boolean) } : {}), ...(f.helpText ? { helpText: f.helpText } : {}) })),
    };
    if (editor.row) await update.mutateAsync({ id: editor.row.id, ...body });
    else await create.mutateAsync(body);
  }

  const columns: Column<CatalogItem>[] = [
    { key: 'name', header: 'Item', render: (r) => (
      <div className="min-w-[13rem]">
        <div className="font-medium">{r.name}</div>
        <MonoCell>{r.key}</MonoCell>
      </div>
    ) },
    // The classification the request is raised under, as two steady lines (the sub, then its Main in small type) so a long path never
    // stretches the row; the service-catalog category, when one is set, reads under them.
    { key: 'category', header: 'Category', render: (r) => {
      const path = r.ticketCategoryPath?.length ? r.ticketCategoryPath : categoryPath(r, lookups.byId).split(' › ').filter(Boolean);
      if (!path.length) return <MutedCell>{r.categoryLabel ?? '—'}</MutedCell>;
      return (
        <div className="text-[12.5px] leading-[18px]" title={joinPath(path)}>
          <div className="whitespace-nowrap">{path[path.length - 1]}</div>
          {path.length > 1 && <div className="text-[11px] text-subtle whitespace-nowrap">{joinPath(path.slice(0, -1))}</div>}
          {r.categoryLabel && <div className="text-[11px] text-subtle whitespace-nowrap">Catalog: {r.categoryLabel}</div>}
        </div>
      );
    } },
    // The master's group names run long ("Network Security / Firewall Team"): one line, the full name in the title and in the pill.
    { key: 'source', header: 'Source group', render: (r) => <MutedCell><span className="block max-w-[11rem] truncate" title={r.sourceGroup ?? undefined}>{r.sourceGroup ?? '—'}</span></MutedCell> },
    { key: 'sla', header: 'SLA', render: (r) => <MutedCell>{r.slaPolicyName ?? 'Inherited'}</MutedCell> },
    // The class that sets the request's resolution clock; "Policy default" reads the policy's own request row.
    { key: 'fulfilment', header: 'Fulfilment', render: (r) => (r.fulfilmentClassLabel ? <span className="text-[12.5px] whitespace-nowrap">{r.fulfilmentClassLabel}</span> : <MutedCell>Policy default</MutedCell>) },
    { key: 'team', header: 'Team', render: (r) => <MutedCell><span className="block max-w-[11rem] truncate" title={r.teamName ?? undefined}>{r.teamName ?? '—'}</span></MutedCell> },
    { key: 'approval', header: 'Approval', render: (r) => (r.approvalWorkflowName ? <Badge color="purple">{r.approvalWorkflowName}</Badge> : <MutedCell>None</MutedCell>) },
    // A form-less item asks the one required Details field (the API refuses a request without it), so the cell never reads "0 fields".
    { key: 'form', header: 'Form', render: (r) => <MutedCell>{r.formSchema.length ? `${r.formSchema.length} field${r.formSchema.length === 1 ? '' : 's'}` : 'Details only'}</MutedCell> },
    { key: 'portal', header: 'Portal', render: (r) => (r.portalVisible ? <span className="inline-flex items-center gap-1 text-[12.5px]"><Eye className="h-3.5 w-3.5 text-muted" /> {r.customerIds.length ? `${r.customerIds.length} customer(s)` : 'All'}</span> : <span className="inline-flex items-center gap-1 text-[12.5px] text-subtle"><EyeOff className="h-3.5 w-3.5" /> Hidden</span>) },
    { key: 'isActive', header: 'Status', render: (r) => <ActiveDot active={r.isActive} /> },
  ];

  return (
    <div>
      <SectionHeader title="Service request catalog" description="Request types customers and engineers can raise, each with its own form, approval, team and SLA." actions={<Button icon={<Plus className="h-4 w-4" />} onClick={() => { setTab('details'); editor.create(); }}>New item</Button>} />
      <ConfigToolbar {...f.toolbar}>
        <Button variant="outline" size="sm" icon={<Users className="h-3.5 w-3.5" />} disabled={f.counts.matching === 0} onClick={() => { setBulkTeamId(''); setTeamDialog(true); }} title="Give every item in the current view one fulfilment team" data-testid="catalog-set-team">
          Set team for the filtered items
        </Button>
      </ConfigToolbar>
      <ConfigTable<CatalogItem>
        columns={columns}
        rows={f.rows}
        pager={f.pager}
        loading={q.isLoading}
        error={q.error}
        retry={() => q.refetch()}
        onRowClick={(r) => { setTab('details'); editor.edit(r); }}
        emptyTitle={f.filtered ? 'No items match' : 'No catalog items'}
        emptyDescription={f.filtered ? 'Try another search, or clear the conditions in the breadcrumb above.' : 'Add the request types customers and engineers can raise. Deleted defaults do not return on the next seed; deactivate an item to keep the row.'}
        actions={[
          { label: 'Edit', icon: <Pencil className="h-4 w-4" />, inline: true, onClick: (r) => { setTab('details'); editor.edit(r); } },
          { label: 'Clone', icon: <Copy className="h-4 w-4" />, inline: true, onClick: (r) => clone.mutate(r.id) },
          { label: 'Deactivate', icon: <EyeOff className="h-4 w-4" />, hidden: (r) => !r.isActive, onClick: (r) => update.mutate({ id: r.id, isActive: false }) },
          { label: 'Activate', icon: <Eye className="h-4 w-4" />, hidden: (r) => r.isActive, onClick: (r) => update.mutate({ id: r.id, isActive: true }) },
          { label: 'Delete', icon: <Trash2 className="h-4 w-4" />, danger: true, disabled: (r) => r.ticketCount > 0, confirm: (r) => ({ title: `Delete "${r.name}"?`, description: isLoadedDefault(r) ? 'This is a loaded default: deleting it writes a tombstone, so it does not return on the next seed or upgrade. Deactivate it instead to keep the row. Items that tickets were raised from cannot be deleted.' : 'Items that tickets were raised from cannot be deleted; deactivate those instead.', confirmLabel: 'Delete item' }), onClick: (r) => remove.mutate(r.id) },
        ]}
      />
      <FormDialog<Values>
        open={editor.open}
        onClose={editor.close}
        title={editor.row ? `Edit ${editor.row.name}` : 'New catalog item'}
        fields={[]}
        missing={(v) => ruleMissing(detailFields, v, enf)}
        initial={initial}
        onSubmit={submit}
        variant="drawer"
        width="max-w-4xl"
        submitLabel={editor.row ? 'Save' : 'Create'}
      >
        {(values, setValues) => (
          <div>
            <Tabs tabs={[{ key: 'details', label: 'Details' }, { key: 'form', label: 'Request form', count: ((values.formSchema as FormFieldDef[]) ?? []).length }]} value={tab} onChange={setTab} className="mb-4 -mt-2" />
            {/* The record-side twins of the catalog rules on a saved item: what the Overview counts, with Edit opening the Details tab that holds the field. */}
            {editor.row && (
              <div className="flex flex-wrap items-center gap-1.5 mb-3" data-testid="record-attention">
                {catalogItemAttention(editor.row, { onEdit: () => setTab('details') }).map((item) => <AttentionChip key={item.key} item={item} />)}
              </div>
            )}
            <div className={tab === 'details' ? '' : 'hidden'}>
              <FormFields
                fields={detailFields}
                values={values}
                setValues={(p) => {
                  // auto-derive the key from the name while creating
                  if (!editor.row && 'name' in p && (!values.key || values.key === slugify(String(values.name ?? '')))) p = { ...p, key: slugify(String(p.name ?? '')) };
                  setValues(p);
                }}
              />
            </div>
            <div className={tab === 'form' ? '' : 'hidden'}>
              <div className="text-[12.5px] text-muted mb-3">Questions the requester answers. Answers are stored on the ticket and shown to the fulfilment team.</div>
              <FormSchemaBuilder value={(values.formSchema as FormFieldDef[]) ?? []} onChange={(formSchema) => setValues({ formSchema })} />
            </div>
          </div>
        )}
      </FormDialog>
      <Dialog
        open={teamDialog}
        onClose={() => setTeamDialog(false)}
        title="Set team for the filtered items"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTeamDialog(false)}>Cancel</Button>
            <Button onClick={() => bulkTeam.mutate({ ids: f.matching.map((r) => r.id), teamId: bulkTeamId || null })} loading={bulkTeam.isPending} data-testid="catalog-set-team-confirm">
              {bulkTeamId ? `Move ${f.counts.matching} item${f.counts.matching === 1 ? '' : 's'}` : `Clear the team on ${f.counts.matching} item${f.counts.matching === 1 ? '' : 's'}`}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-[13px]">
          <p>
            The <span className="font-medium">{f.counts.matching} item{f.counts.matching === 1 ? '' : 's'}</span> in the current view ({f.applied.length ? f.applied.map((a) => a.label).join(' › ') : 'no conditions applied: the whole catalog'}) get one fulfilment team. Narrow the view first with a Source group or Main pill to split a folded group onto a team of its own.
          </p>
          <Field label="Fulfilment team" hint="Empty clears the team, so the assignment rules decide at creation.">
            <Select value={bulkTeamId} onChange={(e) => setBulkTeamId(e.target.value)} placeholder="No team (assignment rules decide)" options={(lookups.lookups?.teams ?? []).map((t) => ({ value: t.id, label: t.name }))} />
          </Field>
        </div>
      </Dialog>
    </div>
  );
}
