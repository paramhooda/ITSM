import { Link, useSearchParams } from 'react-router-dom';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Save, RotateCcw, ChevronDown, ChevronRight, ShieldCheck, Undo2 } from 'lucide-react';
import { get, put } from '@/api/client';
import {
  ENFORCEMENT_FLIPPED_DEFAULTS,
  ENFORCEMENT_GROUPS,
  ENFORCEMENT_PORTAL_KEYS,
  ENFORCEMENT_RULES,
  ENFORCEMENT_SHIPPED_THROUGH,
  PENDING_REASON_MODES,
  PORTAL_SITE_REQUIRED_MODES,
  REJECTED_CHANGE_MODES,
  REJECTION_NOTE_MODES,
  REQUEST_ROUTING_MODES,
  TICKET_TYPES,
  TRANSITION_PROFILE_KEYS,
  enforcementExample,
  enforcementFieldLabel,
  enforcementInvalid,
  enforcementIsDefault,
  enforcementIsRelaxed,
  enforcementValueOf,
  isEnforcementKey,
  shippedEnforcementRules,
  type EnforcementGroup,
  type EnforcementKey,
  type EnforcementRule,
} from '@itsm/shared';
import { Button, Card, Input, Select, Toggle, LoadingBlock, ErrorBlock, ConfirmDialog, SearchInput, FilterChip } from '@/components/ui';
import { MultiSelect } from '@/components/admin/inputs';
import { useLookups } from '@/hooks/useLookups';
import { useRoles } from '@/components/admin/RoleAssignmentsEditor';
import { useAuthStore } from '@/stores/auth';
import { titleCase, fmtDateTime } from '@/lib/format';
import { SectionHeader } from '@/components/admin/AdminLayout';
import { useAdminMutation, resetSettings, type SystemSetting as Setting } from '@/components/admin/api';
import { cn } from '@/lib/utils';

const GROUP_LABELS: Record<string, string> = { platform: 'Platform', tickets: 'Tickets', approvals: 'Approvals', enforcement: 'Enforcement', changes: 'Change management', pm: 'Preventive maintenance', known_errors: 'Known errors', boards: 'Task boards', dashboards: 'Dashboards', surveys: 'Customer satisfaction', reports: 'Reports', contracts: 'Contracts', entitlements: 'Entitlements', software: 'Software assets', portal: 'Customer portal', security: 'Security', audit: 'Audit retention', events: 'Integration events retention', ai: 'AI', smtp: 'Email delivery', notifications: 'Notifications', whatsapp: 'WhatsApp' };
const GROUP_ORDER = ['platform', 'tickets', 'approvals', 'enforcement', 'changes', 'pm', 'known_errors', 'boards', 'dashboards', 'surveys', 'reports', 'contracts', 'entitlements', 'software', 'portal', 'security', 'audit', 'events', 'ai', 'smtp', 'notifications', 'whatsapp'];

/** The settings whose value is one of a fixed list: rendered as a select so a typo cannot silently fall back to the default. */
const ENUM_SETTINGS: Record<string, readonly string[]> = {
  'tickets.transition_rules': TRANSITION_PROFILE_KEYS,
  'tickets.pending_reason_required': PENDING_REASON_MODES,
  'approvals.rejected_change': REJECTED_CHANGE_MODES,
  'approvals.rejection_note_required': REJECTION_NOTE_MODES,
  'approvals.expiry_policy': ['return', 'reject', 'none'],
  'tickets.request_routing': REQUEST_ROUTING_MODES,
  'portal.issue_form.site_required': PORTAL_SITE_REQUIRED_MODES,
};
const ENUM_LABELS: Record<string, string> = { strict: 'Strict', standard: 'Standard', loose: 'Loose', customer: 'Customer waits only', always: 'Always', never: 'Never', return: 'Return', rejected: 'Rejected', none: 'None', portal: 'Portal', all: 'All', reject: 'Reject', item_team_first: "Catalog item's team first, then the rules", rules_first: "Assignment rules first, the item's team when none matches", multi: 'Only when the organisation has more than one site' };

/**
 * The words of an enforcement enum's members, per key where the generic word would mislead (`all` is "every ticket type"
 * on the impact rule and "every change" on the review rule); the generic list covers the rest, title case the remainder.
 */
const ENFORCEMENT_VALUE_LABELS: Record<string, Record<string, string>> = {
  'enforcement.ticket_classification_required': { none: 'Not required', category: 'A category below the service area', leaf: 'The type or activity too' },
  'enforcement.ticket_impact_urgency_required': { none: 'Not required', incidents: 'Incidents', incidents_requests: 'Incidents and requests', all: 'Every ticket type' },
};
const ENFORCEMENT_GENERIC_LABELS: Record<string, string> = { none: 'Not required', category: 'A category below the service area', leaf: 'The type or activity too', p1: 'P1 only', p1_p2: 'P1 and P2', all: 'All', normal: 'Normal changes (emergency passes)', high_risk: 'High-risk changes', warn: 'Create and flag', refuse: 'Refuse', portal: 'The portal only' };
const enforcementValueLabel = (key: string, value: string) => ENFORCEMENT_VALUE_LABELS[key]?.[value] ?? ENFORCEMENT_GENERIC_LABELS[value] ?? titleCase(value.replace(/_/g, ' '));

/**
 * The settings whose value is a list drawn from a vocabulary the platform holds (ticket types, team types): rendered as a
 * multiselect so a typo cannot silently drop a team type from a dashboard; a stored value outside the list stays as a chip.
 */
const LIST_VOCABULARIES: Record<string, 'ticket_types' | 'team_types'> = {
  'tickets.fallback_ticket_types': 'ticket_types',
  'dashboards.noc_team_types': 'team_types',
  'dashboards.soc_team_types': 'team_types',
};
/** The settings whose value is one key of a configuration table (a team): rendered as a select over the rows, with the empty choice spelled out. */
const KEY_SETTINGS: Record<string, { table: 'teams'; empty: string }> = {
  'tickets.fallback_team_key': { table: 'teams', empty: 'None: leave such tickets unassigned' },
};

interface Choice {
  value: string;
  label: string;
}

type Kind = 'boolean' | 'number' | 'number[]' | 'string[]' | 'string' | 'secret' | 'json' | 'enum' | 'choices[]';
const ENFORCEMENT_KINDS: Record<EnforcementRule['kind'], Kind> = { boolean: 'boolean', enum: 'enum', list: 'choices[]', number: 'number' };
/** The control a setting is edited with: the enforcement registry says it for its own keys; the fixed lists and the value's shape decide the rest. */
export function kindOf(key: string, value: unknown): Kind {
  if (isEnforcementKey(key)) return ENFORCEMENT_KINDS[ENFORCEMENT_RULES[key].kind];
  if (value === '********' || key.endsWith('.password') || key.endsWith('.secret') || key.endsWith('.api_key')) return 'secret';
  if (key in ENUM_SETTINGS || key in KEY_SETTINGS) return 'enum';
  if (key in LIST_VOCABULARIES && Array.isArray(value)) return 'choices[]';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (Array.isArray(value)) return value.every((v) => typeof v === 'number') ? 'number[]' : 'string[]';
  if (typeof value === 'string') return 'string';
  return 'json';
}

/** The lifecycle keys this batch flipped and ships with the Enforcement group (the Tickets and Approvals rows link there). */
const FLIPPED_SHIPPED = ENFORCEMENT_FLIPPED_DEFAULTS.filter((f) => f.enforcedIn <= ENFORCEMENT_SHIPPED_THROUGH);
const flippedOf = (key: string) => FLIPPED_SHIPPED.find((f) => f.key === key);
const rowId = (key: string) => `setting-row-${key.replace(/\./g, '-')}`;
const scrollToRow = (key: string) => document.getElementById(rowId(key))?.scrollIntoView({ behavior: 'smooth', block: 'center' });

export default function SettingsPage() {
  const can = useAuthStore((s) => s.can);
  const canWrite = can('admin:system');
  const q = useQuery({ queryKey: ['config', 'settings'], queryFn: () => get<Setting[]>('/config/settings') });
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  useEffect(() => setDraft({}), [q.data]);
  const save = useAdminMutation((body: Record<string, unknown>) => put('/config/settings', body), { invalidate: [['config', 'settings']], lookups: true, success: 'Settings saved' });
  const lookups = useLookups();
  const [params] = useSearchParams();
  // The choices a keyed or vocabulary setting offers come from the configuration tables, never from a list in the page.
  const choicesFor = (key: string): Choice[] | undefined => {
    const keyed = KEY_SETTINGS[key];
    if (keyed) return [{ value: '', label: keyed.empty }, ...(lookups.lookups?.teams ?? []).map((t) => ({ value: t.key, label: `${t.name} (${t.key})` }))];
    const vocabulary = LIST_VOCABULARIES[key];
    if (vocabulary === 'ticket_types') return TICKET_TYPES.map((t) => ({ value: t, label: titleCase(t) }));
    if (vocabulary === 'team_types') return lookups.options('team_type', { includeInactive: true }).map((o) => ({ value: o.key, label: `${o.label} (${o.key})` }));
    const fixed = ENUM_SETTINGS[key];
    return fixed ? fixed.map((o) => ({ value: o, label: ENUM_LABELS[o] ?? titleCase(o) })) : undefined;
  };

  const groups = useMemo(() => {
    const map = new Map<string, Setting[]>();
    for (const s of q.data ?? []) {
      const g = s.key.split('.')[0];
      map.set(g, [...(map.get(g) ?? []), s]);
    }
    return [...map.entries()].sort((a, b) => (GROUP_ORDER.indexOf(a[0]) + 100) % 100 - ((GROUP_ORDER.indexOf(b[0]) + 100) % 100) || a[0].localeCompare(b[0]));
  }, [q.data]);
  // A deep link (`?group=enforcement`, from Administration → Overview) scrolls its card into view once the rows are there.
  const scrolled = useRef(false);
  useEffect(() => {
    const g = params.get('group');
    if (!g || !q.data || scrolled.current) return;
    scrolled.current = true;
    window.setTimeout(() => document.getElementById(`settings-group-${g}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  }, [params, q.data]);

  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} retry={() => q.refetch()} />;
  const dirtyKeys = Object.keys(draft);
  const all = q.data ?? [];

  return (
    <div>
      <SectionHeader
        title="Settings"
        description="Platform-wide behaviour. Changes apply immediately to new operations."
        actions={
          <>
            <Button variant="ghost" icon={<RotateCcw className="h-4 w-4" />} disabled={!dirtyKeys.length} onClick={() => setDraft({})}>
              Reset
            </Button>
            <Button icon={<Save className="h-4 w-4" />} disabled={!dirtyKeys.length || !canWrite} loading={save.isPending} onClick={() => save.mutate(draft)} title={canWrite ? undefined : 'Requires the admin:system permission'} data-testid="settings-save">
              Save {dirtyKeys.length ? `(${dirtyKeys.length})` : ''}
            </Button>
          </>
        }
      />
      {!canWrite && <div className="mb-3 text-[12.5px] text-amber-700">Read-only: saving settings requires the admin:system permission.</div>}
      <div className="flex flex-col gap-4">
        {!groups.some(([g]) => g === 'ai') && (
          <Card title="AI assistant">
            <div className="text-[13px] text-muted">The assistant's connection, switches, limits and usage are managed on their own page. <Link to="/admin/ai" className="text-brand-700 hover:underline">Open AI assistant</Link></div>
          </Card>
        )}
        {groups.map(([group, items]) => group === 'whatsapp' ? (
          <Card key={group} title="WhatsApp">
            <div className="text-[13px] text-muted">The WhatsApp Business connection, templates and test messages are managed on their own page. <Link to="/admin/whatsapp" className="text-brand-700 hover:underline">Open WhatsApp settings</Link></div>
          </Card>
        ) : group === 'ai' ? (
          <Card key={group} title="AI assistant">
            <div className="text-[13px] text-muted">The assistant's connection, switches, limits and usage are managed on their own page. <Link to="/admin/ai" className="text-brand-700 hover:underline">Open AI assistant</Link></div>
          </Card>
        ) : group === 'enforcement' ? (
          <EnforcementGroup key={group} items={items} all={all} draft={draft} setDraft={setDraft} canWrite={canWrite} />
        ) : (
          <Card key={group} id={`settings-group-${group}`} title={GROUP_LABELS[group] ?? titleCase(group)} padded={false} className="relative">
            <div className="divide-y divide-[var(--border)]">
              {items.map((s) => {
                const kind = kindOf(s.key, s.value);
                const value = s.key in draft ? draft[s.key] : s.value;
                const dirty = s.key in draft;
                const setValue = (v: unknown) => setDraft((d) => ({ ...d, [s.key]: v }));
                const flipped = flippedOf(s.key);
                const portalRule = ENFORCEMENT_PORTAL_KEYS.includes(s.key);
                return (
                  <div key={s.key} id={rowId(s.key)} className={cn('grid grid-cols-1 md:grid-cols-5 gap-2 px-4 py-2.5 scroll-mt-20', dirty && 'bg-brand-600/5')} data-testid={`setting-row-${s.key}`}>
                    <div className="md:col-span-3 min-w-0">
                      <div className="text-[13px] font-medium">{titleCase(s.key.split('.').slice(1).join(' '))}</div>
                      <div className="text-[12px] text-muted">{s.description ?? <span className="font-mono">{s.key}</span>}</div>
                      {flipped && (
                        <div className="text-[11.5px] text-subtle mt-0.5" data-testid={`flipped-note-${s.key}`}>
                          Shipped as <span className="font-mono">{String(flipped.to)}</span> with the <button type="button" className="text-brand-700 hover:underline" onClick={() => document.getElementById('settings-group-enforcement')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>Enforcement</button> group, which restores it.
                        </div>
                      )}
                      {portalRule && (
                        <div className="text-[11.5px] text-subtle mt-0.5" data-testid={`portal-rule-note-${s.key}`}>
                          The portal form's own rule: customer users are exempt from the <button type="button" className="text-brand-700 hover:underline" onClick={() => document.getElementById('settings-group-enforcement')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>Enforcement</button> group's creation rules.
                        </div>
                      )}
                    </div>
                    <div className="md:col-span-2 flex items-center">
                      <SettingInput kind={kind} value={value} onChange={setValue} disabled={!canWrite} options={choicesFor(s.key)} settingKey={s.key} />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="px-4 py-1.5 text-[11px] text-subtle border-t border-default">Last updated {fmtDateTime(items.reduce((m, s) => (s.updatedAt > m ? s.updatedAt : m), items[0].updatedAt))}</div>
          </Card>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the Enforcement group

type RowsView = 'all' | 'relaxed' | 'changed';

/**
 * Administration → Settings → Enforcement (plan §3.1): drawn from the registry at render time, not from the rows. One
 * collapsible sub-heading per registry group (Tickets, Changes, …; the one with changed rows opens first) whose counts
 * are doors into its relaxed or changed rows; a *Changed only* view and a search over labels, descriptions and the
 * refusal words; rows in registry order with the label, the description, "Refuses with …" in example words, the
 * exemptions, a Required/Relaxed toggle, a select with words, a multiselect or a number with its range; a *Shipped
 * default* link on a row whose stored value differs; "Invalid value" where the parser rejects what is stored; a footer
 * naming the lifecycle keys the batch flipped; *Use the shipped defaults* with a confirm that lists what changes. Rows of
 * commits not yet shipped are not seeded and not drawn.
 */
function EnforcementGroup({ items, all, draft, setDraft, canWrite }: { items: Setting[]; all: Setting[]; draft: Record<string, unknown>; setDraft: (f: (d: Record<string, unknown>) => Record<string, unknown>) => void; canWrite: boolean }) {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [confirm, setConfirm] = useState(false);
  const view = params.get('view') === 'changed' ? 'changed' : 'all';
  const focusSub = params.get('sub');
  const rowsView: RowsView = params.get('rows') === 'relaxed' ? 'relaxed' : params.get('rows') === 'changed' ? 'changed' : 'all';
  const stored = useMemo(() => Object.fromEntries(items.map((s) => [s.key, s.value])) as Record<string, unknown>, [items]);
  const storedAll = useMemo(() => Object.fromEntries(all.map((s) => [s.key, s.value])) as Record<string, unknown>, [all]);
  const invalid = useMemo(() => new Set(enforcementInvalid(stored)), [stored]);
  // The rows this build enforces and seeded (a rule of a later commit has no row and is not drawn).
  const rules = useMemo(() => shippedEnforcementRules().filter((r) => r.key in stored), [stored]);
  const valueOf = (key: EnforcementKey) => (key in draft ? draft[key] : stored[key]);
  const isDefault = (key: EnforcementKey) => enforcementIsDefault(key, valueOf(key)) && !invalid.has(key);
  const isRelaxed = (key: EnforcementKey) => enforcementIsRelaxed(key, valueOf(key));
  const storedIsDefault = (key: EnforcementKey) => enforcementIsDefault(key, stored[key]) && !invalid.has(key);

  // A companion (a threshold or a vocabulary for another rule) is drawn under its rule but counted with it, never as a rule of its own.
  const counted = (list: EnforcementRule[]) => list.filter((r) => !r.companionOf);
  const bySub = ENFORCEMENT_GROUPS.map((g) => {
    const list = rules.filter((r) => r.group === g.key);
    const own = counted(list);
    return { ...g, rules: list, own, on: own.filter((r) => !isRelaxed(r.key)).length, relaxed: own.filter((r) => isRelaxed(r.key)).length, changed: list.filter((r) => !isDefault(r.key)).length };
  }).filter((g) => g.rules.length > 0);
  const totals = { rules: counted(rules).length, relaxed: counted(rules).filter((r) => isRelaxed(r.key)).length, changed: rules.filter((r) => !isDefault(r.key)).length };
  // Open: the sub-heading the URL names, else the first with changed rows, else the first; the rest closed until clicked.
  const [open, setOpen] = useState<Set<EnforcementGroup> | null>(null);
  const opened = open ?? new Set<EnforcementGroup>([(focusSub && bySub.some((g) => g.key === focusSub) ? (focusSub as EnforcementGroup) : null) ?? bySub.find((g) => g.changed > 0)?.key ?? bySub[0]?.key].filter((k): k is EnforcementGroup => !!k));
  const toggle = (key: EnforcementGroup) => setOpen((o) => {
    const next = new Set(o ?? opened);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const setUrl = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    next.set('group', 'enforcement');
    setParams(next, { replace: true });
  };
  const openSub = (key: EnforcementGroup, rows: RowsView) => {
    setOpen((o) => new Set([...(o ?? opened), key]));
    setUrl({ sub: key, rows: rows === 'all' ? null : rows });
    window.setTimeout(() => document.getElementById(`enf-sub-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 30);
  };

  const term = search.trim().toLowerCase();
  const visible = (r: EnforcementRule) => {
    if (view === 'changed' && isDefault(r.key)) return false;
    if (focusSub === r.group && rowsView === 'relaxed' && !isRelaxed(r.key)) return false;
    if (focusSub === r.group && rowsView === 'changed' && isDefault(r.key)) return false;
    if (term && !`${r.label} ${r.description} ${enforcementExample(r.key)} ${r.key}`.toLowerCase().includes(term)) return false;
    return true;
  };

  // What *Use the shipped defaults* would change: the shipped rules whose stored value differs, and the flipped lifecycle keys at another value.
  const changes = [
    ...rules.filter((r) => !storedIsDefault(r.key)).map((r) => ({ key: r.key, label: r.label, from: wordsOf(r.key, stored[r.key]), to: wordsOf(r.key, r.default) })),
    ...FLIPPED_SHIPPED.filter((f) => f.key in storedAll && storedAll[f.key] !== f.to).map((f) => ({ key: f.key, label: f.label, from: String(storedAll[f.key]), to: String(f.to) })),
  ];
  const reset = useAdminMutation((keys?: string[]) => resetSettings('enforcement', keys), {
    invalidate: [['config', 'settings'], ['admin', 'attention']],
    lookups: true,
    onSuccess: (_r, keys) => {
      setConfirm(false);
      setDraft(() => ({}));
      void qc.invalidateQueries({ queryKey: ['lookups'] });
      toast.success(keys?.length === 1 ? `${ENFORCEMENT_RULES[keys[0] as EnforcementKey]?.label ?? keys[0]} back at its shipped default` : `${changes.length} setting${changes.length === 1 ? '' : 's'} restored to the shipped defaults`);
    },
  });

  return (
    <Card
      id="settings-group-enforcement"
      padded={false}
      className="relative scroll-mt-4"
      title={
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
          <span className="inline-flex items-center gap-2 whitespace-nowrap"><ShieldCheck className="h-4 w-4 text-subtle" /> Enforcement</span>
          <span className="text-[12px] font-normal text-muted tnum whitespace-nowrap" data-testid="enf-totals">{totals.relaxed === 0 && totals.changed === 0 ? `${totals.rules} rules on` : `${totals.relaxed} of ${totals.rules} relaxed · ${totals.changed} changed`}</span>
        </span>
      }
      actions={
        canWrite && (
          <Button variant="outline" size="sm" icon={<Undo2 className="h-3.5 w-3.5" />} disabled={changes.length === 0} title={changes.length === 0 ? 'Everything is at the shipped defaults' : undefined} onClick={() => setConfirm(true)} data-testid="enf-reset-all">
            Use the shipped defaults
          </Button>
        )
      }
      data-testid="enforcement-group"
    >
      <div className="px-4 py-3 border-b border-default flex flex-col gap-2">
        <div className="text-[12.5px] text-muted">
          Every rule the platform holds people to, required by default and relaxable here for the whole installation (never per customer). The forms mark the fields, the Create and Save buttons stay disabled with the missing fields named, and the API refuses the same things with the same words, so a script or the assistant meets the refusal the form shows. Customer users keep the portal's own rules (<button type="button" className="text-brand-700 hover:underline" onClick={() => scrollToRow(ENFORCEMENT_PORTAL_KEYS[0]!)} data-testid="enf-portal-link">portal.issue_form.*</button>).
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search rules…" className="w-full sm:w-72" testId="enf-search" />
          <FilterChip active={view === 'changed'} onClick={() => setUrl({ view: view === 'changed' ? null : 'changed', sub: null, rows: null })} count={totals.changed} testId="enf-changed-only">
            Changed only
          </FilterChip>
          {(focusSub || rowsView !== 'all') && (
            <button type="button" className="text-[12px] text-brand-700 hover:underline" onClick={() => setUrl({ sub: null, rows: null })} data-testid="enf-clear-focus">
              Show every row
            </button>
          )}
        </div>
      </div>
      {bySub.map((g) => {
        const isOpen = opened.has(g.key);
        const rows = g.rules.filter(visible);
        return (
          <section key={g.key} id={`enf-sub-${g.key}`} className="border-b border-default last:border-b-0 scroll-mt-20" data-testid={`enf-sub-${g.key}`} data-open={isOpen || undefined}>
            <div className="flex items-center gap-2 px-4 py-2.5">
              <button type="button" onClick={() => toggle(g.key)} className="inline-flex items-center gap-1.5 text-[13px] font-semibold min-w-0" aria-expanded={isOpen} data-testid={`enf-sub-toggle-${g.key}`}>
                {isOpen ? <ChevronDown className="h-4 w-4 text-subtle" /> : <ChevronRight className="h-4 w-4 text-subtle" />}
                {g.label}
              </button>
              <span className="text-[12px] text-muted tnum inline-flex items-center gap-1" data-testid={`enf-count-${g.key}`}>
                {g.relaxed === 0 && g.changed === 0 ? (
                  <span>{g.on} on</span>
                ) : (
                  <>
                    <button type="button" className="hover:underline" onClick={() => openSub(g.key, 'relaxed')} data-testid={`enf-count-relaxed-${g.key}`}>{g.relaxed} of {g.own.length} relaxed</button>
                    <span aria-hidden>·</span>
                    <button type="button" className="hover:underline" onClick={() => openSub(g.key, 'changed')} data-testid={`enf-count-changed-${g.key}`}>{g.changed} changed</button>
                  </>
                )}
              </span>
              {focusSub === g.key && rowsView !== 'all' && <span className="text-[11.5px] text-subtle">· showing the {rowsView} rows</span>}
            </div>
            {isOpen && (
              <div className="divide-y divide-[var(--border)] border-t border-default">
                {rows.length === 0 && <div className="px-4 py-3 text-[12.5px] text-muted">{term ? 'No rule matches the search.' : view === 'changed' ? 'Nothing changed from the shipped defaults here.' : 'No rows to show.'}</div>}
                {rows.map((r) => (
                  <EnforcementRow key={r.key} rule={r} value={valueOf(r.key)} dirty={r.key in draft} invalid={invalid.has(r.key)} isDefault={isDefault(r.key)} storedIsDefault={storedIsDefault(r.key)} disabled={!canWrite} onChange={(v) => setDraft((d) => ({ ...d, [r.key]: v }))} onReset={() => reset.mutate([r.key])} resetting={reset.isPending && reset.variables?.[0] === r.key} />
                ))}
              </div>
            )}
          </section>
        );
      })}
      <div className="px-4 py-3 border-t border-default text-[12px] text-muted flex flex-col gap-1" data-testid="enf-footer">
        <div>
          Shipped with this group: the lifecycle and change defaults this release flipped to the strict value. Each stays its own setting in the Tickets, Approvals and Change management groups and comes back with <em>Use the shipped defaults</em>.
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-0.5">
          {FLIPPED_SHIPPED.map((f) => (
            <li key={f.key}>
              <button type="button" className="text-brand-700 hover:underline" onClick={() => scrollToRow(f.key)} data-testid={`enf-flipped-${f.key}`}>{f.label}</button> <span className="font-mono text-subtle">{f.key} = {String(f.to)}</span>
              {f.key in storedAll && storedAll[f.key] !== f.to && <span className="ml-1 text-amber-700">(now {String(storedAll[f.key])})</span>}
            </li>
          ))}
        </ul>
        <div className="text-[11px] text-subtle">Last updated {fmtDateTime(items.reduce((m, s) => (s.updatedAt > m ? s.updatedAt : m), items[0]?.updatedAt ?? ''))}</div>
      </div>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => reset.mutate(undefined)}
        loading={reset.isPending}
        title="Use the shipped defaults"
        confirmLabel={`Restore ${changes.length} setting${changes.length === 1 ? '' : 's'}`}
        description={
          <div className="flex flex-col gap-2" data-testid="enf-reset-confirm">
            <div>{changes.length} setting{changes.length === 1 ? '' : 's'} will change; everything else already is at its shipped value. The change is audited.</div>
            <ul className="list-disc pl-4 space-y-0.5 max-h-60 overflow-y-auto">
              {changes.map((c) => (
                <li key={c.key}>
                  <span className="text-default">{c.label}</span>: {c.from} → <span className="text-default">{c.to}</span>
                </li>
              ))}
            </ul>
          </div>
        }
      />
    </Card>
  );
}

/** A value in words: the enum's label, Required/Relaxed, a list's members, a number. */
function wordsOf(key: EnforcementKey, value: unknown): string {
  const rule = ENFORCEMENT_RULES[key];
  const v = enforcementValueOf(key, value) as unknown;
  switch (rule.kind) {
    case 'boolean':
      return v ? 'Required' : 'Relaxed';
    case 'enum':
      return enforcementValueLabel(key, String(v));
    case 'list':
      return (v as string[]).length ? (v as string[]).map(enforcementFieldLabel).join(', ') : 'none';
    case 'number':
      return String(v);
  }
}

function EnforcementRow({ rule, value, dirty, invalid, isDefault, storedIsDefault, disabled, onChange, onReset, resetting }: { rule: EnforcementRule; value: unknown; dirty: boolean; invalid: boolean; isDefault: boolean; storedIsDefault: boolean; disabled: boolean; onChange: (v: unknown) => void; onReset: () => void; resetting: boolean }) {
  const key = rule.key;
  const example = enforcementExample(key);
  const companion = rule.companionOf && isEnforcementKey(rule.companionOf) ? ENFORCEMENT_RULES[rule.companionOf] : null;
  const rolesQ = useRoles();
  const roleName = (k: string) => (key === 'enforcement.msp_user_team_roles' ? rolesQ.data?.find((r) => r.key === k)?.name : undefined);
  // An open list (`msp_user_team_roles`) offers every staff role of /iam/roles, those an administrator added included, plus any
  // member already stored; until the roles load, the registry's built-in keys stand in.
  const openKeys = rule.openList && rolesQ.data ? [...new Set([...rolesQ.data.filter((r) => r.userType === 'msp').map((r) => r.key), ...(Array.isArray(value) ? (value as string[]) : [])])] : null;
  const listOptions = rule.kind === 'list' ? (openKeys ?? rule.values!).map((v) => ({ value: v, label: roleName(v) ?? enforcementFieldLabel(v) })) : [];
  let control: ReactNode;
  switch (rule.kind) {
    case 'boolean': {
      const on = enforcementValueOf(key, value) as boolean;
      control = <Toggle checked={on} onChange={(v) => !disabled && onChange(v)} disabled={disabled} label={<span data-testid={`setting-${key}-label`}>{on ? 'Required' : 'Relaxed'}</span>} />;
      break;
    }
    case 'enum': {
      const stored = String(value ?? '');
      const known = rule.values!.includes(stored);
      control = <Select value={known ? stored : String(rule.default)} disabled={disabled} options={rule.values!.map((v) => ({ value: v, label: enforcementValueLabel(key, v) }))} onChange={(e) => onChange(e.target.value)} aria-label={key} data-testid={`setting-${key}`} />;
      break;
    }
    case 'list':
      // A list over role keys (`msp_user_team_roles`) offers the staff roles as the Users page names them; any other list keeps the registry's labels.
      control = <MultiSelect value={enforcementValueOf(key, value) as string[]} onChange={(v) => !disabled && onChange(v)} options={listOptions} disabled={disabled} className="w-full" maxHeight="max-h-40" />;
      break;
    case 'number':
      control = (
        <div className="flex items-center gap-2 w-full">
          <Input type="number" min={rule.min} max={rule.max} value={value === null || value === undefined ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? rule.min ?? 0 : Number(e.target.value))} aria-label={key} data-testid={`setting-${key}`} className="w-28" />
          <span className="text-[11.5px] text-subtle whitespace-nowrap">{rule.min ?? 0} to {rule.max ?? '∞'}</span>
        </div>
      );
      break;
  }
  return (
    <div id={rowId(key)} className={cn('grid grid-cols-1 md:grid-cols-5 gap-2 px-4 py-2.5 scroll-mt-20', dirty && 'bg-brand-600/5')} data-testid={`enf-row-${key}`} data-default={isDefault || undefined} data-kind={rule.kind}>
      <div className="md:col-span-3 min-w-0">
        <div className="text-[13px] font-medium inline-flex items-center gap-2 flex-wrap">
          {rule.label}
          {!isDefault && !invalid && <span className="text-[11px] font-normal rounded-md border border-default bg-surface-2 px-1.5 py-px text-muted" data-testid={`enf-changed-${key}`}>changed</span>}
          {companion && <span className="text-[11px] font-normal text-subtle">companion of {companion.label}</span>}
        </div>
        <div className="text-[12px] text-muted">{rule.description}</div>
        {example && (
          <div className="text-[12px] text-subtle mt-0.5" data-testid={`enf-example-${key}`}>
            Refuses with: <span className="italic">“{example}”</span>
          </div>
        )}
        {rule.exemptions?.length ? <div className="text-[11.5px] text-subtle mt-0.5">Not applied to {rule.exemptions.join('; ')}.</div> : null}
        {invalid && <div className="text-[12px] text-amber-700 mt-0.5" data-testid={`enf-invalid-${key}`}>Invalid value: the default applies. Allowed: {rule.kind === 'boolean' ? 'true or false' : rule.kind === 'number' ? `a whole number between ${rule.min ?? 0} and ${rule.max ?? 'any'}` : rule.values!.join(', ')}.</div>}
      </div>
      <div className="md:col-span-2 flex flex-col gap-1 md:items-start justify-center">
        {control}
        {!storedIsDefault && !disabled && (
          <button type="button" className="text-[11.5px] text-brand-700 hover:underline disabled:opacity-50" onClick={onReset} disabled={resetting} data-testid={`enf-shipped-default-${key}`}>
            Shipped default: {wordsOf(key, rule.default)}
          </button>
        )}
      </div>
    </div>
  );
}

function SettingInput({ kind, value, onChange, disabled, options, settingKey }: { kind: Kind; value: unknown; onChange: (v: unknown) => void; disabled: boolean; options?: Choice[]; settingKey?: string }) {
  switch (kind) {
    case 'enum': {
      // A stored value outside the list (written before the API validated these keys, or a team key that no longer exists) is shown as the first choice, and said so.
      const list = options ?? [];
      const stored = String(value ?? '');
      const known = list.some((o) => o.value === stored);
      return (
        <div className="space-y-1 w-full">
          <Select value={known ? stored : (list[0]?.value ?? '')} disabled={disabled} options={list} onChange={(e) => onChange(e.target.value)} aria-label={settingKey} data-testid={`setting-${settingKey}`} />
          {!known && <p className="text-xs text-amber-700">Not a recognised value ("{stored}"); the default applies until you save a choice.</p>}
        </div>
      );
    }
    case 'choices[]':
      return <MultiSelect value={(value as string[]) ?? []} onChange={(v) => !disabled && onChange(v)} options={options ?? []} disabled={disabled} className="w-full" maxHeight="max-h-40" />;
    case 'boolean':
      return <Toggle checked={!!value} onChange={(v) => !disabled && onChange(v)} label={value ? 'Enabled' : 'Disabled'} />;
    case 'number':
      return <Input type="number" value={value === null || value === undefined ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))} data-testid={`setting-${settingKey}`} />;
    case 'number[]':
      return <ListInput value={(value as number[]).map(String)} disabled={disabled} onChange={(list) => onChange(list.map(Number).filter((n) => !isNaN(n)))} hint="comma-separated numbers" />;
    case 'string[]':
      return <ListInput value={value as string[]} disabled={disabled} onChange={onChange} hint="comma-separated" />;
    case 'secret':
      return <Input type="password" placeholder="••••••••" value={value === '********' ? '' : String(value ?? '')} disabled={disabled} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" />;
    case 'string':
      return <Input value={String(value ?? '')} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
    default:
      return <JsonInput value={value} disabled={disabled} onChange={onChange} />;
  }
}

function ListInput({ value, onChange, disabled, hint }: { value: string[]; onChange: (v: string[]) => void; disabled: boolean; hint: string }) {
  const [text, setText] = useState(value.join(', '));
  useEffect(() => setText(value.join(', ')), [value]);
  return <Input value={text} placeholder={hint} disabled={disabled} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text.split(',').map((s) => s.trim()).filter(Boolean))} />;
}

function JsonInput({ value, onChange, disabled }: { value: unknown; onChange: (v: unknown) => void; disabled: boolean }) {
  const [text, setText] = useState(JSON.stringify(value));
  const [bad, setBad] = useState(false);
  useEffect(() => setText(JSON.stringify(value)), [value]);
  return (
    <Input
      value={text}
      disabled={disabled}
      className={cn('font-mono text-[12px]', bad && 'border-red-500')}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        try {
          onChange(JSON.parse(text));
          setBad(false);
        } catch {
          setBad(true);
        }
      }}
    />
  );
}
