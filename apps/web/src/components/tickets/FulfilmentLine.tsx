import { Timer } from 'lucide-react';
import { fmtDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { TicketFulfilment } from './types';

/** "F2 · 2 bd" (an F4 adds "or agreed date"): the fulfilment class and its target in the clock's units, for the header's SLA line. */
export function fulfilmentWords(f: Pick<TicketFulfilment, 'classKey' | 'targetText' | 'agreedDate'>): string {
  return `${f.classKey.toUpperCase()} · ${f.targetText}${f.agreedDate ? ' · or agreed date' : ''}`;
}

/** "due Thu 14 May 17:30", "was due … · met", "was due … · breached": when the class's clock falls or fell due. */
export function fulfilmentDue(f: Pick<TicketFulfilment, 'dueAt' | 'state'>): string | null {
  if (!f.dueAt) return null;
  const when = fmtDateTime(f.dueAt);
  if (f.state === 'met') return `was due ${when} · met`;
  if (f.state === 'breached') return `was due ${when} · breached`;
  return `due ${when}`;
}

/**
 * The one line under a request's header that says what the catalog item's
 * fulfilment class committed to and when it falls due: "Fulfilment target: F2 ·
 * 2 business days · due Thu 14 May 17:30". The words come from the class's
 * hours and days as the engine read them (so an edited class prints its current
 * figure, not a stale label), and on a 24x7 policy a business day is a calendar
 * day: "F2 · 2 days, 24x7". An F4 item adds "or agreed date" once; the seeded
 * label (shown as the tooltip) already carries "/ agreed date", which is why
 * the label itself is not printed. The portal renders it under the header; the
 * staff record folds the same words into its SLA line and the SLA group.
 */
export function FulfilmentLine({ fulfilment, className }: { fulfilment: TicketFulfilment | null | undefined; className?: string }) {
  const f = fulfilment;
  if (!f) return null;
  return (
    <div className={cn('mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] text-muted', className)} data-testid="fulfilment-target">
      <Timer className="h-3.5 w-3.5 text-subtle shrink-0" aria-hidden />
      <span className="font-medium text-default">Fulfilment target:</span>
      <span className="text-default" title={f.classLabel}>{`${f.classKey.toUpperCase()} · ${f.words}`}</span>
      {f.agreedDate && <span>· or agreed date</span>}
      {f.dueAt && (
        <span title={`${f.targetText} on the ${f.calendarTime ? '24x7' : 'business'} clock`}>
          · {f.state === 'met' ? 'was due' : f.state === 'breached' ? 'was due' : 'due'} {fmtDateTime(f.dueAt)}
        </span>
      )}
      {f.state === 'met' && <span className="text-emerald-600">· met</span>}
      {f.state === 'breached' && <span className="text-red-600 font-medium">· breached</span>}
    </div>
  );
}
