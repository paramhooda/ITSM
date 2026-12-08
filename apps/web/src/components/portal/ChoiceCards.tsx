import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface ChoiceCardOption {
  value: string;
  label: string;
  hint?: string | null;
}

/**
 * Three (or so) radio cards in plain words, for *Who is affected?* and *How urgent is
 * it?* on the portal issue form: one row at `sm` and above (the `Segmented` look, every
 * card the same width), stacked on a phone, every target at least 44 px tall. Nothing is
 * preselected: the requester says it, the matrix derives the priority. A real radio
 * group for the keyboard and the screen reader; `data-value` on each card for tests.
 */
export function ChoiceCards({ options, value, onChange, name, disabled, className, 'data-testid': testId }: { options: ChoiceCardOption[]; value: string; onChange: (value: string) => void; name: string; disabled?: boolean; className?: string; 'data-testid'?: string }) {
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || !options.length) return;
    const idx = Math.max(0, options.findIndex((o) => o.value === value));
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % options.length;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + options.length) % options.length;
    if (next === null) return;
    e.preventDefault();
    onChange(options[next]!.value);
    (e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role=radio]')[next] ?? null)?.focus();
  };
  return (
    <div role="radiogroup" aria-label={name} data-testid={testId} onKeyDown={onKey} className={cn('grid grid-cols-1 sm:grid-flow-col sm:auto-cols-fr gap-2', className)}>
      {options.map((o, i) => {
        const checked = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={checked}
            data-value={o.value}
            disabled={disabled}
            // The first card (or the chosen one) is the tab stop; the arrows move inside the group.
            tabIndex={checked || (!value && i === 0) ? 0 : -1}
            onClick={() => onChange(o.value)}
            className={cn(
              'min-h-[44px] text-left rounded-lg border px-3 py-2 transition-colors flex items-start gap-2 disabled:opacity-60',
              checked ? 'border-brand-500 bg-brand-50 ring-2 ring-brand-500/20' : 'border-default bg-surface hover:border-brand-300',
            )}
          >
            <span className={cn('mt-0.5 h-4 w-4 shrink-0 rounded-full border flex items-center justify-center', checked ? 'border-brand-600 bg-brand-600 text-white' : 'border-strong bg-surface')} aria-hidden>
              {checked && <Check className="h-3 w-3" />}
            </span>
            <span className="min-w-0">
              <span className="block text-[13px] font-medium leading-5">{o.label}</span>
              {o.hint && <span className="block text-[11.5px] text-muted leading-4">{o.hint}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}
