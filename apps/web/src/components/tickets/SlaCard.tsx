import { PauseCircle, CheckCircle2, AlertTriangle, XCircle, Clock } from 'lucide-react';
import { ProgressBar } from '@/components/ui';
import { cn } from '@/lib/utils';
import { Panel } from './Panel';
import { fmtDateTime, relativeTime } from '@/lib/format';
import { targetText, targetTitle } from '@/components/sla/TargetText';
import type { SlaMetricSummary, TicketFulfilment } from './types';
import { slaTone } from './SlaIndicator';

/** The class a request's resolution row follows: the key and, on F4, the "or agreed date" label. */
type FulfilmentHint = Pick<TicketFulfilment, 'classKey' | 'agreedDate'> | null | undefined;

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
  else if (m.state === 'paused') statusText = <span className="text-muted inline-flex items-center gap-1"><PauseCircle className="h-3.5 w-3.5" /> Paused · {fmt(m.remainingMinutes)} left</span>;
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

/** Right-panel SLA card: one progress row per metric. */
export function SlaCard({ slas, policyName, fulfilment, className }: { slas: SlaMetricSummary[]; policyName?: string | null; fulfilment?: FulfilmentHint; className?: string }) {
  return (
    <Panel title="SLA" actions={policyName ? <span className="text-[11.5px] text-subtle truncate max-w-[160px]" title={policyName}>{policyName}</span> : undefined} className={className}>
      {slas.length === 0 ? (
        <div className="text-[12.5px] text-muted">No SLA targets apply.</div>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {slas.map((m) => (
            <MetricRow key={m.id} m={m} fulfilment={fulfilment} />
          ))}
        </div>
      )}
    </Panel>
  );
}
