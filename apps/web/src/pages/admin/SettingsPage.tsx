import { Link } from 'react-router-dom';
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Save, RotateCcw } from 'lucide-react';
import { get, put } from '@/api/client';
import { PENDING_REASON_MODES, PORTAL_SITE_REQUIRED_MODES, REJECTED_CHANGE_MODES, REJECTION_NOTE_MODES, REQUEST_ROUTING_MODES, TICKET_TYPES, TRANSITION_PROFILE_KEYS } from '@itsm/shared';
import { Button, Card, Input, Select, Toggle, LoadingBlock, ErrorBlock } from '@/components/ui';
import { MultiSelect } from '@/components/admin/inputs';
import { useLookups } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { titleCase, fmtDateTime } from '@/lib/format';
import { SectionHeader } from '@/components/admin/AdminLayout';
import { useAdminMutation } from '@/components/admin/api';
import { cn } from '@/lib/utils';

interface Setting {
  key: string;
  value: unknown;
  description: string | null;
  updatedAt: string;
}

const GROUP_LABELS: Record<string, string> = { platform: 'Platform', tickets: 'Tickets', approvals: 'Approvals', changes: 'Change management', pm: 'Preventive maintenance', known_errors: 'Known errors', boards: 'Task boards', dashboards: 'Dashboards', surveys: 'Customer satisfaction', reports: 'Reports', contracts: 'Contracts', entitlements: 'Entitlements', software: 'Software assets', portal: 'Customer portal', security: 'Security', audit: 'Audit retention', events: 'Integration events retention', ai: 'AI', smtp: 'Email delivery', notifications: 'Notifications', whatsapp: 'WhatsApp' };
const GROUP_ORDER = ['platform', 'tickets', 'approvals', 'changes', 'pm', 'known_errors', 'boards', 'dashboards', 'surveys', 'reports', 'contracts', 'entitlements', 'software', 'portal', 'security', 'audit', 'events', 'ai', 'smtp', 'notifications', 'whatsapp'];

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
function kindOf(key: string, value: unknown): Kind {
  if (value === '********' || key.endsWith('.password') || key.endsWith('.secret') || key.endsWith('.api_key')) return 'secret';
  if (key in ENUM_SETTINGS || key in KEY_SETTINGS) return 'enum';
  if (key in LIST_VOCABULARIES && Array.isArray(value)) return 'choices[]';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (Array.isArray(value)) return value.every((v) => typeof v === 'number') ? 'number[]' : 'string[]';
  if (typeof value === 'string') return 'string';
  return 'json';
}

export default function SettingsPage() {
  const can = useAuthStore((s) => s.can);
  const canWrite = can('admin:system');
  const q = useQuery({ queryKey: ['config', 'settings'], queryFn: () => get<Setting[]>('/config/settings') });
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  useEffect(() => setDraft({}), [q.data]);
  const save = useAdminMutation((body: Record<string, unknown>) => put('/config/settings', body), { invalidate: [['config', 'settings']], lookups: true, success: 'Settings saved' });
  const lookups = useLookups();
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

  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} retry={() => q.refetch()} />;
  const dirtyKeys = Object.keys(draft);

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
            <Button icon={<Save className="h-4 w-4" />} disabled={!dirtyKeys.length || !canWrite} loading={save.isPending} onClick={() => save.mutate(draft)} title={canWrite ? undefined : 'Requires the admin:system permission'}>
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
        ) : (
          <Card key={group} title={GROUP_LABELS[group] ?? titleCase(group)} padded={false} className="relative">
            <div className="divide-y divide-[var(--border)]">
              {items.map((s) => {
                const kind = kindOf(s.key, s.value);
                const value = s.key in draft ? draft[s.key] : s.value;
                const dirty = s.key in draft;
                const setValue = (v: unknown) => setDraft((d) => ({ ...d, [s.key]: v }));
                return (
                  <div key={s.key} className={cn('grid grid-cols-1 md:grid-cols-5 gap-2 px-4 py-2.5', dirty && 'bg-brand-600/5')}>
                    <div className="md:col-span-3 min-w-0">
                      <div className="text-[13px] font-medium">{titleCase(s.key.split('.').slice(1).join(' '))}</div>
                      <div className="text-[12px] text-muted">{s.description ?? <span className="font-mono">{s.key}</span>}</div>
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

function SettingInput({ kind, value, onChange, disabled, options, settingKey }: { kind: Kind; value: unknown; onChange: (v: unknown) => void; disabled: boolean; options?: Choice[]; settingKey?: string }) {
  switch (kind) {
    case 'enum': {
      // A stored value outside the list (written through the API, which does not validate, or a team key that no longer exists) is shown as the first choice, and said so.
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
      return <Input type="number" value={value === null || value === undefined ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))} />;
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

/** Shows what the server is configured with and sends a one-line prompt to the provider. */
