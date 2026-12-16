import { useMemo } from 'react';
import { Plus, Pencil, Trash2, X, ChevronUp, ChevronDown } from 'lucide-react';
import { Button, Select, Input, Badge, Field, MissingLine, type Column } from '@/components/ui';
import { useLookups, useEngineers, useEnforcement } from '@/hooks/useLookups';
import { useConfigFilter } from '@/hooks/useConfigFilter';
import { SectionHeader } from '@/components/admin/AdminLayout';
import { ConfigTable, ActiveDot, MutedCell } from '@/components/admin/ConfigTable';
import { ConfigToolbar } from '@/components/admin/ConfigToolbar';
import { FormDialog, useEditor, type FieldSpec } from '@/components/admin/FormDialog';
import { useRoles } from '@/components/admin/RoleAssignmentsEditor';
import { useConfigKind, useConfigMutations } from '@/components/admin/api';

interface Step {
  name: string;
  /** `customer_admin` is the organisation step (the API also accepts `customer`): the holders of the approval right for the customer. */
  approverType: 'customer' | 'customer_admin' | 'role' | 'user' | 'team' | 'account_manager';
  approverRef?: string | null;
  required: 'all' | 'any';
}
interface Workflow {
  id: string;
  name: string;
  description: string | null;
  steps: Step[];
  isActive: boolean;
}

const APPROVER_TYPES = [
  { value: 'customer_admin', label: 'Customer approvers (the organisation)' },
  { value: 'account_manager', label: 'Account manager' },
  { value: 'role', label: 'Users with role' },
  { value: 'team', label: 'Team' },
  { value: 'user', label: 'Specific user' },
];

type Values = Record<string, unknown>;

/** The steps of a workflow that still lack their addressee (a role, a team or a user), by number, as the API refuses them. */
const incompleteSteps = (steps: Step[]) => steps.map((s, i) => (['role', 'team', 'user'].includes(s.approverType) && !s.approverRef ? i + 1 : 0)).filter(Boolean);

/**
 * Approval workflows: the list with the search and the include-inactive switch in the URL (`q`, `inactive`). An active
 * workflow needs every step addressed (`enforcement.workflow_steps_complete`: the editor marks the approver of each
 * role, team or user step and the save is held with the reason); an inactive one may be saved half-built.
 */
export default function ApprovalsPage() {
  const q = useConfigKind<Workflow>('approval-workflows');
  const { create, update, remove } = useConfigMutations('approval-workflows', { label: 'Approval workflow' });
  const editor = useEditor<Workflow>();
  const lookups = useLookups();
  const enf = useEnforcement();
  const stepsRule = enf['enforcement.workflow_steps_complete'];
  const roles = useRoles();
  const engineers = useEngineers();

  const refLabel = (s: Step) => {
    if (s.approverType === 'role') return roles.data?.find((r) => r.key === s.approverRef)?.name ?? s.approverRef;
    if (s.approverType === 'team') return lookups.team(s.approverRef)?.name ?? 'team';
    if (s.approverType === 'user') return engineers.data?.find((e) => e.id === s.approverRef)?.name ?? 'user';
    const type = s.approverType === 'customer' ? 'customer_admin' : s.approverType;
    return APPROVER_TYPES.find((t) => t.value === type)?.label ?? s.approverType;
  };
  const all = useMemo(() => q.data ?? [], [q.data]);
  const f = useConfigFilter(all, {
    search: [(w) => w.name, (w) => w.description, (w) => w.steps.map((s) => `${s.name} ${refLabel(s) ?? ''}`)],
    active: (w) => w.isActive,
    noun: ['workflow', 'workflows'],
    searchPlaceholder: 'Search workflows, approvers',
  });

  const fields: FieldSpec<Values>[] = [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'isActive', label: 'Active', type: 'boolean' },
    { key: 'description', label: 'Description', type: 'textarea', rows: 2 },
    { key: 'steps', label: 'Steps (in order)', type: 'custom', render: ({ value, onChange, values }) => <StepsEditor value={(value as Step[]) ?? []} onChange={onChange} isActive={!!values.isActive} rule={stepsRule} /> },
  ];

  async function submit(v: Values) {
    const steps = ((v.steps as Step[]) ?? []).map((s) => ({ name: s.name?.trim() || (['customer', 'customer_admin'].includes(s.approverType) ? 'Customer approval' : APPROVER_TYPES.find((t) => t.value === s.approverType)?.label) || 'Approval', approverType: s.approverType, approverRef: ['role', 'team', 'user'].includes(s.approverType) ? s.approverRef || null : null, required: s.required ?? 'any' }));
    // An active workflow is complete (the API refuses it otherwise); an inactive one may be saved half-built and finished later.
    if (v.isActive && stepsRule) {
      if (!steps.length) throw new Error('Step 1 of the workflow needs a name and an addressee: add a step, or save the workflow inactive');
      const open = incompleteSteps(steps);
      if (open.length) throw new Error(`Step ${open[0]} of the workflow needs an approver (a role, a team or a user), or save the workflow inactive`);
    }
    const body = { name: v.name, description: v.description || null, steps, isActive: !!v.isActive };
    if (editor.row) await update.mutateAsync({ id: editor.row.id, ...body });
    else await create.mutateAsync(body);
  }

  const columns: Column<Workflow>[] = [
    { key: 'name', header: 'Workflow', render: (r) => (
      <div>
        <div className="font-medium">{r.name}</div>
        {r.description && <div className="text-[12px] text-muted">{r.description}</div>}
      </div>
    ) },
    { key: 'steps', header: 'Steps', render: (r) => (
      <div className="flex flex-wrap items-center gap-1">
        {r.steps.map((s, i) => (
          <span key={i} className="inline-flex items-center gap-1">
            {i > 0 && <span className="text-subtle text-[11px]">→</span>}
            <Badge color="slate">{s.name}: {refLabel(s)}{s.required === 'all' ? ' (all)' : ''}</Badge>
          </span>
        ))}
        {!r.steps.length && <MutedCell>No steps</MutedCell>}
      </div>
    ) },
    { key: 'isActive', header: 'Status', render: (r) => <ActiveDot active={r.isActive} /> },
  ];

  return (
    <div>
      <SectionHeader title="Approval workflows" description="Sequential approval steps for service requests and changes. Each step names who approves and whether all or any approver must agree." actions={<Button icon={<Plus className="h-4 w-4" />} onClick={editor.create}>New workflow</Button>} />
      <ConfigToolbar {...f.toolbar} />
      <ConfigTable<Workflow>
        columns={columns}
        rows={f.rows}
        pager={f.pager}
        loading={q.isLoading}
        error={q.error}
        retry={() => q.refetch()}
        onRowClick={editor.edit}
        emptyTitle={f.filtered ? 'No workflows match' : 'No approval workflows yet'}
        emptyDescription={f.filtered ? 'Try another search, or clear the conditions in the breadcrumb above.' : 'Add the steps a service request or a change must pass before work starts.'}
        actions={[
          { label: 'Edit', icon: <Pencil className="h-4 w-4" />, inline: true, onClick: editor.edit },
          { label: 'Delete', icon: <Trash2 className="h-4 w-4" />, danger: true, confirm: (r) => ({ title: `Delete workflow "${r.name}"?`, description: 'Catalog items using it will no longer require approval.', confirmLabel: 'Delete workflow' }), onClick: (r) => remove.mutate(r.id) },
        ]}
      />
      <FormDialog<Values> open={editor.open} onClose={editor.close} title={editor.row ? 'Edit approval workflow' : 'New approval workflow'} fields={fields} initial={editor.row ? { ...editor.row } : { name: '', description: '', steps: [{ name: 'Customer approval', approverType: 'customer_admin', required: 'any' }], isActive: true }} onSubmit={submit} variant="drawer" width="max-w-2xl" />
    </div>
  );
}

function StepsEditor({ value, onChange, isActive, rule }: { value: Step[]; onChange: (v: unknown) => void; /** The workflow is active. */ isActive: boolean; /** `enforcement.workflow_steps_complete` is on. */ rule: boolean }) {
  // Active with the rule on: every role, team or user step marks its approver.
  const active = isActive && rule;
  const lookups = useLookups();
  const open = active ? incompleteSteps(value) : [];
  const roles = useRoles();
  const engineers = useEngineers();
  const update = (i: number, patch: Partial<Step>) => onChange(value.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const refOptions = (s: Step) => {
    if (s.approverType === 'role') return (roles.data ?? []).map((r) => ({ value: r.key, label: r.name }));
    if (s.approverType === 'team') return (lookups.lookups?.teams ?? []).map((t) => ({ value: t.id, label: t.name }));
    if (s.approverType === 'user') return (engineers.data ?? []).map((e) => ({ value: e.id, label: e.name }));
    return [];
  };
  return (
    <div className="flex flex-col gap-2">
      {value.map((s, i) => (
        <div key={i} className="rounded-lg border border-default p-2 flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="h-6 w-6 rounded-full bg-surface-2 text-[11px] font-semibold inline-flex items-center justify-center shrink-0">{i + 1}</span>
            <Input value={s.name} placeholder="Step name" onChange={(e) => update(i, { name: e.target.value })} className="flex-1" />
            <button type="button" className="h-7 w-7 inline-flex items-center justify-center rounded text-subtle hover:text-default disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)} title="Move up"><ChevronUp className="h-3.5 w-3.5" /></button>
            <button type="button" className="h-7 w-7 inline-flex items-center justify-center rounded text-subtle hover:text-default disabled:opacity-30" disabled={i === value.length - 1} onClick={() => move(i, 1)} title="Move down"><ChevronDown className="h-3.5 w-3.5" /></button>
            <button type="button" className="h-7 w-7 inline-flex items-center justify-center rounded text-subtle hover:text-red-600" onClick={() => onChange(value.filter((_, j) => j !== i))} title="Remove step"><X className="h-3.5 w-3.5" /></button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pl-8">
            <Field label="Approved by">
              <Select value={s.approverType} options={APPROVER_TYPES} onChange={(e) => update(i, { approverType: e.target.value as Step['approverType'], approverRef: null })} />
            </Field>
            <Field label="Who" rule="enforcement.workflow_steps_complete" required={active && ['role', 'team', 'user'].includes(s.approverType)}>
              {['role', 'team', 'user'].includes(s.approverType) ? <Select value={s.approverRef ?? ''} placeholder="Select…" options={refOptions(s)} onChange={(e) => update(i, { approverRef: e.target.value || null })} data-testid={`step-${i + 1}-approver`} /> : <div className="text-[12px] text-subtle h-9 flex items-center">Resolved from the ticket's customer</div>}
            </Field>
            <Field label="Agreement">
              <Select value={s.required ?? 'any'} options={[{ value: 'any', label: 'Any approver suffices' }, { value: 'all', label: 'All approvers required' }]} onChange={(e) => update(i, { required: e.target.value as Step['required'] })} />
            </Field>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onChange([...value, { name: '', approverType: 'role', approverRef: null, required: 'any' }])}>
          Add step
        </Button>
        {active && !value.length && <MissingLine items={['a step']} testId="workflow-steps-missing" />}
        {open.length > 0 && <MissingLine items={open.map((n) => `an approver on step ${n}`)} testId="workflow-steps-missing" />}
        {rule && !isActive && <span className="text-[12px] text-subtle">An inactive workflow may be saved half-built.</span>}
      </div>
    </div>
  );
}
