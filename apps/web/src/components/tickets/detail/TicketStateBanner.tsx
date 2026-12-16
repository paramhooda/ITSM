import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, buttonClasses } from '@/components/ui';
import { cn } from '@/lib/utils';
import { AttentionChip, ATTENTION_TONE, sortAttention } from '@/components/record/RecordAttention';
import type { Action, ActionKey, NextAction } from './nextAction';

const RAIL: Record<NextAction['tone'], string> = { bad: ATTENTION_TONE.bad.rail, warn: ATTENTION_TONE.warn.rail, info: ATTENTION_TONE.info.rail, good: ATTENTION_TONE.good.rail, neutral: 'bg-zinc-300' };
const HEADLINE: Record<NextAction['tone'], string> = { bad: ATTENTION_TONE.bad.text, warn: ATTENTION_TONE.warn.text, info: 'text-default', good: ATTENTION_TONE.good.text, neutral: 'text-default' };

/** One button of the banner (and of the header, which renders the same primary and first secondary): a handler, a route or an external link. */
export function ActionButton({ action, primary, busy, size = 'sm', className }: { action: Action; primary?: boolean; /** The action currently running (its button shows the spinner). */ busy?: ActionKey | null; size?: 'sm' | 'md'; className?: string }) {
  const variant = primary ? 'primary' : action.variant === 'primary' ? 'outline' : action.variant ?? 'outline';
  const testId = primary ? 'ticket-primary-action' : `ticket-action-${action.key}`;
  // A route or an external link (tel:) is the link itself in the button's clothes, never a button inside an anchor.
  if (action.to && !action.disabled) return <Link to={action.to} className={buttonClasses(variant, size, className)} title={action.reason} data-action={action.key} data-testid={testId}>{action.label}</Link>;
  if (action.href && !action.disabled) return <a href={action.href} className={buttonClasses(variant, size, className)} title={action.reason} data-action={action.key} data-testid={testId}>{action.label}</a>;
  return <Button size={size} variant={variant} className={className} disabled={action.disabled} title={action.reason} loading={busy === action.key} data-action={action.key} data-testid={testId} onClick={action.onClick}>{action.label}</Button>;
}

/** One remedy after the reason line ("Missing: a team · Assign…"): a handler or a route, in link clothes, so the fix is one click from the words that name it. */
function RemedyLink({ action }: { action: Action }) {
  const cls = 'font-medium text-brand-700 underline-offset-2 hover:underline whitespace-nowrap';
  if (action.to) return <Link to={action.to} className={cls} data-testid={`ticket-state-remedy-${action.key}`}>{action.label}</Link>;
  return <button type="button" onClick={action.onClick} className={cls} data-testid={`ticket-state-remedy-${action.key}`}>{action.label}</button>;
}

/** The header's two buttons: the banner's primary and first secondary, from the same `NextAction`, so the two never disagree. */
export function headerActions(action: NextAction, busy?: ActionKey | null): ReactNode {
  const first = action.secondary[0];
  if (!action.primary && !first) return null;
  return (
    <>
      {action.primary && <ActionButton action={action.primary} primary busy={busy} />}
      {first && <ActionButton action={first} busy={busy} />}
    </>
  );
}

/**
 * The state banner under the ticket header: a tone rail, the NEXT label, one headline saying what the ticket waits
 * for, one primary button and at most two secondaries (from `nextAction`), then the chip row (the attention flags,
 * the record's own chips and, through `children`, the triage proposals inline) and the blocker line when the primary
 * is held back by a per-state rule ("Missing: a team", the words the API refuses with) followed by the remedies as
 * links (Assign…, Classify…, Link asset…, Create CI…, Tasks, Request approval…). The chip row keeps
 * `data-testid="record-attention"` so the browser scripts that read the attention chips keep working.
 */
export function TicketStateBanner({ action, busy, children, hideButtons, className }: { action: NextAction; busy?: ActionKey | null; /** Triage chips rendered inline beside the attention chips. */ children?: ReactNode; /** At 420 px the header shows no buttons, so the banner's row is the one place; above it the header carries the same two and the banner shows them too (one component feeds both). */ hideButtons?: boolean; className?: string }) {
  const chips = sortAttention(action.chips);
  const reason = action.primary?.disabled ? action.primary.reason : null;
  // On a phone the chip row sits behind one "n flags" toggle so the headline and the button stay the whole first screen;
  // with nothing to show (an empty triage slot) there is no toggle.
  const [flagsOpen, setFlagsOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const [flags, setFlags] = useState(chips.length);
  // The triage proposals arrive as children that mount from their own query, without re-rendering the banner, so the
  // count is read off the row (it is in the DOM even while hidden) and kept current by a MutationObserver on it.
  const rowMounted = chips.length > 0 || !!children;
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) { setFlags(0); return; }
    const count = () => {
      const n = row.querySelectorAll('[data-attention], [data-triage]').length;
      setFlags((cur) => (cur === n ? cur : n));
    };
    count();
    const observer = new MutationObserver(count);
    observer.observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-attention', 'data-triage'] });
    return () => observer.disconnect();
  }, [rowMounted]);
  return (
    <section className={cn('card relative overflow-hidden px-4 py-3', className)} data-testid="ticket-state-banner" data-state={action.state} data-tone={action.tone} aria-label="What happens next">
      <span className={cn('absolute inset-y-0 left-0 w-[3px]', RAIL[action.tone])} aria-hidden />
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-[280px]">
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-subtle shrink-0">Next</span>
            <p className={cn('text-[13.5px] font-medium leading-snug break-words min-w-0', HEADLINE[action.tone])} data-testid="ticket-state-headline">{action.headline}</p>
          </div>
          {reason && (
            <p className="mt-1 text-[12px] text-amber-700 flex flex-wrap items-center gap-x-2 gap-y-0.5" data-testid="ticket-state-blockers">
              <span>{reason}</span>
              {action.remedies.map((r) => (
                <RemedyLink key={r.key} action={r} />
              ))}
            </p>
          )}
        </div>
        {!hideButtons && (action.primary || action.secondary.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 shrink-0" data-testid="ticket-state-actions">
            {action.primary && <ActionButton action={action.primary} primary busy={busy} />}
            {action.secondary.map((s) => (
              <ActionButton key={s.key} action={s} busy={busy} />
            ))}
          </div>
        )}
      </div>
      {rowMounted && (
        <>
          {flags > 0 && (
            <button type="button" onClick={() => setFlagsOpen((o) => !o)} aria-expanded={flagsOpen} className="sm:hidden mt-1.5 text-[12px] text-muted hover:text-default inline-flex items-center gap-1" data-testid="ticket-flags-toggle">
              {flagsOpen ? 'Hide flags' : `${flags} flag${flags === 1 ? '' : 's'}`}
            </button>
          )}
          <div ref={rowRef} className={cn('mt-2 flex-wrap items-center gap-x-2 gap-y-1.5', flagsOpen ? 'flex' : 'hidden sm:flex')} data-testid="record-attention">
            {chips.map((c) => (
              <AttentionChip key={c.key} item={c} />
            ))}
            {children}
          </div>
        </>
      )}
    </section>
  );
}
