import { Suspense, lazy, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Building2, Users, BookOpen, Copy, Eye, EyeOff, X, Mail, Phone, Plus, Sparkles, Timer, ClipboardCheck, Receipt, Server, Link2, Clock3, ListChecks, Hourglass, BellRing, Info } from 'lucide-react';
import { Select, Avatar, Badge, Input, LoadingBlock } from '@/components/ui';
import { RailGroup } from '@/components/record';
import { useEngineers, useLookups } from '@/hooks/useLookups';
import { get } from '@/api/client';
import { fmtDate, fmtDateTime } from '@/lib/format';
import { cn, truncate } from '@/lib/utils';
import { ticketsApi, qk, itemsOf } from '../api';
import { SlaCard, slaHeaderHint } from '../SlaCard';
import { fulfilmentWords } from '../FulfilmentLine';
import { TicketStatusBadge, TypeBadge } from '../TicketStatusBadge';
import { ScopeBadge } from '../ScopeBadge';
import { ClassificationPicker } from '../ClassificationPicker';
import type { TicketDetail } from '../types';
import { KnownErrorRailCard, hasKnownErrorMatch } from '@/components/known-errors/KnownErrorRailCard';
import { ApprovalCard } from './ApprovalCard';
import { TasksPanel } from './TasksPanel';
import { TimeEntriesPanel } from './TimeEntriesPanel';
import { LinksPanel } from './LinksPanel';
import { CisAssetsPanel } from './CisAssetsPanel';
import { currentApproval, needsTriage, type NextActionSettings } from './nextAction';

// The assistant's panels and the on-call pages are heavy and rarely opened: they load when their group is expanded.
const TicketAiPanel = lazy(() => import('@/components/ai/TicketAiPanel').then((m) => ({ default: m.TicketAiPanel })));
const ChangeImpactCard = lazy(() => import('@/components/ai/ChangeImpactCard').then((m) => ({ default: m.ChangeImpactCard })));
const PagesPanel = lazy(() => import('@/components/oncall/PagesPanel').then((m) => ({ default: m.PagesPanel })));

/** In-place select for a property: renders as text when the ticket is ended or the viewer may not edit. */
export function FieldSelect({ value, options, onChange, disabled, placeholder = '—', testId }: { value: string | null | undefined; options: { value: string; label: string }[]; onChange: (v: string | null) => void; disabled?: boolean; placeholder?: string; testId?: string }) {
  if (disabled) return <span className="text-[12.5px]">{options.find((o) => o.value === value)?.label ?? <span className="text-subtle">{placeholder}</span>}</span>;
  return <Select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} placeholder={placeholder} className="h-7 py-0 text-[12.5px] w-full" options={options} data-testid={testId} />;
}

/** A person with their contact handles. */
export function Person({ p, muted }: { p: { name: string; email?: string | null; phone?: string | null } | null | undefined; muted?: string }) {
  if (!p) return <span className="text-subtle">{muted ?? '—'}</span>;
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <Avatar name={p.name} size="xs" /> <span className="truncate">{p.name}</span>
      {p.email && <a href={`mailto:${p.email}`} className="text-subtle hover:text-default" title={p.email}><Mail className="h-3 w-3" /></a>}
      {p.phone && <a href={`tel:${p.phone}`} className="text-subtle hover:text-default" title={p.phone}><Phone className="h-3 w-3" /></a>}
    </span>
  );
}

/** Label-left, value-right rows of a property group; the value column takes the width so an in-place select fits. */
function Rows({ rows }: { rows: { label: ReactNode; value: ReactNode; hidden?: boolean; testId?: string }[] }) {
  const shown = rows.filter((r) => !r.hidden);
  if (!shown.length) return <div className="text-[12.5px] text-subtle">Nothing recorded.</div>;
  return (
    <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 text-[12.5px]">
      {shown.map((r, i) => {
        const border = i < shown.length - 1 ? 'border-b border-default/60' : '';
        return (
          <div key={i} className="contents" data-testid={r.testId}>
            <dt className={cn('text-muted py-1 truncate', border)}>{r.label}</dt>
            <dd className={cn('text-default py-1 min-w-0 break-words', border)}>{r.value === null || r.value === undefined || r.value === '' ? <span className="text-subtle">—</span> : r.value}</dd>
          </div>
        );
      })}
    </dl>
  );
}

const customFieldLabel = (key: string) => key.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const customFieldValue = (v: unknown) => (v === null || v === undefined || v === '' ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));

export interface TicketPropertyGroupsProps {
  ticket: TicketDetail;
  settings: NextActionSettings;
  isCustomer: boolean;
  /** The assistant is enabled for the viewer (the Assist group is offered). */
  aiOn: boolean;
  /** "Routed by rule …" under the Team field while the ticket still sits on the team the rule chose. */
  routedBy: { label: string; teamId: string | null } | null;
  onUpdate: (body: Record<string, unknown>) => void;
  onAssign: (body: Record<string, unknown>) => void;
  onScope?: () => void;
  onRequestApproval?: () => void;
  /** Where the groups render: the sticky rail at `xl`, the accordion under the conversation on a phone. */
  className?: string;
}

/**
 * The properties rail of the ticket record: one scrolling list of collapsible groups (`RailGroup`), each with a count
 * in its header, open or closed by the record's state alone (no browser memory). Details, SLA, Approval, Commercial,
 * Affected items, People, Related, Timing, Tasks, Time, Knowledge, Assist and On-call. The groups that fetch (Time,
 * Knowledge, Assist, On-call) do so on expand; the known-error match arrives with the ticket and renders at once.
 * In-place selects render as text on an ended ticket and for a viewer who may not edit.
 */
export function TicketPropertyGroups({ ticket, settings, isCustomer, aiOn, routedBy, onUpdate, onAssign, onScope, onRequestApproval, className }: TicketPropertyGroupsProps) {
  const { options, lookups } = useLookups();
  const engineers = useEngineers();
  const p = ticket.permissions;
  const cat = ticket.status?.category ?? 'open';
  const ended = cat === 'resolved' || cat === 'closed' || cat === 'cancelled';
  const closed = cat === 'closed' || cat === 'cancelled';
  const editable = p.update && !closed && !isCustomer;
  const canAssign = p.assign && !closed && !isCustomer;
  const opt = (type: string) => options(type).map((o) => ({ value: o.id, label: o.label }));
  const isSoc = ticket.domain === 'soc' || ticket.category?.domain === 'soc';
  const teamEngineers = (engineers.data ?? []).filter((e) => !ticket.assignedTeamId || e.teamIds.includes(ticket.assignedTeamId) || e.id === ticket.assigneeId);
  // The onboarding guards' flags read as attention chips in the banner, not as property rows.
  const customFields = Object.entries(ticket.customFields ?? {}).filter(([k, v]) => k !== 'onboarding' && k !== 'noCoveringContract' && customFieldValue(v) !== null);
  // Details opens while a dispatcher still has triage to do: a new ticket, or one unclassified or classified to an area only.
  const detailsOpen = needsTriage(ticket);
  const detailCount = 5 + (isCustomer ? 0 : 3) + (isSoc ? 1 : 0) + (ticket.externalRef ? 1 : 0) + customFields.length;
  const openClocks = ticket.slas.filter((s) => !s.completedAt && (s.state === 'running' || s.state === 'paused' || s.state === 'breached'));
  const { batch: approvalSteps } = currentApproval(ticket.approvals);
  const knownError = hasKnownErrorMatch(ticket);
  const timing = [
    { label: 'Opened', value: ticket.createdByUser ? `${fmtDateTime(ticket.createdAt)} · ${ticket.createdByUser.name}` : fmtDateTime(ticket.createdAt) },
    { label: 'First response', value: ticket.firstResponseAt ? fmtDateTime(ticket.firstResponseAt) : null, hidden: !ticket.firstResponseAt },
    { label: 'Due', value: ticket.dueAt ? <span className={new Date(ticket.dueAt) < new Date() && !ended ? 'text-red-600' : undefined}>{fmtDateTime(ticket.dueAt)}</span> : null, hidden: !ticket.dueAt },
    { label: 'Resolved', value: ticket.resolvedAt ? fmtDateTime(ticket.resolvedAt) : null, hidden: !ticket.resolvedAt },
    { label: cat === 'cancelled' ? 'Cancelled' : 'Closed', value: ticket.closedAt ? fmtDateTime(ticket.closedAt) : null, hidden: !ticket.closedAt },
    { label: 'Reopened', value: ticket.reopenCount ? `${ticket.reopenCount}×` : null, hidden: !ticket.reopenCount },
    { label: 'Updated', value: fmtDateTime(ticket.updatedAt) },
  ];

  return (
    <div className={cn('flex flex-col gap-2', className)} data-testid="ticket-properties">
      <div className="px-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-subtle">Properties</div>

      <RailGroup id="details" title="Details" icon={Info} count={detailCount} defaultOpen={detailsOpen} testId="group-details">
        <Rows
          rows={[
            { label: 'Customer', value: isCustomer ? ticket.customer?.name : ticket.customer ? <Link to={`/customers/${ticket.customerId}`} className="hover:underline font-medium">{ticket.customer.name}</Link> : null },
            { label: 'Site', value: ticket.site?.name },
            { label: 'Service', value: ticket.service?.name },
            { label: 'Requester', value: <Person p={ticket.requester ?? ticket.requesterContact} /> },
            // Root › category › leaf in one control; the picker browses the slice of this ticket type and never offers a flat list.
            { label: 'Classification', value: isCustomer || !editable ? <span>{ticket.pathLabel ?? ticket.category?.label ?? <span className="text-subtle">Not classified</span>}</span> : <ClassificationPicker size="sm" value={{ categoryId: ticket.categoryId, subcategoryId: ticket.subcategoryId }} pathLabel={ticket.pathLabel} ticketType={ticket.type} levels={ticket.type === 'request' ? 'category' : ticket.type === 'problem' ? 'leaf-optional' : 'leaf'} placeholder="Not classified" onChange={(v) => onUpdate({ categoryId: v.categoryId, subcategoryId: v.subcategoryId })} /> },
            { label: 'Impact', value: <FieldSelect value={ticket.impactId} disabled={!editable} options={opt('ticket_impact')} onChange={(v) => onUpdate({ impactId: v })} /> },
            { label: 'Urgency', value: <FieldSelect value={ticket.urgencyId} disabled={!editable} options={opt('ticket_urgency')} onChange={(v) => onUpdate({ urgencyId: v })} /> },
            { label: 'Severity', value: <FieldSelect value={ticket.securitySeverityId} disabled={!editable} options={opt('security_severity')} onChange={(v) => onUpdate({ securitySeverityId: v })} />, hidden: !isSoc },
            { label: 'Source', value: <FieldSelect value={ticket.sourceId} disabled={!editable} options={opt('ticket_source')} onChange={(v) => onUpdate({ sourceId: v })} />, hidden: isCustomer },
            { label: 'Tags', value: <Tags ticket={ticket} editable={editable} onUpdate={onUpdate} />, hidden: isCustomer },
            { label: 'External ref', value: <span className="font-mono text-[12px]">{ticket.externalRef}</span>, hidden: !ticket.externalRef },
            ...customFields.map(([k, v]) => ({ label: customFieldLabel(k), value: customFieldValue(v) })),
          ]}
        />
      </RailGroup>

      <RailGroup title="SLA" icon={Timer} count={ticket.slas.length} defaultOpen={openClocks.length > 0} hint={slaHeaderHint(ticket.slas) ?? (ticket.fulfilment ? fulfilmentWords(ticket.fulfilment) : null)} testId="group-sla">
        <SlaCard compact slas={ticket.slas} policyName={ticket.slaPolicy?.name} fulfilment={ticket.fulfilment} pending={ticket.pending} pauseRule={ticket.pauseRule} />
      </RailGroup>

      {approvalSteps.length > 0 && (
        <RailGroup title="Approval" icon={ClipboardCheck} count={approvalSteps.length} defaultOpen={ticket.approvalStatus === 'pending'} hint={ticket.approvalStatus && ticket.approvalStatus !== 'pending' ? ticket.approvalStatus.replace(/_/g, ' ') : null} testId="group-approval">
          <ApprovalCard compact ticket={ticket} settings={settings} isCustomer={isCustomer} onRequest={onRequestApproval} />
        </RailGroup>
      )}

      {!isCustomer && (
        <RailGroup title="Commercial" icon={Receipt} count={3} testId="group-commercial">
          <Rows
            rows={[
              { label: 'Contract', value: ticket.contract ? <Link to={`/contracts/${ticket.contract.id}`} className="hover:underline">{ticket.contract.number} · {ticket.contract.name}</Link> : <span className="text-amber-700">No active contract</span> },
              { label: 'Scope', value: <ScopeBadge status={ticket.scopeStatus} detail={ticket.scopeContract?.number ?? null} onClick={editable ? onScope : undefined} /> },
              { label: 'SLA policy', value: ticket.slaPolicy?.name ?? ticket.contract?.slaPolicyName },
              { label: 'Contract ends', value: ticket.contract?.endDate ? fmtDate(ticket.contract.endDate) : null, hidden: !ticket.contract },
            ]}
          />
        </RailGroup>
      )}

      <RailGroup id="items" title="Affected items" icon={Server} count={ticket.cis.length + ticket.assets.length} testId="group-items">
        <CisAssetsPanel compact ticket={ticket} canEdit={editable} />
      </RailGroup>

      <RailGroup id="people" title="People" icon={Users} count={2 + (isCustomer ? 0 : 1 + ticket.watchers.length)} testId="group-people" action={p.watch && !isCustomer ? <WatchLink ticket={ticket} /> : undefined}>
        <Rows
          rows={[
            { label: 'Owner', value: isCustomer ? <span>{ticket.assignee?.name ?? <span className="text-muted">Being assigned</span>}</span> : canAssign ? <FieldSelect value={ticket.assigneeId} placeholder="Unassigned" options={teamEngineers.map((e) => ({ value: e.id, label: e.name }))} onChange={(v) => onAssign({ assigneeId: v, autoProgress: true })} testId="people-owner" /> : ticket.assignee ? <Person p={ticket.assignee} /> : <span className="text-amber-700">Unassigned</span> },
            {
              label: 'Team',
              value: (
                <div className="min-w-0">
                  <FieldSelect value={ticket.assignedTeamId} disabled={!canAssign} placeholder="No team" options={(lookups?.teams ?? []).map((t) => ({ value: t.id, label: t.name }))} onChange={(v) => onAssign({ teamId: v, assigneeId: null })} />
                  {routedBy && ticket.assignedTeamId && routedBy.teamId === ticket.assignedTeamId && <div className="mt-0.5 text-[11.5px] text-muted" data-testid="ticket-routed-by">{routedBy.label}</div>}
                </div>
              ),
              hidden: isCustomer,
            },
            { label: 'Opened by', value: ticket.createdByUser?.name },
            { label: 'Watchers', value: <Watchers ticket={ticket} editable={editable} />, hidden: isCustomer },
          ]}
        />
      </RailGroup>

      {!isCustomer && (
        <RailGroup title="Related" icon={Link2} count={ticket.links.length + (ticket.parent ? 1 : 0)} padded={false} testId="group-related">
          <LinksPanel compact ticket={ticket} links={ticket.links} canEdit={p.links && !closed} />
        </RailGroup>
      )}

      <RailGroup title="Timing" icon={Clock3} count={timing.filter((r) => !r.hidden).length} testId="group-timing">
        <Rows rows={timing} />
      </RailGroup>

      {!isCustomer && (
        <RailGroup id="tasks" title="Tasks" icon={ListChecks} count={ticket.tasks.length} defaultOpen={ticket.tasks.length > 0} padded={false} hint={ticket.tasks.length ? `${ticket.tasks.filter((t) => t.status === 'done').length} done` : null} testId="group-tasks">
          <TasksPanel compact ticketId={ticket.id} tasks={ticket.tasks} canEdit={p.tasks && !closed} />
        </RailGroup>
      )}

      {!isCustomer && (
        <RailGroup title="Time" icon={Hourglass} padded={false} testId="group-time">
          <TimeEntriesPanel compact ticketId={ticket.id} contractId={ticket.contractId} canEdit={p.time && !closed} />
        </RailGroup>
      )}

      {!isCustomer && (
        <RailGroup title="Knowledge" icon={BookOpen} hint={knownError ? `known error ${ticket.knownError?.linked?.number ?? ticket.knownError?.suggestions[0]?.number ?? ''}`.trim() : null} testId="group-knowledge">
          <KnowledgeGroup ticket={ticket} />
        </RailGroup>
      )}

      {!isCustomer && aiOn && (
        <RailGroup title="Assist" icon={Sparkles} testId="group-assist" padded={false}>
          <Suspense fallback={<LoadingBlock label="Loading the assistant…" />}>
            <div className="flex flex-col gap-2 p-2">
              <TicketAiPanel ticket={ticket} />
              {ticket.type === 'change' && <ChangeImpactCard ticketId={ticket.id} canManage={p.change} />}
            </div>
          </Suspense>
        </RailGroup>
      )}

      {!isCustomer && (ticket.escalations.length > 0 || (ticket.pageCount ?? 0) > 0) && (
        <RailGroup title="On-call" icon={BellRing} count={ticket.pageCount ?? null} padded={false} testId="group-oncall">
          <Suspense fallback={<LoadingBlock label="Loading pages…" />}>
            <PagesPanel ticketId={ticket.id} canAct={p.escalate} />
          </Suspense>
        </RailGroup>
      )}
    </div>
  );
}

/** Tag chips with a quiet "+ tag" input while the ticket is editable. */
function Tags({ ticket, editable, onUpdate }: { ticket: TicketDetail; editable: boolean; onUpdate: (body: Record<string, unknown>) => void }) {
  const [input, setInput] = useState('');
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-1">
      {ticket.tags.map((t) => (
        <Badge key={t} color="slate" className="gap-1">
          {t}
          {editable && <button type="button" onClick={() => onUpdate({ tags: ticket.tags.filter((x) => x !== t) })} aria-label={`Remove ${t}`} className="opacity-60 hover:opacity-100"><X className="h-3 w-3" /></button>}
        </Badge>
      ))}
      {editable && !adding && <button type="button" className="text-[12px] text-brand-700 hover:underline inline-flex items-center gap-0.5" onClick={() => setAdding(true)}><Plus className="h-3 w-3" /> tag</button>}
      {editable && adding && <Input autoFocus value={input} onChange={(e) => setInput(e.target.value)} placeholder="tag" className="h-6 py-0 w-24 text-[12px] px-1.5" onBlur={() => !input.trim() && setAdding(false)} onKeyDown={(e) => { if (e.key === 'Enter' && input.trim()) { onUpdate({ tags: [...new Set([...ticket.tags, input.trim()])] }); setInput(''); setAdding(false); } if (e.key === 'Escape') setAdding(false); }} />}
      {!editable && !ticket.tags.length && <span className="text-subtle">—</span>}
    </div>
  );
}

/** Watch / Unwatch as the People group's header action. */
function WatchLink({ ticket }: { ticket: TicketDetail }) {
  const qc = useQueryClient();
  const watch = useMutation({ mutationFn: (remove: boolean) => (remove ? ticketsApi.unwatch(ticket.id) : ticketsApi.watch(ticket.id)), onSuccess: () => qc.invalidateQueries({ queryKey: ['tickets', ticket.id] }), onError: (e: Error) => toast.error(e.message) });
  return (
    <button type="button" onClick={() => watch.mutate(ticket.isWatching)} disabled={watch.isPending} className="text-brand-700 hover:underline inline-flex items-center gap-1" data-testid="watch-toggle">
      {ticket.isWatching ? <><EyeOff className="h-3 w-3" /> Unwatch</> : <><Eye className="h-3 w-3" /> Watch</>}
    </button>
  );
}

/** The watchers as chips, the add select behind a ghost link so an empty list never renders an editor. */
function Watchers({ ticket, editable }: { ticket: TicketDetail; editable: boolean }) {
  const qc = useQueryClient();
  const engineers = useEngineers();
  const [adding, setAdding] = useState(false);
  const watch = useMutation({ mutationFn: (input: { userId: string; remove?: boolean }) => (input.remove ? ticketsApi.unwatch(ticket.id, input.userId) : ticketsApi.watch(ticket.id, input.userId)), onSuccess: () => { setAdding(false); qc.invalidateQueries({ queryKey: ['tickets', ticket.id] }); }, onError: (e: Error) => toast.error(e.message) });
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap gap-1">
        {ticket.watchers.map((w) => (
          <Badge key={w.id} color="slate" className="gap-1">
            {w.name}
            {editable && <button type="button" onClick={() => watch.mutate({ userId: w.id, remove: true })} className="opacity-60 hover:opacity-100" aria-label="Remove watcher"><X className="h-3 w-3" /></button>}
          </Badge>
        ))}
        {!ticket.watchers.length && !editable && <span className="text-subtle">—</span>}
        {editable && !adding && <button type="button" className="text-[12px] text-brand-700 hover:underline inline-flex items-center gap-0.5" onClick={() => setAdding(true)} data-testid="watcher-add-link"><Plus className="h-3 w-3" /> watcher</button>}
      </div>
      {editable && adding && <Select autoFocus value="" onChange={(e) => e.target.value && watch.mutate({ userId: e.target.value })} placeholder="Add watcher…" className="h-7 py-0 text-[12.5px]" options={(engineers.data ?? []).filter((e) => !ticket.watchers.some((w) => w.id === e.id)).map((e) => ({ value: e.id, label: e.name }))} />}
    </div>
  );
}

/** The Knowledge group: the known-error match from the payload at once, similar tickets and articles fetched on expand. */
function KnowledgeGroup({ ticket }: { ticket: TicketDetail }) {
  const similar = useQuery({ queryKey: qk.similar(ticket.id), queryFn: () => ticketsApi.similar(ticket.id), staleTime: 60_000, retry: false });
  const kb = useQuery({
    queryKey: ['knowledge', 'suggest', ticket.id, ticket.title],
    queryFn: () => get<unknown>('/knowledge/suggest', { q: ticket.title, serviceId: ticket.serviceId ?? undefined, customerId: ticket.customerId }).then((d) => itemsOf<{ id: string; number: string; title: string; summary?: string | null; articleType?: string }>(d)),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const heading = (icon: ReactNode, text: string) => <div className="flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-subtle mb-1">{icon} {text}</div>;
  return (
    <div className="flex flex-col gap-3">
      {ticket.type === 'incident' && ticket.knownError && (
        <div>
          {heading(<Building2 className="h-3 w-3" />, 'Known error')}
          <KnownErrorRailCard compact ticket={ticket} />
        </div>
      )}
      <div>
        {heading(<Copy className="h-3 w-3" />, 'Similar tickets')}
        {similar.isLoading ? (
          <div className="text-[12.5px] text-muted">Searching…</div>
        ) : !similar.data?.items.length ? (
          <div className="text-[12.5px] text-subtle">No similar tickets found.</div>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {similar.data.items.slice(0, 5).map((s) => (
              <li key={s.id} className="py-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <TypeBadge type={s.type} short className="px-1 py-0 text-[10px]" />
                  <Link to={`/tickets/${s.id}`} className="font-mono text-[12px] text-brand-700 hover:underline">{s.number}</Link>
                  <TicketStatusBadge status={s.status} className="ml-auto" />
                </div>
                <div className="text-[12.5px] truncate" title={s.title}>{s.title}</div>
                {s.resolutionNotes && <div className="text-[11.5px] text-muted mt-0.5 line-clamp-2">{truncate(s.resolutionNotes, 140)}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        {heading(<BookOpen className="h-3 w-3" />, 'Articles')}
        {kb.isError ? (
          <div className="text-[12.5px] text-subtle">Suggestions unavailable.</div>
        ) : kb.isLoading ? (
          <div className="text-[12.5px] text-muted">Searching…</div>
        ) : !kb.data?.length ? (
          <div className="text-[12.5px] text-subtle">No matching articles.</div>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {kb.data.slice(0, 5).map((a) => (
              <li key={a.id} className="py-1.5">
                <Link to={`/knowledge/${a.id}`} className="text-[12.5px] font-medium hover:underline block truncate">{a.title}</Link>
                <div className="text-[11.5px] text-muted truncate">{a.number}{a.articleType ? ` · ${a.articleType.replace(/_/g, ' ')}` : ''}</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
