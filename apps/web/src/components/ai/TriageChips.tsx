import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Bot, Check, X } from 'lucide-react';
import { Button } from '@/components/ui';
import { errorMessage } from '@/components/admin/api';
import { cn } from '@/lib/utils';
import { aiApi, aiQk, type StoredSuggestion } from './api';
import type { TicketDetail } from '@/components/tickets/types';

type Kind = 'classification' | 'assignment' | 'duplicates';
const KINDS: Kind[] = ['classification', 'assignment', 'duplicates'];
const DAY = 86_400_000;

interface Chip {
  key: string;
  kind: Kind | 'done';
  tone: 'info' | 'good' | 'warn';
  text: string;
  detail?: string | null;
  suggestion?: StoredSuggestion;
  targetTicketId?: string | null;
  applyLabel?: string;
  link?: { to: string; label: string } | null;
  /** `requester` when the classification the proposal sits under came from the person who raised the ticket. */
  source?: 'requester' | null;
}

const TONE = { info: 'bg-brand-50 text-brand-700 border-brand-200', good: 'bg-emerald-50 text-emerald-700 border-emerald-200', warn: 'bg-amber-50 text-amber-800 border-amber-200' };

/**
 * What triage on arrival proposed for this ticket: a category and priority, an
 * owner, a likely duplicate. Apply carries the proposal out through the ticket
 * services; Dismiss records the rejection. A classification triage already
 * applied shows for a day as a quiet note. As its own card under the attention
 * strip, or `inline` as bare chips in the state banner's chip row (each chip
 * then carries the assistant's mark instead of the card's label).
 */
export function TriageChips({ ticket, canUpdate, canAssign, canLink, inline }: { ticket: TicketDetail; canUpdate: boolean; canAssign: boolean; canLink: boolean; inline?: boolean }) {
  const qc = useQueryClient();
  const [hidden, setHidden] = useState<string[]>([]);
  const q = useQuery({ queryKey: aiQk.suggestions(ticket.id), queryFn: () => aiApi.listSuggestions(ticket.id), staleTime: 30_000 });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: aiQk.suggestions(ticket.id) });
    void qc.invalidateQueries({ queryKey: ['tickets', ticket.id] });
    void qc.invalidateQueries({ queryKey: ['tickets', 'list'] });
  };
  const decide = useMutation({
    mutationFn: ({ id, status, targetTicketId }: { id: string; status: 'accepted' | 'rejected'; targetTicketId?: string | null }) => aiApi.decide(id, status, null, status === 'accepted' ? { apply: true, targetTicketId: targetTicketId ?? null } : undefined),
    onSuccess: (res) => {
      refresh();
      if (res.status === 'applied') toast.success('Applied');
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const chips = useMemo<Chip[]>(() => {
    const items = (q.data?.items ?? []).filter((s) => s.payload.triage === true);
    const out: Chip[] = [];
    for (const kind of KINDS) {
      const s = items.filter((x) => x.kind === kind).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
      if (!s) continue;
      const p = s.payload as Record<string, unknown>;
      if (kind === 'classification') {
        const labels = (p.labels ?? {}) as Record<string, string | null>;
        const conf = s.confidence != null ? ` (${s.confidence}% sure)` : '';
        if (s.status === 'applied' && Date.now() - new Date(s.createdAt).getTime() < DAY && !p.pending) {
          out.push({ key: s.id, kind: 'done', tone: 'good', text: `Classified by Grady as ${labels.path ?? ([labels.category, labels.subcategory].filter(Boolean).join(' › ') || 'a category')}${conf}` });
          continue;
        }
        if (s.status !== 'proposed' || !canUpdate) continue;
        // A catalog's `Other` means no incident type or activity matched the words: amber, so the engineer reviews before applying; the rationale (on hover) ends with the review sentence.
        const other = p.other === true;
        // A catalog's Other never displaces an incident type a person, a template or an integration already set, in this catalog or another: there is nothing to review on a classified ticket (the API stores no such proposal; older rows are hidden here).
        if (other && ticket.subcategory?.id) continue;
        // The chip names every field Apply would change: the whole path when the category differs, the type alone when only the leaf does.
        const path = labels.path ?? [labels.category, labels.subcategory].filter(Boolean).join(' › ');
        const parts: string[] = [];
        if (p.categoryId && p.categoryId !== ticket.category?.id) parts.push(`category ${path}`);
        else if (p.subcategoryId && p.subcategoryId !== ticket.subcategory?.id) parts.push(`type ${labels.subcategory ?? path}`);
        if (p.priorityId && p.priorityId !== ticket.priority?.id && labels.priority) parts.push(`priority ${labels.priority}`);
        if (!parts.length) continue;
        // `source: 'requester'`: the area or category came from the person who raised it (the portal form, the assistant on the portal) and the leaf was chosen inside it.
        const fromRequester = p.source === 'requester';
        out.push({ key: s.id, kind, tone: other ? 'warn' : 'info', text: `Grady suggests ${parts.join(' and ')}${conf}${fromRequester ? ' · under the area the requester chose' : ''}${other ? ' · review the classification' : ''}`, detail: s.rationale, suggestion: s, applyLabel: 'Apply', source: fromRequester ? 'requester' : null });
      } else if (kind === 'assignment') {
        if (s.status !== 'proposed' || !canAssign) continue;
        const userId = typeof p.userId === 'string' ? p.userId : null;
        const teamId = typeof p.teamId === 'string' ? p.teamId : null;
        if ((!userId || userId === ticket.assignee?.id) && (!teamId || teamId === ticket.team?.id)) continue;
        const who = [typeof p.userName === 'string' ? p.userName : null, typeof p.teamName === 'string' ? p.teamName : null].filter(Boolean).join(' · ');
        out.push({ key: s.id, kind, tone: 'info', text: `Owner: ${who}`, detail: s.rationale, suggestion: s, applyLabel: 'Assign' });
      } else if (kind === 'duplicates') {
        if (s.status !== 'proposed' || !canLink) continue;
        const likely = (Array.isArray(p.likely) ? p.likely : []) as string[];
        const list = (Array.isArray(p.items) ? p.items : []) as { id: string; number: string; title: string }[];
        const first = list.find((i) => likely.includes(i.number));
        if (!first) continue;
        out.push({ key: s.id, kind, tone: 'info', text: `Possible duplicate of ${first.number}${likely.length > 1 ? ` (+${likely.length - 1} more)` : ''}`, detail: first.title, suggestion: s, targetTicketId: first.id, applyLabel: 'Link as duplicate', link: { to: `/tickets/${first.id}`, label: first.number } });
      }
    }
    return out.filter((c) => !hidden.includes(c.key));
  }, [q.data, ticket, canUpdate, canAssign, canLink, hidden]);

  if (!chips.length) return null;
  const rendered = chips.map((c) => (
    <span key={c.key} className={cn('inline-flex items-center gap-1.5 rounded-md border px-2 text-[12.5px] leading-none max-w-full', inline ? 'h-6' : 'h-7', TONE[c.tone])} title={c.detail ?? undefined} data-triage={c.kind} data-source={c.source ?? undefined}>
      {inline && <Bot className="h-3.5 w-3.5 shrink-0" aria-label="Grady triage" />}
      <span className="truncate max-w-[48ch]">{c.link ? <Link to={c.link.to} className="hover:underline">{c.text}</Link> : c.text}</span>
      {c.suggestion && (
        <>
          <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[12px]" icon={<Check className="h-3 w-3" />} loading={decide.isPending && decide.variables?.id === c.suggestion.id} onClick={() => decide.mutate({ id: c.suggestion!.id, status: 'accepted', targetTicketId: c.targetTicketId })}>{c.applyLabel}</Button>
          <button type="button" className="inline-flex items-center text-subtle hover:text-default" aria-label="Dismiss" onClick={() => { setHidden((h) => [...h, c.key]); decide.mutate({ id: c.suggestion!.id, status: 'rejected' }); }}><X className="h-3 w-3" /></button>
        </>
      )}
      {c.kind === 'done' && <button type="button" className="inline-flex items-center text-subtle hover:text-default" aria-label="Hide" onClick={() => setHidden((h) => [...h, c.key])}><X className="h-3 w-3" /></button>}
    </span>
  ));
  if (inline) return <>{rendered}</>;
  return (
    <section className="card relative overflow-hidden px-4 py-2.5">
      <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-brand-500" aria-hidden />
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted mr-1"><Bot className="h-3.5 w-3.5" /> Grady triage</span>
        {rendered}
      </div>
    </section>
  );
}

