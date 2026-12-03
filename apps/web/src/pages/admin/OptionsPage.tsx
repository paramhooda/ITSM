import { useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Pencil, Trash2, ChevronUp, ChevronDown, Ban, Star } from 'lucide-react';
import { OPTION_TYPES, OPTION_PARENT_TYPES, OPTIONAL_PARENT_TYPES, TICKET_TYPES, DOMAINS, STATUS_CATEGORIES, fulfilmentWords } from '@itsm/shared';
import { get, post, patch, del } from '@/api/client';
import { Button, Select, Badge, type Column } from '@/components/ui';
import { useLookups, clearOptionCache, type ConfigOption } from '@/hooks/useLookups';
import { useConfigFilter } from '@/hooks/useConfigFilter';
import { useListState } from '@/hooks/useListState';
import { ClassificationPicker } from '@/components/tickets/ClassificationPicker';
import { pathLabel, pathLabelOf } from '@/lib/optionPath';
import { titleCase } from '@/lib/format';
import { SectionHeader } from '@/components/admin/AdminLayout';
import { ConfigTable, MonoCell, ActiveDot } from '@/components/admin/ConfigTable';
import { ConfigToolbar } from '@/components/admin/ConfigToolbar';
import { FormDialog, useEditor, type FieldSpec } from '@/components/admin/FormDialog';
import { ColorSwatch } from '@/components/admin/inputs';
import { useAdminMutation } from '@/components/admin/api';
import { moveBeside } from '@/lib/configFilter';

export const OPTION_GROUPS: { group: string; types: [string, string][] }[] = [
  // The classification trees: service areas (roots) › categories › subcategories (the leaves: incident types and change activities).
  { group: 'Tickets', types: [['ticket_service_area', 'Service areas'], ['ticket_category', 'Categories'], ['ticket_subcategory', 'Subcategories'], ['ticket_priority', 'Priorities'], ['ticket_impact', 'Impact'], ['ticket_urgency', 'Urgency'], ['ticket_status', 'Statuses'], ['ticket_source', 'Sources'], ['resolution_code', 'Resolution codes'], ['closure_code', 'Closure codes']] },
  { group: 'Customers', types: [['customer_type', 'Customer types'], ['customer_status', 'Customer statuses'], ['customer_industry', 'Industries'], ['site_type', 'Site types']] },
  { group: 'Contracts & scope', types: [['contract_type', 'Contract types'], ['contract_status', 'Contract statuses'], ['entitlement_type', 'Entitlement types'], ['scope_header', 'Scope headers'], ['scope_category', 'Scope categories'], ['scope_type', 'Scope types'], ['scope_status', 'Scope statuses']] },
  { group: 'Services', types: [['service_category', 'Service categories'], ['service_subcategory', 'Service subcategories'], ['service_status', 'Service statuses'], ['fulfilment_class', 'Fulfilment classes']] },
  { group: 'Assets', types: [['asset_category', 'Asset categories'], ['asset_status', 'Asset statuses'], ['software_category', 'Software categories']] },
  { group: 'Field & Maintenance', types: [['field_visit_type', 'Visit types'], ['field_visit_status', 'Visit statuses'], ['pm_frequency', 'PM frequencies']] },
  { group: 'Changes & Security', types: [['change_type', 'Change types'], ['change_risk', 'Change risk levels'], ['security_severity', 'Security severities']] },
  { group: 'Other', types: [['kb_type', 'Knowledge article types'], ['team_type', 'Team types']] },
];
// Any option type added to the shared constants but not grouped above still shows up.
const known = new Set(OPTION_GROUPS.flatMap((g) => g.types.map((t) => t[0])));
for (const t of OPTION_TYPES) if (!known.has(t)) OPTION_GROUPS[OPTION_GROUPS.length - 1].types.push([t, titleCase(t)]);

export const optionTypeLabel = (type: string) => OPTION_GROUPS.flatMap((g) => g.types).find((t) => t[0] === type)?.[1] ?? titleCase(type);
const singular = (label: string) => (label.endsWith('ies') ? label.slice(0, -3) + 'y' : label.endsWith('ses') ? label.slice(0, -2) : label.endsWith('s') ? label.slice(0, -1) : label).toLowerCase();

const LEVEL_TYPES = ['ticket_priority', 'ticket_impact', 'ticket_urgency', 'change_risk', 'security_severity'];
const APPLIES_TYPES = ['ticket_status', 'ticket_priority', 'ticket_service_area', 'ticket_category', 'ticket_subcategory', 'ticket_source', 'resolution_code', 'closure_code'];
const DOMAIN_TYPES = ['ticket_service_area', 'ticket_category', 'ticket_subcategory', 'service_category', 'service_subcategory', 'scope_header', 'scope_category'];
/** The leaf level of the classification tree: 1,467 rows, so the Parent pill goes root → category and the parent field is the tree picker. */
const LEAF_TYPE = 'ticket_subcategory';
/** The request fulfilment classes (F1 to F4): hours and days in `metadata`, read by the SLA engine as the request's resolution clock. */
const CLASS_TYPE = 'fulfilment_class';
const metaNumber = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
/** The class in words for the list ("2 business days", "4 business hours · or agreed date"). */
const classWords = (meta: Record<string, unknown> | undefined) => {
  const shape = { hours: metaNumber(meta?.hours), days: metaNumber(meta?.days) };
  return `${fulfilmentWords(shape, false)}${meta?.agreedDate === true ? ' · or agreed date' : ''}`;
};

type OptionValues = Record<string, unknown>;

export default function OptionsPage() {
  const { type: typeParam } = useParams();
  const navigate = useNavigate();
  const type = typeParam && (OPTION_TYPES as readonly string[]).includes(typeParam) ? typeParam : 'ticket_category';
  const lookups = useLookups();
  const q = useQuery({ queryKey: ['config', 'options', type], queryFn: () => get<ConfigOption[]>('/config/options', { type, includeInactive: true }), staleTime: 5 * 60_000 });
  const parentType = (OPTION_PARENT_TYPES as Record<string, string>)[type];
  const isLeaf = type === LEAF_TYPE;
  // A parented list reads parent by parent (the parent's path, then the row's own order), so siblings sit together and an arrow moves a row among them.
  const rows = useMemo(() => {
    const list = [...(q.data ?? [])];
    const parentKey = (r: ConfigOption) => (parentType ? pathLabelOf(r.parentId, lookups.byId, '') : '');
    return list.sort((a, b) => parentKey(a).localeCompare(parentKey(b)) || a.sortOrder - b.sortOrder || a.label.localeCompare(b.label));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data, parentType, lookups.data]);
  const editor = useEditor<ConfigOption>();
  // The two-step Parent pill on the leaves: the Root pill (service area) narrows the categories the Parent pill offers.
  const { state: urlState } = useListState();
  // The whole `['config', 'options']` prefix: this list, the picker's browse columns (`children`), its search hits and the
  // single-row reads (`one`) all cache under it, so an edit here is seen by every picker in the session; the lazily filled
  // `byId` cache behind leaf chips is dropped too (`clearOptionCache`).
  const invalidate = [['config', 'options']];

  const create = useAdminMutation((body: OptionValues) => post('/config/options', body), { invalidate, lookups: true, success: 'Option added', onSuccess: clearOptionCache });
  const update = useAdminMutation(({ id, ...body }: OptionValues & { id: string }) => patch(`/config/options/${id}`, body), { invalidate, lookups: true, success: 'Option updated', onSuccess: clearOptionCache });
  const remove = useAdminMutation((id: string) => del<{ deleted?: boolean; deactivated?: boolean }>(`/config/options/${id}`), {
    invalidate,
    lookups: true,
    onSuccess: (r) => {
      clearOptionCache();
      toast.success(r.deactivated ? 'Entry deactivated' : 'Entry deleted');
    },
  });
  const reorder = useAdminMutation((ids: string[]) => post('/config/options/reorder', { ids }), { invalidate, lookups: true, onSuccess: clearOptionCache });

  const parentRows = parentType ? lookups.options(parentType, { includeInactive: true }) : [];
  const rootRows = isLeaf ? lookups.options('ticket_service_area', { includeInactive: true }) : [];
  const parentOptions = (isLeaf && urlState.root ? parentRows.filter((o) => o.parentId === urlState.root) : parentRows).map((o) => ({ value: o.id, label: isLeaf ? pathLabel(o, lookups.byId) : o.label }));
  const parentOptional = (OPTIONAL_PARENT_TYPES as readonly string[]).includes(type);
  const hasSourceId = useMemo(() => (q.data ?? []).some((r) => r.metadata?.sourceId !== undefined && r.metadata?.sourceId !== null), [q.data]);
  const hasLevel = LEVEL_TYPES.includes(type);
  const hasApplies = APPLIES_TYPES.includes(type);
  const hasDomain = DOMAIN_TYPES.includes(type);
  const isStatus = type === 'ticket_status';
  const isClass = type === CLASS_TYPE;
  const isSub = !!parentType;

  const listLabel = optionTypeLabel(type);
  const f = useConfigFilter(rows, {
    search: [(r) => r.label, (r) => r.key, (r) => r.description, (r) => (isSub ? pathLabelOf(r.parentId, lookups.byId, '') : null), (r) => (hasSourceId ? String(r.metadata?.sourceId ?? '') : null)],
    selects: [
      ...(hasDomain ? [{ key: 'domain', label: 'Domain', options: DOMAINS.map((d) => ({ value: d, label: d === 'general' ? 'General (all)' : d.toUpperCase().replace('_', ' ') })), predicate: (r: ConfigOption, v: string) => r.domain === v }] : []),
      ...(isLeaf ? [{ key: 'root', label: 'Service area', options: rootRows.map((o) => ({ value: o.id, label: o.label })), predicate: (r: ConfigOption, v: string) => lookups.byId(r.parentId)?.parentId === v }] : []),
      ...(isSub ? [{ key: 'parent', label: isLeaf ? 'Category' : 'Parent', options: parentOptions, predicate: (r: ConfigOption, v: string) => r.parentId === v }] : []),
    ],
    active: (r) => r.isActive,
    noun: [singular(listLabel), listLabel.toLowerCase()],
    searchPlaceholder: `Search ${listLabel.toLowerCase()}`,
  });

  const fields: FieldSpec<OptionValues>[] = [
    { key: 'label', label: 'Label', type: 'text', required: true },
    { key: 'key', label: 'Key', type: 'key', required: true, hint: 'Stable identifier used by rules and integrations', disabled: (v) => !!v.id },
    { key: 'description', label: 'Description', type: 'textarea', rows: 2 },
    ...(isLeaf
      ? [{ key: 'parentId', label: 'Parent category', type: 'custom', required: true, span: 2, hint: 'Service area › category this entry sits under', render: ({ value, onChange, disabled }) => <ClassificationPicker value={{ categoryId: (value as string) || null, subcategoryId: null }} onChange={(v) => onChange(v.categoryId)} levels="category" includeInactive disabled={disabled} placeholder="Choose the category…" /> } as FieldSpec<OptionValues>]
      : isSub
        ? [{ key: 'parentId', label: type === 'ticket_category' ? 'Service area' : 'Parent category', type: 'select', options: parentRows.map((o) => ({ value: o.id, label: o.label })), required: !parentOptional, hint: parentOptional ? 'Leave empty for a flat category outside the service areas' : 'The main header this entry sits under' } as FieldSpec<OptionValues>]
        : []),
    ...(hasDomain ? [{ key: 'domain', label: 'Domain', type: 'select', options: DOMAINS.map((d) => ({ value: d, label: d === 'general' ? 'General (all)' : d.toUpperCase().replace('_', ' ') })) } as FieldSpec<OptionValues>] : []),
    ...(isStatus ? [{ key: 'statusCategory', label: 'Status category', type: 'select', required: true, options: STATUS_CATEGORIES.map((s) => ({ value: s, label: titleCase(s) })), hint: 'Drives SLA clocks and reports for any custom status' } as FieldSpec<OptionValues>, { key: 'pausesSla', label: 'Pauses SLA clocks', type: 'boolean', placeholder: 'Clock stops while tickets are in this status' } as FieldSpec<OptionValues>] : []),
    ...(hasLevel ? [{ key: 'level', label: 'Level', type: 'number', min: 1, hint: '1 = highest' } as FieldSpec<OptionValues>] : []),
    ...(isClass
      ? [
          { key: 'hours', label: 'Hours', type: 'number', min: 0, section: 'Resolution target', hint: 'Business hours (60 working minutes each)' } as FieldSpec<OptionValues>,
          { key: 'days', label: 'Days', type: 'number', min: 0, hint: 'Business days: a working day of the clock\'s calendar (9 hours on the seeded business calendar); a calendar day on a 24x7 policy' } as FieldSpec<OptionValues>,
          { key: 'agreedDate', label: 'Agreed date', type: 'boolean', span: 2, placeholder: 'Label the clock "or agreed date" on the ticket (the F4 class)' } as FieldSpec<OptionValues>,
        ]
      : []),
    { key: 'icon', label: 'Icon', type: 'text', placeholder: 'lucide icon name, e.g. server', mono: true },
    { key: 'color', label: 'Colour', type: 'color' },
    ...(hasApplies ? [{ key: 'appliesTo', label: 'Applies to ticket types', type: 'custom', hint: 'Leave all unticked to apply to every type', render: ({ value, onChange }) => <AppliesTo value={(value as string[]) ?? []} onChange={onChange} /> } as FieldSpec<OptionValues>] : []),
    { key: 'isDefault', label: 'Default', type: 'boolean', placeholder: 'Pre-selected in forms' },
    { key: 'isActive', label: 'Active', type: 'boolean', placeholder: 'Available for selection' },
  ];

  const columns: Column<ConfigOption>[] = [
    { key: 'label', header: 'Label', render: (r) => (
      <span className="inline-flex items-center gap-2">
        <span className={!r.isActive ? 'text-subtle line-through' : ''}>{r.label}</span>
        {r.isDefault && <Star className="h-3.5 w-3.5 text-amber-500" aria-label="Default" />}
        {r.isSystem && <Badge color="slate">system</Badge>}
      </span>
    ) },
    { key: 'key', header: 'Key', render: (r) => <MonoCell>{r.key}</MonoCell> },
    // A two-level parent prints as its path ("Network › Firewall Incident"); a flat category reads "—".
    ...(isSub ? [{ key: 'parentId', header: type === 'ticket_category' ? 'Service area' : 'Parent', render: (r: ConfigOption) => (r.parentId ? <span className="text-muted whitespace-nowrap">{pathLabelOf(r.parentId, lookups.byId)}</span> : <span className="text-subtle">—</span>) }] : []),
    ...(hasSourceId ? [{ key: 'sourceId', header: 'Source', render: (r: ConfigOption) => (r.metadata?.sourceId !== undefined && r.metadata?.sourceId !== null ? <MonoCell>{String(r.metadata.sourceId)}</MonoCell> : <span className="text-subtle">—</span>) }] : []),
    ...(hasDomain ? [{ key: 'domain', header: 'Domain', render: (r: ConfigOption) => <span className="text-muted">{r.domain === 'general' ? 'General' : r.domain.toUpperCase().replace('_', ' ')}</span> }] : []),
    ...(isStatus ? [{ key: 'statusCategory', header: 'Category', render: (r: ConfigOption) => <span className="inline-flex items-center gap-2"><Badge color={r.color ?? undefined}>{titleCase(r.statusCategory ?? '')}</Badge>{r.pausesSla && <span className="text-[11.5px] text-subtle">pauses SLA</span>}</span> }] : []),
    ...(hasLevel ? [{ key: 'level', header: 'Level', render: (r: ConfigOption) => r.level ?? '—' }] : []),
    ...(isClass ? [{ key: 'target', header: 'Resolution target', render: (r: ConfigOption) => <span className="text-muted whitespace-nowrap">{classWords(r.metadata)}</span> }] : []),
    ...(!isStatus ? [{ key: 'color', header: 'Colour', render: (r: ConfigOption) => <ColorSwatch color={r.color} /> }] : []),
    ...(hasApplies ? [{ key: 'appliesTo', header: 'Applies to', render: (r: ConfigOption) => <span className="text-muted text-[12.5px]">{r.appliesTo.length ? r.appliesTo.map(titleCase).join(', ') : 'All'}</span> }] : []),
    { key: 'isActive', header: 'Status', render: (r) => <ActiveDot active={r.isActive} /> },
  ];

  // One call with the order of the row's siblings only (the rows under the same parent): the row moves past the
  // sibling shown next to it, so an inactive entry hidden from the view keeps its place and never swallows a move,
  // and an arrow on a leaf is one statement over its category, not over 1,467 rows.
  const siblingNeighbour = (row: ConfigOption, dir: -1 | 1) => {
    const i = f.matching.findIndex((r) => r.id === row.id);
    for (let j = i + dir; j >= 0 && j < f.matching.length; j += dir) if ((f.matching[j]!.parentId ?? null) === (row.parentId ?? null)) return f.matching[j]!;
    return undefined;
  };
  const move = (row: ConfigOption, dir: -1 | 1) => {
    const neighbour = siblingNeighbour(row, dir);
    if (!neighbour) return;
    const siblings = rows.filter((r) => (r.parentId ?? null) === (row.parentId ?? null)).sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label)).map((r) => r.id);
    reorder.mutate(moveBeside(siblings, row.id, neighbour.id, dir));
  };
  // The arrows wait while a search or the Domain pill narrows the view; narrowing to a service area or a parent keeps them, since a move is among siblings anyway.
  const reorderBlocked = f.applied.some((a) => !['inactive', 'root', 'parent'].includes(a.key));

  const initial: OptionValues = editor.row
    ? { ...editor.row, ...(isClass ? { hours: metaNumber(editor.row.metadata?.hours) || '', days: metaNumber(editor.row.metadata?.days) || '', agreedDate: editor.row.metadata?.agreedDate === true } : {}) }
    : { type, key: '', label: '', description: '', domain: 'general', statusCategory: isStatus ? 'open' : null, pausesSla: false, level: null, color: null, icon: '', appliesTo: [], isDefault: false, isActive: true, parentId: null, hours: '', days: '', agreedDate: false };

  async function submit(values: OptionValues) {
    const body: OptionValues = {
      key: values.key, label: values.label, description: values.description || null, color: values.color ?? null, icon: values.icon || null, isDefault: !!values.isDefault, isActive: !!values.isActive,
      ...(hasDomain ? { domain: values.domain ?? 'general' } : {}),
      ...(isSub ? { parentId: values.parentId ?? null } : {}),
      ...(isStatus ? { statusCategory: values.statusCategory ?? null, pausesSla: !!values.pausesSla } : {}),
      ...(hasLevel ? { level: values.level === '' || values.level === undefined ? null : values.level } : {}),
      ...(hasApplies ? { appliesTo: values.appliesTo ?? [] } : {}),
      // The class keeps whatever else its metadata carries; hours, days and the agreed-date flag are what the engine reads.
      ...(isClass ? { metadata: { ...(editor.row?.metadata ?? {}), hours: metaNumber(values.hours), days: metaNumber(values.days), agreedDate: !!values.agreedDate } } : {}),
    };
    if (editor.row) {
      const { key: _k, ...rest } = body;
      await update.mutateAsync({ id: editor.row.id, ...rest });
    } else await create.mutateAsync({ type, ...body });
  }

  return (
    <div>
      <SectionHeader
        title="Option lists"
        description="Pick-lists used across tickets, customers, contracts, services, assets and more, including the classification trees (service area › category › subcategory). System entries can be renamed, re-parented or deactivated but not removed."
        actions={<Button icon={<Plus className="h-4 w-4" />} onClick={editor.create}>New entry</Button>}
      />
      <ConfigToolbar
        {...f.toolbar}
        lead={
          <Select value={type} onChange={(e) => navigate(`/admin/options/${e.target.value}`)} className="w-auto max-w-xs h-8 py-0 text-[12.5px] shrink-0" aria-label="Option list" data-testid="option-list">
            {OPTION_GROUPS.map((g) => (
              <optgroup key={g.group} label={g.group}>
                {g.types.map(([t, label]) => (
                  <option key={t} value={t}>
                    {label}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        }
      />
      <ConfigTable<ConfigOption>
        columns={columns}
        rows={f.rows}
        pager={f.pager}
        loading={q.isLoading}
        error={q.error}
        retry={() => q.refetch()}
        onRowClick={editor.edit}
        emptyTitle={f.filtered ? `No ${listLabel.toLowerCase()} match` : `No ${listLabel.toLowerCase()} yet`}
        emptyDescription={f.filtered ? 'Try another search, or clear the conditions in the breadcrumb above.' : undefined}
        actions={[
          // The arrows wait while a search or a pill narrows the view; the row moves past the row shown next to it.
          { label: 'Move up', icon: <ChevronUp className="h-4 w-4" />, inline: true, onClick: (r) => move(r, -1), disabled: (r) => reorderBlocked || !siblingNeighbour(r, -1) },
          { label: 'Move down', icon: <ChevronDown className="h-4 w-4" />, inline: true, onClick: (r) => move(r, 1), disabled: (r) => reorderBlocked || !siblingNeighbour(r, 1) },
          { label: 'Edit', icon: <Pencil className="h-4 w-4" />, inline: true, onClick: editor.edit },
          { label: 'Deactivate', icon: <Ban className="h-4 w-4" />, hidden: (r) => !r.isSystem || !r.isActive, onClick: (r) => update.mutate({ id: r.id, isActive: false }) },
          { label: 'Activate', icon: <Star className="h-4 w-4" />, hidden: (r) => r.isActive, onClick: (r) => update.mutate({ id: r.id, isActive: true }) },
          { label: 'Delete', icon: <Trash2 className="h-4 w-4" />, danger: true, hidden: (r) => r.isSystem, confirm: (r) => ({ title: `Delete "${r.label}"?`, description: 'Records referencing it keep working but lose the label.', confirmLabel: 'Delete entry' }), onClick: (r) => remove.mutate(r.id) },
        ]}
      />
      <FormDialog<OptionValues> open={editor.open} onClose={editor.close} title={editor.row ? `Edit ${singular(optionTypeLabel(type))}` : `New ${singular(optionTypeLabel(type))}`} fields={fields} initial={initial} onSubmit={submit} />
    </div>
  );
}

function AppliesTo({ value, onChange }: { value: string[]; onChange: (v: unknown) => void }) {
  return (
    <div className="flex flex-wrap gap-3">
      {TICKET_TYPES.map((t) => (
        <label key={t} className="inline-flex items-center gap-1.5 text-[13px] cursor-pointer">
          <input type="checkbox" className="h-4 w-4 rounded border-default accent-brand-600" checked={value.includes(t)} onChange={(e) => onChange(e.target.checked ? [...value, t] : value.filter((x) => x !== t))} />
          {titleCase(t)}
        </label>
      ))}
    </div>
  );
}
