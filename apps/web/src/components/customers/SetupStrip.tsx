import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { post, type ApiError } from '@/api/client';
import { ChevronDown, ChevronUp, Rocket } from 'lucide-react';
import { Button, ProgressBar } from '@/components/ui';
import { AttentionChip, ATTENTION_TONE } from '@/components/record/RecordAttention';
import { cn } from '@/lib/utils';
import { onboardingChips, stripAction, stripLine, type OnboardingState } from './onboarding';

/**
 * The Setup strip of a customer record (DESIGN.md, *Four page kinds*, the Record row), between the header and the form.
 * On a customer being set up or parked as a prospect: a progress bar over the required items, the headline ("Setting up ·
 * 3 of 6 required items"), the missing items as chips (red required, amber recommended, each a link to its step) and one
 * action (*Continue setup*, *Go live*, *Start onboarding*). On a live customer it collapses to one muted line ("Live · 2
 * recommended items" with *Show*), so two hundred grandfathered records never read as blocked; nothing at all when
 * nothing is missing.
 */
export function SetupStrip({ customerId, state, canManage, className }: { customerId: string; state: OnboardingState | undefined; canManage: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const qc = useQueryClient();
  // Start onboarding is a real transition (Prospect → Onboarding, audited), then the first incomplete step opens.
  const start = useMutation({
    mutationFn: () => post<{ started: boolean }>(`/customers/${customerId}/onboarding/start`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['customers'] });
      toast.success('Onboarding started');
      navigate(`/customers/${customerId}/setup`);
    },
    onError: (e) => toast.error((e as ApiError)?.message ?? 'Request failed'),
  });
  if (!state) return null;
  const chips = onboardingChips(state);
  const line = stripLine(state);
  if (state.live) {
    if (chips.length === 0) return null;
    return (
      <section className={cn('card relative overflow-hidden px-4 py-2', className)} aria-label="Setup" data-testid="setup-strip" data-setup="live">
        <span className={cn('absolute inset-y-0 left-0 w-[3px]', ATTENTION_TONE.info.rail)} aria-hidden />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="text-[12.5px] text-muted" data-testid="setup-line">{line}</span>
          <button type="button" onClick={() => setOpen((v) => !v)} className="text-[12px] text-brand-700 hover:underline inline-flex items-center gap-0.5" data-testid="setup-toggle">
            {open ? 'Hide' : 'Show'} {open ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
          {open && chips.map((c) => <AttentionChip key={c.key} item={c} />)}
        </div>
      </section>
    );
  }
  const action = stripAction(state);
  const worst = chips[0]?.tone ?? 'info';
  return (
    <section className={cn('card relative overflow-hidden px-4 py-3', className)} aria-label="Setup" data-testid="setup-strip" data-setup={state.status}>
      <span className={cn('absolute inset-y-0 left-0 w-[3px]', ATTENTION_TONE[worst].rail)} aria-hidden />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex-1 min-w-[12rem]">
          <div className="flex items-center gap-2 mb-1.5">
            <span className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted">Setup</span>
            <span className="text-[12.5px] text-default font-medium" data-testid="setup-line">{line}</span>
            <span className="text-[12px] text-subtle tabular-nums">{state.pct}%</span>
          </div>
          <ProgressBar pct={state.pct} tone={state.pct >= 100 ? 'good' : 'neutral'} className="max-w-md" />
        </div>
        {action && canManage && (
          <Button size="sm" icon={<Rocket className="h-3.5 w-3.5" />} data-testid="setup-action" variant={action.label === 'Go live' ? 'primary' : 'outline'} loading={start.isPending} onClick={() => (action.label === 'Start onboarding' ? start.mutate() : navigate(`/customers/${customerId}/setup?step=${action.step}`))}>
            {action.label}
          </Button>
        )}
      </div>
      {chips.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5" data-testid="setup-chips">
          {chips.map((c) => <AttentionChip key={c.key} item={c} />)}
        </div>
      )}
    </section>
  );
}
