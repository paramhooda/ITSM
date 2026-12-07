import { PauseCircle, CheckCircle2, AlertTriangle, XCircle, Clock } from 'lucide-react';
import { ProgressBar } from '@/components/ui';
import { cn } from '@/lib/utils';
import { Panel } from './Panel';
import { fmtDateTime, relativeTime } from '@/lib/format';
import { targetText, targetTitle } from '@/components/sla/TargetText';
import { pauseWords, type PauseRule, type SlaMetricSummary, type TicketFulfilment, type TicketPending } from './types';
import { slaTone } from './SlaIndicator';
import { fulfilmentDue, fulfilmentWords } from './FulfilmentLine';

/** The class a request's resolution row follows: the key, the target words and, on F4, the "or agreed date" label. */
type FulfilmentHint = Pick<TicketFulfilment, 'classKey' | 'agreedDate' | 'targetText' | 'words' | 'dueAt' | 'state' | 'classLabel'> | null | undefined;

function MetricRow({ m, fulfilment }: { m: SlaMetricSummary; fulfilment?: FulfilmentHint }) {
  const tone = m.state === 'met' ? 'good' : m.state === 'cancelled' ? 'neutral' : slaTone(m);
  const pct = Math.min(100, Math.max(0, m.pctConsumed));
  const open = (m.state === 'running' || m.state === 'paused' || m.state === 'breached') && !m.completedAt;
  // Every figure of the row is in working minutes of the clock's calendar, so all of them print in its units ("3 bh / 2 bd" on a business calendar, "4h / 2 days" on 24x7).
  const fmt = (minutes: number) => targetText(minutes, m.dayMinutes, m.calendarTime);
  const classed = m.metric === 'resolution' && fulfilment ? fulfilment : null;
  let statusText: React.ReactNode;
  if (m.state === 'met') statusText = <span className="text-emerald-600 inline-flex items-center gap-1"><CheckCircle2 className="h-3.5 w-3.5" /> Met in {fmt(m.elapsedMinutes)}</span>;
  else if (m.state === 'cancelled') statusText = <span className="text-subtle inline-flex items-center gap-1"><XCircle className="h-3.5 w-3.5" /> Cancelled</span>;
  else if (m.breached) statusText = <span className="text-red-600 inline-flex items-center gap-1 font-medium"><AlertTriangle className="h-3.5 w-3.5" /> Breached{m.completedAt ? ` (${fmt(m.elapsedMinutes)})` : m.remainingMinutes < 0 ? ` · ${fmt(-m.remainingMinutes)} over` : ''}</span>;
  else if (m.state === 'paused') statusText = <span className="text-muted inline-flex items-center gap-1"><PauseCircle className="h-3.5 w-3.5" /> Paused{m.pausedAt ? ` since ${fmtDateTime(m.pausedAt)}` : ''} · {fmt(m.remainingMinutes)} left</span>;
  else statusText = <span className={cn('inline-flex items-center gap-1', tone === 'warn' ? 'text-amber-600' : 'text-emerald-600')}><Clock className="h-3.5 w-3.5" /> {fmt(m.remainingMinutes)} left</span>;
  return (
    <div className="py-2 first:pt-0 last:pb-0">
      <div className="flex items-center justify-between text-[12.5px]">
        <span className="font-medium">
          {m.label}
          {classed && <span className="text-subtle font-normal" data-testid="sla-class"> · {classed.classKey.toUpperCase()}{classed.agreedDate ? ' · or agreed date' : ''}</span>}
        </span>
        <span className="text-subtle tabular-nums" title={targetTitle(m.targetMinutes, m.dayMinutes, m.calendarTime)}>{fmt(m.elapsedMinutes)} / {m.targetText ?? fmt(m.targetMinutes)}</span>
      </div>
      {/* A request's resolution row is the fulfilment class's clock: the class and its due date read as the row's subtitle (the header line prints the same words). */}
      {classed && <div className="text-[11.5px] text-muted" title={classed.classLabel}>Fulfilment {fulfilmentWords(classed)} · {classed.words}{fulfilmentDue(classed) ? ` · ${fulfilmentDue(classed)}` : ''}</div>}
      <ProgressBar pct={pct} tone={m.state === 'met' ? 'good' : m.state === 'cancelled' ? 'neutral' : tone === 'neutral' ? 'neutral' : tone} className="my-1" />
      <div className="flex items-center justify-between text-[11.5px]">
        <span>{statusText}</span>
        <span className="text-subtle" title={fmtDateTime(m.dueAt)}>
          {open ? `due ${relativeTime(m.dueAt)}` : m.completedAt ? fmtDateTime(m.completedAt) : ''}
        </span>
      </div>
      {m.pausedMinutes > 0 && <div className="text-[11px] text-subtle mt-0.5">{fmt(m.pausedMinutes)} paused{m.calendarTime ? '' : ' · business hours'}</div>}
      {m.pausedMinutes === 0 && !m.calendarTime && <div className="text-[11px] text-subtle mt-0.5">business hours</div>}
    </div>
  );
}

/**
 * The sentence above the clocks while the ticket waits: which clocks the policy pauses for this party (`pauseWords`),
 * and since when they are paused. Null outside a wait or without the rule (customer users get no rule).
 */
export function slaPauseSentence(pending: TicketPending | null | undefined, pauseRule: PauseRule | null | undefined): string | null {
  if (!pending) return null;
  const rule = pauseRule ? pauseWords(pauseRule, pending.waitingOn) : null;
  const since = pending.slaPausedSince ? `Paused since ${fmtDateTime(pending.slaPausedSince)}.` : null;
  return [rule, since].filter(Boolean).join(' ') || null;
}

/** The one-word state of the SLA group's header while it is closed: the nearest open clock's figure, or "paused", "breached". */
export function slaHeaderHint(slas: SlaMetricSummary[]): string | null {
  const open = slas.filter((s) => !s.completedAt && (s.state === 'running' || s.state === 'paused' || s.state === 'breached'));
  if (!open.length) return null;
  if (open.some((s) => s.breached || s.state === 'breached')) return 'breached';
  if (open.every((s) => s.state === 'paused')) return 'paused';
  const next = open.filter((s) => s.state === 'running').sort((a, b) => a.remainingMinutes - b.remainingMinutes)[0];
  return next ? `${next.label} ${targetText(next.remainingMinutes, next.dayMinutes, next.calendarTime)} left` : null;
}

/**
 * The SLA clocks: one progress row per metric, headed by the policy name and, during a wait, the paused-clock
 * sentence. `compact` drops the card chrome for a rail group that already has a header; the policy name then sits on
 * the sentence line.
 */
export function SlaCard({ slas, policyName, fulfilment, pending, pauseRule, compact, className }: { slas: SlaMetricSummary[]; policyName?: string | null; fulfilment?: FulfilmentHint; /** The wait the ticket is in: adds the paused-clock sentence. */ pending?: TicketPending | null; /** The policy's clock rule (staff only). */ pauseRule?: PauseRule | null; compact?: boolean; className?: string }) {
  const sentence = slaPauseSentence(pending, pauseRule);
  const body = (
    <>
      {(sentence || (compact && policyName)) && (
        <div className={cn('text-[12px] text-muted', slas.length && 'mb-2')} data-testid="sla-pause-sentence">
          {compact && policyName && <span className={cn('text-subtle', sentence && 'block mb-0.5')}>{policyName}</span>}
          {sentence && <span className="inline-flex items-start gap-1"><PauseCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-subtle" aria-hidden /> <span>{sentence}</span></span>}
        </div>
      )}
      {slas.length === 0 ? (
        <div className="text-[12.5px] text-muted">No SLA targets apply.</div>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {slas.map((m) => (
            <MetricRow key={m.id} m={m} fulfilment={fulfilment} />
          ))}
        </div>
      )}
    </>
  );
  if (compact) return <div className={className}>{body}</div>;
  return (
    <Panel title="SLA" actions={policyName ? <span className="text-[11.5px] text-subtle truncate max-w-[160px]" title={policyName}>{policyName}</span> : undefined} className={className}>
      {body}
    </Panel>
  );
}
