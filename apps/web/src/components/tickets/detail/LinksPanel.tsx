import { useState } from 'react';
import { Panel } from '../Panel';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Link2, Plus, X } from 'lucide-react';
import { Button, Select } from '@/components/ui';
import { cn } from '@/lib/utils';
import { ticketsApi } from '../api';
import { EntityPicker, type PickerItem } from '../EntityPicker';
import { TicketStatusBadge, TypeBadge } from '../TicketStatusBadge';
import type { LinkedTicket, TicketDetail } from '../types';
import { LINK_TYPE_LABELS } from '../types';

const LINK_TYPES = Object.keys(LINK_TYPE_LABELS);
/** How a link reads from the other end: incidents "of" a problem, changes "for" a ticket, duplicates, children… */
const INBOUND_LINK_LABELS: Record<string, string> = { problem_of: 'Incident of', change_for: 'Change for', caused_by: 'Caused', duplicate_of: 'Duplicated by', blocks: 'Blocked by', child_of: 'Parent of', resolved_by: 'Resolves', related: 'Related to' };
const linkLabel = (l: LinkedTicket) => (l.direction === 'outbound' && l.linkType === 'problem_of' && l.ticket.isKnownError ? 'Known error' : l.direction === 'outbound' ? LINK_TYPE_LABELS[l.linkType] ?? l.linkType : INBOUND_LINK_LABELS[l.linkType] ?? `← ${LINK_TYPE_LABELS[l.linkType] ?? l.linkType}`);

/**
 * Related tickets with add-by-number search: the parent, the standard change template and every typed link. As a card,
 * or `compact` for a rail group: no chrome, each row one line, the link editor behind a "+ Link" ghost link.
 */
export function LinksPanel({ ticket, links, canEdit, compact }: { ticket: TicketDetail; links: LinkedTicket[]; canEdit: boolean; compact?: boolean }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<PickerItem[]>([]);
  const [linkType, setLinkType] = useState('related');
  const invalidate = () => qc.invalidateQueries({ queryKey: ['tickets', ticket.id] });
  const add = useMutation({
    mutationFn: () => ticketsApi.addLink(ticket.id, { targetTicketId: target[0]!.id, linkType }),
    onSuccess: () => {
      setTarget([]);
      setOpen(false);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const remove = useMutation({ mutationFn: (linkId: string) => ticketsApi.removeLink(ticket.id, linkId), onSuccess: invalidate, onError: (e: Error) => toast.error(e.message) });
  const template = ticket.change?.template ?? null;
  const empty = !links.length && !ticket.parent && !template;
  if (empty && !canEdit) return compact ? <div className="px-4 py-2 text-[12.5px] text-subtle">No linked tickets.</div> : null;
  const editor = open && canEdit && (
    <div className={cn('px-4 py-3 flex flex-col gap-2', compact ? 'border-b border-default' : 'border-b border-default sm:flex-row sm:items-start')} data-testid="link-editor">
      <Select value={linkType} onChange={(e) => setLinkType(e.target.value)} className={cn('h-8 py-0 text-[13px]', !compact && 'sm:w-40')} options={LINK_TYPES.map((k) => ({ value: k, label: LINK_TYPE_LABELS[k]! }))} />
      <EntityPicker
        className="flex-1"
        queryKey={`tickets-${ticket.customerId}`}
        placeholder="Search by ticket number or title…"
        value={target}
        onChange={setTarget}
        minChars={2}
        search={async (q) => (await ticketsApi.lookup(q, ticket.customerId, ticket.id)).items.map((t) => ({ id: t.id, label: `${t.number} · ${t.title}`, sublabel: t.status?.label ?? null }))}
      />
      <Button size="sm" onClick={() => add.mutate()} disabled={!target.length} loading={add.isPending}>
        Add link
      </Button>
    </div>
  );
  const rows = (
    <ul className="divide-y divide-[var(--border)]">
      {ticket.parent && (
        <li className="flex items-center gap-2 px-4 py-2 text-[13px] min-w-0">
          <span className={cn('text-muted shrink-0 text-[12px]', compact ? 'w-20' : 'w-28')}>Parent</span>
          <Link to={`/tickets/${ticket.parent.id}`} className="font-mono text-brand-700 hover:underline">{ticket.parent.number}</Link>
          <span className="truncate">{ticket.parent.title}</span>
        </li>
      )}
      {template && (
        <li className="flex items-center gap-2 px-4 py-2 text-[13px] min-w-0">
          <span className={cn('text-muted shrink-0 text-[12px]', compact ? 'w-20' : 'w-28')}>Template</span>
          <Link to="/operations/change-catalog" className="text-brand-700 hover:underline truncate">{template.name}</Link>
        </li>
      )}
      {links.map((l) => (
        <li key={l.id} className="flex items-center gap-2 px-4 py-2 text-[13px] group min-w-0">
          <span className={cn('text-muted shrink-0 text-[12px] truncate', compact ? 'w-20' : 'w-28')} title={linkLabel(l)}>{linkLabel(l)}</span>
          <TypeBadge type={l.ticket.type} short className="px-1 py-0 text-[10px]" />
          <Link to={`/tickets/${l.ticket.id}`} className="font-mono text-brand-700 hover:underline whitespace-nowrap">{l.ticket.number}</Link>
          <span className="truncate flex-1" title={l.ticket.title}>{l.ticket.title}</span>
          {!compact && <TicketStatusBadge status={l.ticket.status} />}
          {canEdit && (
            <button onClick={() => remove.mutate(l.id)} className="text-subtle hover:text-red-600 opacity-0 group-hover:opacity-100" aria-label="Remove link">
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </li>
      ))}
      {empty && !compact && <li className="px-4 py-3 text-[12.5px] text-muted">No linked tickets.</li>}
    </ul>
  );
  if (compact) {
    return (
      <div data-testid="links-compact">
        {editor}
        {!empty && rows}
        {canEdit && !open && (
          <button type="button" className="px-4 py-2 text-[12.5px] text-brand-700 hover:underline inline-flex items-center gap-1" onClick={() => setOpen(true)} data-testid="link-add-link">
            <Plus className="h-3 w-3" /> Link a ticket
          </button>
        )}
      </div>
    );
  }
  return (
    <Panel title={<span className="inline-flex items-center gap-2"><Link2 className="h-4 w-4 text-subtle" /> Linked tickets</span>} actions={canEdit ? <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setOpen((o) => !o)}>Link</Button> : undefined} padded={false}>
      {editor}
      {rows}
    </Panel>
  );
}
