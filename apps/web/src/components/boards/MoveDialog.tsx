import { useEffect } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check } from 'lucide-react';
import { Avatar, Dialog } from '@/components/ui';
import { useLookups, useLifecycleSettings } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { ticketsApi, qk } from '@/components/tickets/api';
import { ResolveDialog, CommentDialog, changeEndingBody, type ResolveInput } from '@/components/tickets/detail/ActionDialogs';
import { nextActionSettingsOf, statusFor } from '@/components/tickets/detail/nextAction';
import { cn } from '@/lib/utils';
import { laneDot } from './BoardLane';
import type { Refusals } from './useDragDrop';
import type { BoardLane } from './api';

/**
 * The lane picker behind a card's "Move to…": the keyboard and touch path to the same
 * moves a drag performs. Lanes the card may not go to are disabled with the reason.
 */
export function MoveDialog({ open, onClose, title, lanes, currentLane, refusals, onPick }: { open: boolean; onClose: () => void; title: string; lanes: BoardLane[]; currentLane: string | null; refusals: Refusals; onPick: (laneKey: string) => void }) {
  return (
    <Dialog open={open} onClose={onClose} title={title} width="max-w-sm">
      <div className="flex flex-col gap-1" role="listbox" aria-label="Lanes">
        {lanes.map((lane) => {
          const current = lane.key === currentLane;
          const reason = current ? null : refusals[lane.key] ?? 'Not available';
          return (
            <button
              key={lane.key}
              type="button"
              role="option"
              aria-selected={current}
              disabled={!!reason || current}
              title={reason ?? undefined}
              onClick={() => {
                onPick(lane.key);
                onClose();
              }}
              className={cn('flex items-center gap-2.5 w-full rounded-lg border border-default px-3 h-10 text-left text-[13px] transition-colors', current ? 'bg-brand-50 border-brand-200 text-brand-800' : 'hover:bg-surface-2 disabled:opacity-50 disabled:hover:bg-transparent')}
              data-move-lane={lane.key}
            >
              {lane.kind === 'assignee' ? lane.key === 'unassigned' ? <span className="h-5 w-5 rounded-full border border-dashed border-strong shrink-0" aria-hidden /> : <Avatar name={lane.label} size="xs" /> : <span className={cn('h-2.5 w-2.5 rounded-full shrink-0', laneDot(lane))} aria-hidden />}
              <span className="font-medium truncate">{lane.label}</span>
              <span className="tnum text-[11.5px] text-subtle">{lane.count}</span>
              <span className="flex-1" />
              {current ? <Check className="h-3.5 w-3.5 text-brand-600" /> : reason ? <span className="text-[11px] text-subtle truncate max-w-[45%]">{reason}</span> : null}
            </button>
          );
        })}
      </div>
    </Dialog>
  );
}

export type TerminalKind = 'resolve' | 'close' | 'cancel' | 'reopen';
export interface PendingTerminal {
  ticketId: string;
  number: string;
  kind: TerminalKind;
  /** The lane's status when the move came from a drop; absent for the menu's Resolve (the default status). */
  statusId?: string;
  laneLabel?: string;
}

/** The dialog a move into an end state opens, or `reopen` when an ended card is dropped on a working lane (it asks why; the lifecycle setting says whether an answer is required). */
export const terminalKindOf = (category: string | null | undefined, fromCategory?: string | null): TerminalKind | null =>
  category === 'resolved' ? 'resolve' : category === 'closed' ? 'close' : category === 'cancelled' ? 'cancel' : fromCategory && ['resolved', 'closed', 'cancelled'].includes(fromCategory) && (category === 'open' || category === 'new') ? 'reopen' : null;

/**
 * The dialogs a terminal move opens before anything changes: Resolve asks for the
 * resolution code and notes (the record's own `ResolveDialog`, which needs the full
 * ticket, so it is fetched first; the same marks, no preselected code, *Assign to me
 * and resolve* on an unassigned card), Close and Cancel ask for a closure code (marked
 * under `enforcement.close_code_required`) and a comment, Reopen asks why. Cancelling
 * the dialog leaves the card where it was; a refusal snaps it back with the server's
 * message.
 */
export function TerminalDropDialog({ pending, onClose, onDone }: { pending: PendingTerminal | null; onClose: () => void; onDone: (message: string) => void }) {
  const { options, lookups } = useLookups();
  const lifecycle = useLifecycleSettings();
  const user = useAuthStore((s) => s.user);
  const settings = nextActionSettingsOf(lookups?.settings, lifecycle);
  const closureCodes = options('closure_code').map((c) => ({ id: c.id, label: c.label }));
  const needsTicket = pending?.kind === 'resolve';
  const detail = useQuery({ queryKey: qk.detail(pending?.ticketId ?? ''), queryFn: () => ticketsApi.get(pending!.ticketId), enabled: !!pending && needsTicket, staleTime: 15_000 });
  useEffect(() => {
    if (detail.isError && pending) {
      toast.error((detail.error as Error).message || 'Could not load the ticket');
      onClose();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.isError]);
  const run = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      const p = pending!;
      // Assign to me and resolve: the assignment first (no auto-progress: the move follows), then the move.
      if (body.assignToMe && user) await ticketsApi.assign(p.ticketId, { assigneeId: user.id, autoProgress: false });
      const { assignToMe: _assignToMe, ...rest } = body;
      body = rest;
      // A change's ending names its own target status (the lane's, or Implemented when the menu's Resolve has none).
      const statusId = (body.statusId as string | undefined) ?? p.statusId;
      if (statusId) return ticketsApi.status(p.ticketId, { ...body, statusId } as Parameters<typeof ticketsApi.status>[1]);
      if (p.kind === 'resolve') return ticketsApi.resolve(p.ticketId, body);
      if (p.kind === 'close') return ticketsApi.close(p.ticketId, body);
      return ticketsApi.cancel(p.ticketId, body);
    },
    onSuccess: () => {
      const p = pending!;
      onDone(p.kind === 'reopen' ? `${p.number} reopened${p.laneLabel ? ` as ${p.laneLabel}` : ''}` : p.laneLabel ? `${p.number} moved to ${p.laneLabel}` : p.kind === 'resolve' ? `${p.number} resolved` : p.kind === 'close' ? `${p.number} closed` : `${p.number} cancelled`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  if (!pending) return null;
  if (pending.kind === 'resolve') {
    if (!detail.data) return null;
    const t = detail.data;
    // A change ends as Implemented or Failed on the status path with its implementation record (`/resolve` takes no record):
    // the lane's status, or Implemented from the menu's Resolve; the Failed lane opens the Failed form of the dialog.
    if (t.type === 'change') {
      const target = pending.statusId ? t.statuses.find((s) => s.id === pending.statusId) ?? null : statusFor(t.statuses, 'implemented', 'resolved');
      const outcome = target?.key === 'failed' ? 'failed' : 'implemented';
      return <ResolveDialog open ticket={t} settings={settings} outcome={outcome} busy={run.isPending} onClose={onClose} onSubmit={(v: ResolveInput) => (target ? run.mutate({ statusId: target.id, ...changeEndingBody(v), ...(v.assignToMe ? { assignToMe: true } : {}) }) : toast.error('The change has no status to end in'))} />;
    }
    return <ResolveDialog open ticket={t} settings={settings} busy={run.isPending} onClose={onClose} onSubmit={(v: ResolveInput) => run.mutate({ resolutionCodeId: v.resolutionCodeId, resolutionNotes: v.resolutionNotes, ...(v.assignToMe ? { assignToMe: true } : {}) })} />;
  }
  if (pending.kind === 'reopen') {
    return <CommentDialog open title={`Reopen ${pending.number}`} confirmLabel="Reopen" label="Why is this being reopened?" required={lifecycle.reopenCommentRequired} busy={run.isPending} onClose={onClose} onSubmit={(v) => run.mutate({ comment: v.comment })} />;
  }
  if (pending.kind === 'close') {
    return <CommentDialog open title={`Close ${pending.number}`} confirmLabel="Close ticket" label="Closing comment" codes={closureCodes} busy={run.isPending} onClose={onClose} onSubmit={(v) => run.mutate({ closureCodeId: v.codeId, comment: v.comment || null })} />;
  }
  return <CommentDialog open title={`Cancel ${pending.number}`} confirmLabel="Cancel ticket" label="Reason" danger required={lifecycle.cancelCommentRequired} codes={closureCodes} busy={run.isPending} onClose={onClose} onSubmit={(v) => run.mutate({ closureCodeId: v.codeId, comment: v.comment || null })} />;
}
