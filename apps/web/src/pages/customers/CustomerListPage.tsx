import { useMemo, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Plus, Building2, Ticket, Timer, FileSignature, Rocket } from 'lucide-react';
import { PageHeader, Button, DataTable, Pagination, Badge, Card, EmptyState, ListShell, FilterGroup, FilterOptions, FilterSelect, type AppliedFilter, type Column } from '@/components/ui';
import { InsightBand } from '@/components/dashboards/InsightBand';
import { Panel, RowList, Segmented } from '@/components/dashboards/Panel';
import { BreakdownBar } from '@/components/dashboards/BreakdownBar';
import { get } from '@/api/client';
import { useListState } from '@/hooks/useListState';
import { useLookups, useEngineers } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { fmtNumber } from '@/lib/format';
import { cn, dotClass } from '@/lib/utils';
import { CUSTOMER_MODULES } from '@/layouts/modules';
import { setupCell } from '@/components/customers/onboarding';
import type { CustomerListItem } from '@/components/customers/types';
import type { Paginated } from '@/components/contracts/types';

interface CustomerSummary {
  total: number;
  active: number;
  inactive: number;
  byType: { key: string; label: string; count: number }[];
  byStatus: { key: string; label: string; count: number }[];
  openTickets: number;
  breachedTickets: number;
  contractsExpiring60: number;
  /** Customers still being set up (stamp null, not a prospect) and parked prospects, over the filters. */
  onboarding: number;
  prospect: number;
}

const DEFAULTS = { sort: 'name', order: 'asc', isActive: 'true' };
const FILTER_KEYS = ['q', 'statusId', 'typeId', 'industryId', 'accountManagerId', 'tag', 'cmdb', 'approver', 'onboarding', 'contract'];
const CMDB_VIEWS = [
  { value: 'none', label: 'No configuration items and no assets' },
  { value: 'any', label: 'With a register' },
];
const APPROVER_VIEWS = [
  { value: 'none', label: 'Nobody who may approve' },
  { value: 'any', label: 'With a customer approver' },
];
/** The setup quick views: the API's `onboarding` filter (`all` is the default and never written to the URL). */
const SETUP_VIEWS = [
  { value: 'all', label: 'Everyone' },
  { value: 'incomplete', label: 'Onboarding' },
  { value: 'prospect', label: 'Prospects' },
];
const CONTRACT_VIEWS = [
  { value: 'none', label: 'No live contract' },
  { value: 'any', label: 'With a live contract' },
];
const SETUP_TONE = { good: 'text-emerald-700', warn: 'text-amber-700', bad: 'text-red-700', muted: 'text-subtle' } as const;
const ACTIVE_VIEWS = [
  { value: 'true', label: 'Active' },
  { value: 'false', label: 'Inactive' },
  { value: 'all', label: 'All' },
];

export default function CustomerListPage() {
  const navigate = useNavigate();
  const can = useAuthStore((s) => s.can);
  const { state, set, page, pageSize, setPage } = useListState(DEFAULTS);
  const { options } = useLookups();
  const engineers = useEngineers();

  const filters = useMemo(() => ({ q: state.q, statusId: state.statusId, typeId: state.typeId, industryId: state.industryId, accountManagerId: state.accountManagerId, isActive: state.isActive, tag: state.tag, cmdb: state.cmdb, approver: state.approver, onboarding: state.onboarding, contract: state.contract }), [state]);
  const query = useQuery({
    queryKey: ['customers', 'list', state],
    queryFn: () => get<Paginated<CustomerListItem>>('/customers', { page, pageSize, sort: state.sort, order: state.order, ...filters }),
    placeholderData: (prev) => prev,
  });
  const summary = useQuery({ queryKey: ['customers', 'summary', filters], queryFn: () => get<CustomerSummary>('/customers/summary', filters), placeholderData: (prev) => prev, staleTime: 30_000 });
  const busiest = useQuery({ queryKey: ['customers', 'busiest', filters], queryFn: () => get<Paginated<CustomerListItem>>('/customers', { page: 1, pageSize: 6, sort: 'openTickets', order: 'desc', ...filters }), staleTime: 30_000 });

  const opt = (type: string) => options(type).map((o) => ({ value: o.id, label: o.label }));
  const columns: Column<CustomerListItem>[] = [
    { key: 'code', header: 'Code', sortable: true, width: '120px', render: (r) => <span className="font-mono text-[12.5px]">{r.code}</span> },
    {
      key: 'name',
      header: 'Customer',
      sortable: true,
      render: (r) => (
        <div className="min-w-0">
          <div className="font-medium flex items-center gap-2">
            {r.name}
            {!r.isActive && <Badge color="gray">Inactive</Badge>}
          </div>
          {r.tags.length > 0 && <div className="text-[11px] text-subtle truncate">{r.tags.join(' · ')}</div>}
        </div>
      ),
    },
    { key: 'industryLabel', header: 'Industry', render: (r) => <span className="text-muted">{r.industryLabel ?? '—'}</span> },
    { key: 'typeLabel', header: 'Type', render: (r) => <span className="text-muted">{r.typeLabel ?? '—'}</span> },
    { key: 'status', header: 'Status', render: (r) => (r.statusLabel ? <Badge color={r.statusColor ?? undefined} dot>{r.statusLabel}</Badge> : '—') },
    {
      key: 'setup',
      header: 'Setup',
      width: '90px',
      render: (r) => {
        const cell = setupCell(r);
        return <span className={cn('text-[12.5px] font-medium tabular-nums', SETUP_TONE[cell.tone])} title={r.live ? 'Set up and live' : r.statusKey === 'prospect' ? 'Parked as a prospect, not yet onboarding' : `${r.setupPct}% of the required setup items done`} data-testid="setup-cell">{cell.text}</span>;
      },
    },
    { key: 'accountManagerName', header: 'Account manager', render: (r) => r.accountManagerName ?? <span className="text-subtle">Unassigned</span> },
    { key: 'openTickets', header: 'Open tickets', sortable: true, className: 'text-right tabular-nums', render: (r) => (r.openTickets > 0 ? <span className="font-medium">{r.openTickets}</span> : <span className="text-subtle">0</span>) },
    { key: 'activeContracts', header: 'Active contracts', sortable: true, className: 'text-right tabular-nums', render: (r) => (r.activeContracts > 0 ? r.activeContracts : <span className="text-amber-600 font-medium" title="No active contract">0</span>) },
    { key: 'sites', header: 'Sites', className: 'text-right tabular-nums' },
  ];

  const onSort = (key: string) => set({ sort: key, order: state.sort === key && state.order === 'asc' ? 'desc' : 'asc' });
  const clear = () => set({ ...Object.fromEntries(FILTER_KEYS.map((k) => [k, undefined])), isActive: DEFAULTS.isActive });
  const sm = summary.data;
  const statuses = options('customer_status');
  const types = options('customer_type');
  const industries = options('customer_industry');
  const managers = engineers.data ?? [];
  const countByStatus = new Map((sm?.byStatus ?? []).map((b) => [b.key, b.count]));
  const countByType = new Map((sm?.byType ?? []).map((b) => [b.key, b.count]));

  const applied: AppliedFilter[] = [];
  const addApplied = (key: string, label: ReactNode, onRemove?: () => void) => applied.push({ key, label, onRemove: onRemove ?? (() => set({ [key]: undefined })) });
  if (state.q) addApplied('q', `Search: “${state.q}”`);
  if (state.isActive && state.isActive !== DEFAULTS.isActive) addApplied('isActive', `Showing: ${ACTIVE_VIEWS.find((v) => v.value === state.isActive)?.label ?? state.isActive}`, () => set({ isActive: DEFAULTS.isActive }));
  if (state.statusId) addApplied('statusId', `Status: ${statuses.find((o) => o.id === state.statusId)?.label ?? '…'}`);
  if (state.typeId) addApplied('typeId', `Type: ${types.find((o) => o.id === state.typeId)?.label ?? '…'}`);
  if (state.industryId) addApplied('industryId', `Industry: ${industries.find((o) => o.id === state.industryId)?.label ?? '…'}`);
  if (state.accountManagerId) addApplied('accountManagerId', `Account manager: ${managers.find((u) => u.id === state.accountManagerId)?.name ?? '…'}`);
  if (state.tag) addApplied('tag', `Tag: ${state.tag}`);
  if (state.cmdb) addApplied('cmdb', `Register: ${CMDB_VIEWS.find((v) => v.value === state.cmdb)?.label ?? state.cmdb}`);
  if (state.approver) addApplied('approver', `Approver: ${APPROVER_VIEWS.find((v) => v.value === state.approver)?.label ?? state.approver}`);
  if (state.onboarding && state.onboarding !== 'all') addApplied('onboarding', `Setup: ${SETUP_VIEWS.find((v) => v.value === state.onboarding)?.label ?? state.onboarding}`);
  if (state.contract) addApplied('contract', `Contract: ${CONTRACT_VIEWS.find((v) => v.value === state.contract)?.label ?? state.contract}`);
  const total = query.data?.total;

  const rail = (
    <>
      <FilterGroup label="Status">
        <FilterOptions options={statuses.map((o) => ({ value: o.id, label: o.label, dot: dotClass(o.color), count: sm ? countByStatus.get(o.key) ?? 0 : undefined }))} value={state.statusId} onChange={(v) => set({ statusId: v as string | undefined })} />
      </FilterGroup>
      <FilterGroup label="Type">
        <FilterOptions options={types.map((o) => ({ value: o.id, label: o.label, count: sm ? countByType.get(o.key) ?? 0 : undefined }))} value={state.typeId} onChange={(v) => set({ typeId: v as string | undefined })} />
      </FilterGroup>
      <FilterGroup label="Industry">
        <FilterSelect value={state.industryId ?? ''} onChange={(e) => set({ industryId: e.target.value })} placeholder="Any industry" options={opt('customer_industry')} />
      </FilterGroup>
      <FilterGroup label="Account manager">
        <FilterSelect value={state.accountManagerId ?? ''} onChange={(e) => set({ accountManagerId: e.target.value })} placeholder="Any account manager" options={managers.map((u) => ({ value: u.id, label: u.name }))} />
      </FilterGroup>
      <FilterGroup label="Setup" hint="Whether the customer has gone live: the guided setup's stamp, or a parked prospect" defaultOpen={!!state.onboarding}>
        <FilterOptions options={SETUP_VIEWS.filter((v) => v.value !== 'all')} value={state.onboarding} onChange={(v) => set({ onboarding: v as string | undefined })} />
      </FilterGroup>
      <FilterGroup label="Contract" hint="Whether a contract covers the customer today (active or expiring, in term)" defaultOpen={!!state.contract}>
        <FilterOptions options={CONTRACT_VIEWS} value={state.contract} onChange={(v) => set({ contract: v as string | undefined })} />
      </FilterGroup>
      <FilterGroup label="Register" hint="Whether the customer has configuration items or assets at all; the CI rule on high-priority incidents passes a customer with none" defaultOpen={!!state.cmdb}>
        <FilterOptions options={CMDB_VIEWS} value={state.cmdb} onChange={(v) => set({ cmdb: v as string | undefined })} />
      </FilterGroup>
      <FilterGroup label="Approver" hint="Whether anyone at the customer may approve on the portal; a staff request for a customer's approval needs one while the approver rule is on" defaultOpen={!!state.approver}>
        <FilterOptions options={APPROVER_VIEWS} value={state.approver} onChange={(v) => set({ approver: v as string | undefined })} />
      </FilterGroup>
    </>
  );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Customers"
        subtitle={sm ? `${fmtNumber(sm.total)} customers · ${fmtNumber(sm.openTickets)} open tickets · ${fmtNumber(sm.contractsExpiring60)} contracts expiring within 60 days` : 'Accounts, sites, contacts and contracts you deliver services to'}
        actions={
          can('customers:manage') && (
            <Button icon={<Plus className="h-4 w-4" />} onClick={() => navigate('/customers/new')} data-testid="new-customer">
              New customer
            </Button>
          )
        }
      />

      <ListShell
        id="customers"
        modules={CUSTOMER_MODULES}
        search={{ value: state.q ?? '', onChange: (v) => set({ q: v }), placeholder: 'Search name, code, email…' }}
        filters={rail}
        applied={applied}
        activeCount={applied.length}
        onClear={clear}
        count={total !== undefined ? `${fmtNumber(total)} ${total === 1 ? 'customer' : 'customers'}` : undefined}
        quick={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented size="sm" options={ACTIVE_VIEWS} value={state.isActive ?? 'true'} onChange={(v) => set({ isActive: v })} />
            <Segmented size="sm" options={SETUP_VIEWS} value={state.onboarding ?? 'all'} onChange={(v) => set({ onboarding: v === 'all' ? undefined : v })} />
          </div>
        }
        insights={
          <InsightBand
            id="customers"
            loading={summary.isLoading}
            summary={sm ? `${fmtNumber(sm.total)} customers match` : undefined}
            kpis={
              sm
                ? [
                    { label: 'Customers', value: fmtNumber(sm.total), icon: <Building2 className="h-4 w-4" />, hint: `${fmtNumber(sm.active)} active · ${fmtNumber(sm.inactive)} inactive` },
                    { label: 'Open tickets', value: fmtNumber(sm.openTickets), icon: <Ticket className="h-4 w-4" />, hint: 'across the customers shown', to: '/tickets' },
                    { label: 'SLA breached', value: fmtNumber(sm.breachedTickets), tone: sm.breachedTickets > 0 ? 'bad' : 'good', icon: <Timer className="h-4 w-4" />, hint: 'open tickets past an SLA target', to: '/tickets?slaState=breached' },
                    { label: 'Contracts expiring · 60d', value: fmtNumber(sm.contractsExpiring60), tone: sm.contractsExpiring60 > 0 ? 'warn' : 'good', icon: <FileSignature className="h-4 w-4" />, hint: 'renewals to start now', to: '/contracts?expiringWithinDays=60' },
                    { label: 'Being set up', value: fmtNumber(sm.onboarding ?? 0), tone: (sm.onboarding ?? 0) > 0 ? 'warn' : 'good', icon: <Rocket className="h-4 w-4" />, hint: `${fmtNumber(sm.prospect ?? 0)} ${sm.prospect === 1 ? 'prospect' : 'prospects'} parked`, onClick: () => set({ onboarding: state.onboarding === 'incomplete' ? undefined : 'incomplete' }), active: state.onboarding === 'incomplete' },
                  ]
                : []
            }
            panels={
              sm && (
                <>
                  <Panel title="Most open tickets" subtitle="Customers carrying the most open work" to="/tickets" toLabel="All tickets">
                    <RowList
                      dense
                      empty="No open tickets"
                      items={(busiest.data?.items ?? []).filter((c) => c.openTickets > 0).map((c) => ({ key: c.id, primary: c.name, secondary: `${c.code}${c.accountManagerName ? ` · ${c.accountManagerName}` : ''}`, right: `${fmtNumber(c.openTickets)} open`, href: `/customers/${c.id}` }))}
                    />
                  </Panel>
                  <Panel title="By type" subtitle="How the customer base is made up">
                    <BreakdownBar dense items={sm.byType.map((t) => ({ label: t.label, value: t.count }))} emptyText="No customers" />
                  </Panel>
                </>
              )
            }
          />
        }
      >
        <Card padded={false}>
          <DataTable
            columns={columns}
            rows={query.data?.items ?? []}
            loading={query.isLoading}
            onRowClick={(r) => navigate(`/customers/${r.id}`)}
            sort={{ key: state.sort, order: state.order as 'asc' | 'desc' }}
            onSort={onSort}
            rowClassName={(r) => (r.isActive && r.live && r.activeContracts === 0 ? 'row-rail-warn' : undefined)}
            empty={<EmptyState icon={<Building2 className="h-5 w-5" />} title="No customers" description={state.q ? 'No customers match your search.' : state.onboarding === 'incomplete' ? 'No customer is being set up right now.' : state.onboarding === 'prospect' ? 'No prospects parked.' : 'Create your first customer: the guided setup takes you through sites, contacts, portal users and the contract.'} action={can('customers:manage') && !state.q ? <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => navigate('/customers/new')}>New customer</Button> : undefined} />}
          />
          <Pagination page={page} pageSize={pageSize} total={query.data?.total ?? 0} onPage={setPage} />
        </Card>
      </ListShell>
    </div>
  );
}
