import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ClipboardCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { TicketStatusBadge } from '../TicketStatusBadge';
import type { OptionLabel, TicketDetail } from '../types';
import { blockerLine, stateRequirements, statusChoicesFor, type NextActionSettings, type StateRequirement } from './nextAction';

export { statusChoicesFor };

type Group = 'work' | 'wait' | 'end';
const GROUP_LABEL: Record<Group, string> = { work: 'Work', wait: 'Wait or ask', end: 'End' };
const GROUP_ORDER: Group[] = ['work', 'wait', 'end'];
const groupOf = (s: OptionLabel): Group => (s.category === 'new' || s.category === 'open' ? 'work' : s.category === 'pending' ? 'wait' : 'end');

/** The one shape the page gets back: the status chosen, with what the move still asks for. */
export interface StatusPick {
  status: OptionLabel;
  requirements: StateRequirement[];
}

/**
 * The grouped status menu of the ticket header: the current status as the trigger, the moves in three labelled groups,
 * Work / Wait or ask / End, every wait with an ellipsis because the PendingDialog follows, and *Request approval…* as
 * the last item of Wait or ask (the only door to Awaiting Approval; the header overflow carries it too). A move the
 * per-state rules block (`stateRequirements`, the same words the API refuses with) is greyed, never hidden, with the
 * reason printed under the item (always visible, so a phone shows it too) and repeated as the tooltip; an item the
 * dialog will ask something for says so quietly.
 */
export function StatusMenu({ ticket, settings, viewer, onPick, onRequestApproval, disabled, className }: { ticket: TicketDetail; /** The banner's settings (`nextActionSettingsOf`): the lifecycle profile filters the moves, the rest feeds the requirements. */ settings: NextActionSettings; viewer: { isCustomer: boolean }; onPick: (pick: StatusPick) => void; /** Shown as the last item of Wait or ask when given (the viewer may ask and the ticket is open). */ onRequestApproval?: () => void; disabled?: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const choices = statusChoicesFor(ticket, settings.lifecycle, viewer);
  const cat = ticket.status?.category ?? 'open';
  const canAsk = !!onRequestApproval && ['new', 'open', 'pending'].includes(cat) && ticket.approvalStatus !== 'pending';
  if (!choices.length && !canAsk) return <span className={className}><TicketStatusBadge status={ticket.status} /></span>;
  const groups = GROUP_ORDER.map((g) => ({ key: g, label: GROUP_LABEL[g], items: choices.filter((s) => groupOf(s) === g) })).filter((g) => g.items.length || (g.key === 'wait' && canAsk));
  return (
    <div ref={ref} className={cn('relative', className)} data-testid="status-menu">
      <button type="button" onClick={() => setOpen((o) => !o)} disabled={disabled} aria-haspopup="menu" aria-expanded={open} className="inline-flex items-center gap-1 rounded-md hover:bg-surface-2 pr-1 disabled:opacity-60" data-testid="status-menu-trigger">
        <TicketStatusBadge status={ticket.status} />
        <ChevronDown className="h-3 w-3 text-subtle" />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 z-40 mt-1 min-w-[220px] max-w-[min(320px,calc(100vw-32px))] card shadow-lg py-1 fade-in" data-testid="status-menu-list">
          {groups.map((g, gi) => (
            <div key={g.key} role="group" aria-label={g.label} className={cn(gi > 0 && 'border-t border-default mt-1 pt-1')} data-group={g.key}>
              <div className="px-3 pt-1 pb-0.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-subtle">{g.label}</div>
              {g.items.map((s) => {
                const requirements = stateRequirements(ticket, s, settings, viewer);
                const reason = blockerLine(requirements);
                const asks = requirements.filter((r) => !r.blocking);
                const isWait = s.category === 'pending' && s.wait !== false;
                const title = reason ?? (asks.length ? `Asks for ${asks.map((r) => r.label).join(' and ')}` : undefined);
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="menuitem"
                    data-status={s.key}
                    data-blocked={reason ? 'true' : undefined}
                    disabled={!!reason}
                    aria-disabled={reason ? 'true' : undefined}
                    title={title}
                    onClick={() => {
                      setOpen(false);
                      onPick({ status: s, requirements });
                    }}
                    className="w-full flex flex-col items-start gap-0 px-3 py-1.5 text-[13px] text-left hover:bg-surface-2 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                  >
                    <span className={cn('block w-full min-w-0 truncate', reason && 'text-subtle')}>{s.label}{isWait || s.category === 'resolved' || s.category === 'closed' || s.category === 'cancelled' || (asks.length > 0) ? '…' : ''}</span>
                    {reason && <span className="block w-full text-[11.5px] leading-snug text-muted whitespace-normal" data-testid="status-menu-reason">{reason}</span>}
                  </button>
                );
              })}
              {g.key === 'wait' && canAsk && (
                <button type="button" role="menuitem" data-status="request-approval" onClick={() => { setOpen(false); onRequestApproval?.(); }} className="w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-left hover:bg-surface-2" data-testid="status-menu-request-approval">
                  <ClipboardCheck className="h-3.5 w-3.5 text-subtle" /> Request approval…
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
