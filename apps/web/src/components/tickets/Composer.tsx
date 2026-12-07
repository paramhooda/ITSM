import { useState, useRef, useEffect, useImperativeHandle, type DragEvent, type Ref } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Lock, MessageSquare, Paperclip, Send, Sparkles, ChevronDown, BookOpen, X, PauseCircle, Play } from 'lucide-react';
import { Button, Textarea, Input, Kbd } from '@/components/ui';
import { Menu } from '@/components/Menu';
import { cn } from '@/lib/utils';
import type { KnowledgeResult, Tone } from '@/components/ai/api';
import { FileChips, pastedFiles } from '@/components/attachments/FilePicker';
import { addFiles } from '@/components/attachments/upload';
import type { CommentBody } from './api';

export type ComposerKind = 'comment' | 'work_note';
/** The composer's mode in the words of the page ("the composer opens on Work note"). */
export type ComposerMode = 'reply' | 'note';

/**
 * The move a reply asks for after it is posted. A wait (`then` as the API's `addComment` takes it: the reply becomes
 * the reason) or, with `resume`, the type's working status: the API's `then` only enters a wait, so the page posts the
 * reply and then the status move itself.
 */
export type ComposerThen = NonNullable<CommentBody['then']> & { resume?: boolean };

export interface ComposerInput {
  kind: ComposerKind;
  body: string;
  minutesSpent?: number | null;
  /** Files chosen with the note; the caller uploads them (a reply's files follow its visibility). */
  files: File[];
  /** Reply and wait / Reply and resume; absent on a plain reply or a work note. */
  then?: ComposerThen | null;
}

/** One entry of the Reply ▾ split, in the state-keyed vocabulary the page computes (`waitChoicesFor`). */
export interface WaitChoice {
  key: 'reply' | 'wait' | 'resume';
  label: string;
  statusId?: string;
  resume?: boolean;
}

/** What the page can ask the composer to do: focus the textarea, on a given mode. */
export interface ComposerHandle {
  focus: (mode?: ComposerMode) => void;
}

const DEFAULT_HINTS: Record<ComposerKind, string> = { comment: 'Visible to the customer', work_note: 'Internal only' };
const TONES: { value: Tone; label: string }[] = [
  { value: 'neutral', label: 'Neutral' },
  { value: 'formal', label: 'Formal' },
  { value: 'friendly', label: 'Friendly' },
  { value: 'apologetic', label: 'Apologetic' },
];
const kindOf = (mode: ComposerMode): ComposerKind => (mode === 'reply' ? 'comment' : 'work_note');

/** Grady helpers the page may hand the composer (staff only): a drafted reply in a tone, matching knowledge articles. */
export interface ComposerAi {
  draft?: (tone: Tone) => Promise<{ draft: string; aiGenerated: boolean }>;
  knowledge?: () => Promise<KnowledgeResult>;
}

/**
 * Reply / work-note composer with minutes-spent, attachments (button, drop or paste) and Ctrl+Enter submit. A note
 * needs text or at least one file.
 *
 * The primary is a split when `waitChoices` names more than a plain reply: *Reply* / *Reply and wait for the customer*
 * on a working ticket, *Reply (keep waiting)* / *Reply and resume* on a waiting one (the page keys the words to the
 * ticket's state; a plain reply sends no `then`). A work note offers *Note and wait…* when `onNoteAndWait` is given
 * (the page opens the PendingDialog with the note as the reason). The mode follows `defaultMode` from the page (Work
 * note unless the next action is a reply) and re-follows it when the state changes while nothing is typed; nothing is
 * remembered per user. `handle` lets the banner's Nudge focus the textarea on Reply.
 */
export function Composer({ onSubmit, canComment, canWorkNote, canTime, canAttach = true, submitting, placeholder, defaultKind, defaultMode, hints, ai, waitChoices, onNoteAndWait, handle }: { onSubmit: (input: ComposerInput) => Promise<unknown> | void; canComment: boolean; canWorkNote: boolean; canTime?: boolean; canAttach?: boolean; submitting?: boolean; placeholder?: string; /** The portal's spelling of the default; `defaultMode` wins when both are given. */ defaultKind?: ComposerKind; /** The mode the page wants open, by the ticket's state. */ defaultMode?: ComposerMode; /** Audience line per kind, e.g. "Sent to the service desk" on the portal. */ hints?: Partial<Record<ComposerKind, string>>; ai?: ComposerAi; /** The Reply split's vocabulary; a single plain entry (or none) renders one button. */ waitChoices?: WaitChoice[]; /** "Note and wait for a supplier…": hands the note to the page, which opens the wait dialog with it. */ onNoteAndWait?: (body: string) => void; handle?: Ref<ComposerHandle> }) {
  const wanted: ComposerKind = defaultMode ? kindOf(defaultMode) : (defaultKind ?? 'comment');
  const [kind, setKind] = useState<ComposerKind>(canComment ? wanted : 'work_note');
  const [body, setBody] = useState('');
  const [minutes, setMinutes] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [drafting, setDrafting] = useState(false);
  const [drafted, setDrafted] = useState<{ aiGenerated: boolean } | null>(null);
  const [kb, setKb] = useState<{ loading: boolean; result: KnowledgeResult | null } | null>(null);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  useEffect(() => {
    if (!canComment && canWorkNote) setKind('work_note');
  }, [canComment, canWorkNote]);
  // The state changed under the composer (a wait entered, a reply needed): follow the page's default unless a draft is being typed.
  useEffect(() => {
    if (canComment && !bodyRef.current.trim()) setKind(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, canComment]);
  useImperativeHandle(handle, () => ({
    focus: (mode) => {
      if (mode && (mode === 'note' ? canWorkNote : canComment)) setKind(kindOf(mode));
      // After the mode change renders; the textarea stays mounted either way.
      window.setTimeout(() => ref.current?.focus(), 0);
    },
  }), [canComment, canWorkNote]);
  if (!canComment && !canWorkNote) return null;

  const draftReply = async (tone: Tone) => {
    if (!ai?.draft || drafting) return;
    setDrafting(true);
    try {
      const r = await ai.draft(tone);
      setBody(r.draft);
      setDrafted({ aiGenerated: r.aiGenerated });
      ref.current?.focus();
    } catch (err) {
      toast.error((err as Error).message || 'Could not draft a reply');
    } finally {
      setDrafting(false);
    }
  };
  const suggestKnowledge = async () => {
    if (!ai?.knowledge) return;
    if (kb && !kb.loading) return setKb(null);
    setKb({ loading: true, result: null });
    try {
      setKb({ loading: false, result: await ai.knowledge() });
    } catch (err) {
      setKb(null);
      toast.error((err as Error).message || 'Could not look up knowledge');
    }
  };
  const insertArticle = (a: KnowledgeResult['items'][number]) => {
    const line = `${a.title}: ${window.location.origin}${a.link}`;
    setBody((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')}\n\n${line}` : line));
    ref.current?.focus();
  };

  const hint = { ...DEFAULT_HINTS, ...hints }[kind];
  const ready = (body.trim().length > 0 || files.length > 0) && !submitting;
  const attach = (incoming: FileList | File[] | null | undefined) => {
    // Snapshot first: a FileList is live, and the input is cleared right after the change event.
    const picked = incoming ? Array.from(incoming) : [];
    if (canAttach && picked.length) setFiles((cur) => addFiles(cur, picked));
  };

  async function submit(then?: ComposerThen | null) {
    if (!ready) return;
    try {
      await onSubmit({ kind, body: body.trim(), minutesSpent: minutes ? Number(minutes) : null, files, then: kind === 'comment' ? then ?? null : null });
    } catch {
      return; // the caller reports the error; keep the draft so it can be retried
    }
    setBody('');
    setMinutes('');
    setFiles([]);
    setDrafted(null);
    setKb(null);
    ref.current?.focus();
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    e.preventDefault();
    setDragging(false);
    attach(e.dataTransfer.files);
  };

  // The split: the first choice is the button, the others the menu. Only the reply has a vocabulary; a note's one extra is Note and wait….
  const choices = kind === 'comment' ? (waitChoices?.length ? waitChoices : [{ key: 'reply', label: 'Reply' } as WaitChoice]) : [];
  const first = choices[0];
  const rest = choices.slice(1);
  const thenOf = (c: WaitChoice): ComposerThen | null => (c.statusId ? { statusId: c.statusId, resume: c.resume } : null);
  const primaryLabel = kind === 'comment' ? first?.label ?? 'Reply' : 'Add note';
  const noteMenu = kind === 'work_note' && onNoteAndWait ? [{ label: 'Note and wait for a supplier…', icon: <PauseCircle className="h-4 w-4" />, onClick: () => onNoteAndWait(body.trim()) }] : [];
  const menuItems = kind === 'comment' ? rest.map((c) => ({ label: c.label, icon: c.resume ? <Play className="h-4 w-4" /> : <PauseCircle className="h-4 w-4" />, onClick: () => void submit(thenOf(c)) })) : noteMenu;

  return (
    <div
      className={cn('relative rounded-lg border', kind === 'work_note' ? 'border-amber-300/70' : 'border-default', dragging && 'ring-2 ring-brand-500/40')}
      onDragOver={(e) => {
        if (!canAttach) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      data-testid="composer"
      data-mode={kind === 'comment' ? 'reply' : 'note'}
    >
      <div className="flex items-center gap-1 px-2 pt-2">
        {canComment && (
          <button type="button" onClick={() => setKind('comment')} aria-pressed={kind === 'comment'} className={cn('inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12.5px] font-medium', kind === 'comment' ? 'bg-brand-600/10 text-brand-700' : 'text-muted hover:bg-surface-2')} data-testid="composer-reply-tab">
            <MessageSquare className="h-3.5 w-3.5" /> Reply
          </button>
        )}
        {canWorkNote && (
          <button type="button" onClick={() => setKind('work_note')} aria-pressed={kind === 'work_note'} className={cn('inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12.5px] font-medium', kind === 'work_note' ? 'bg-amber-100 text-amber-800' : 'text-muted hover:bg-surface-2')} data-testid="composer-note-tab">
            <Lock className="h-3.5 w-3.5" /> Work note
          </button>
        )}
        <span className="ml-auto text-[11px] text-subtle pr-1">{hint}</span>
      </div>
      <div className="p-2">
        <Textarea
          ref={ref}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={placeholder ?? (kind === 'comment' ? 'Write a reply to the customer…' : 'Add an internal work note…')}
          className={cn('min-h-[72px] border-0 bg-transparent px-1 focus:shadow-none', kind === 'work_note' && 'bg-amber-50/40')}
          data-testid="composer-body"
          onPaste={(e) => {
            const fs = pastedFiles(e);
            if (fs.length && canAttach) {
              e.preventDefault();
              attach(fs);
            }
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              void submit(first ? thenOf(first) : null);
            }
          }}
        />
        {drafted && body.trim() && (
          <div className="px-1 pb-1 text-[11.5px] text-subtle inline-flex items-center gap-1"><Sparkles className="h-3 w-3" /> {drafted.aiGenerated ? 'Drafted by Grady from the ticket and its notes. Read it before sending.' : 'Template reply (the AI provider is not configured). Read it before sending.'}</div>
        )}
        {kb && (
          <div className="mx-1 mb-1 rounded-md border border-default bg-surface-2 p-2 text-[12.5px]">
            <div className="flex items-center gap-2 mb-1">
              <span className="font-medium inline-flex items-center gap-1"><BookOpen className="h-3.5 w-3.5" /> Knowledge that may help</span>
              {kb.loading && <span className="text-subtle">looking…</span>}
              <button type="button" className="ml-auto text-subtle hover:text-default" aria-label="Close" onClick={() => setKb(null)}><X className="h-3.5 w-3.5" /></button>
            </div>
            {kb.result && kb.result.items.length === 0 && <div className="text-muted">No published article matches this ticket.</div>}
            {kb.result && kb.result.items.length > 0 && (
              <ul className="flex flex-col divide-y divide-[var(--border)]">
                {kb.result.items.slice(0, 5).map((a) => (
                  <li key={a.id} className="flex items-center gap-2 py-1">
                    <div className="min-w-0 flex-1">
                      <Link to={a.link} className="font-medium text-brand-700 hover:underline" target="_blank" rel="noreferrer">{a.number} {a.title}</Link>
                      <div className="text-subtle truncate">{a.reason}</div>
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => insertArticle(a)}>Insert link</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {(ai?.draft || ai?.knowledge) && (
          <div className="flex flex-wrap items-center gap-1 px-1 pb-1">
            {ai.draft && kind === 'comment' && (
              <Menu align="left" trigger={<Button size="sm" variant="ghost" className="px-2 h-7" icon={<Sparkles className="h-3.5 w-3.5" />} loading={drafting} disabled={submitting} title="Let Grady draft the reply from the ticket and its notes">Draft reply <ChevronDown className="h-3 w-3" /></Button>} items={TONES.map((t) => ({ label: `${t.label} tone`, onClick: () => void draftReply(t.value) }))} />
            )}
            {ai.knowledge && (
              <Button size="sm" variant="ghost" className="px-2 h-7" icon={<BookOpen className="h-3.5 w-3.5" />} loading={!!kb?.loading} disabled={submitting} onClick={() => void suggestKnowledge()} title="Knowledge articles that match this ticket">Suggest knowledge</Button>
            )}
          </div>
        )}
        {files.length > 0 && (
          <div className="px-1 pb-1 flex flex-col gap-1">
            <FileChips files={files} disabled={submitting} onRemove={(i) => setFiles((cur) => cur.filter((_, j) => j !== i))} />
            <span className="text-[11px] text-subtle">{files.length === 1 ? '1 file' : `${files.length} files`} · {hint.toLowerCase()}</span>
          </div>
        )}
        <div className="flex items-center gap-2 mt-1">
          {canAttach && (
            <>
              <Button size="sm" variant="ghost" className="px-2" icon={<Paperclip className="h-3.5 w-3.5" />} onClick={() => fileRef.current?.click()} disabled={submitting} title="Attach files (or drop them here, or paste a screenshot)" aria-label="Attach files">
                <span className="hidden sm:inline">Attach</span>
              </Button>
              <input ref={fileRef} type="file" multiple className="hidden" onChange={(e) => { attach(e.target.files); e.target.value = ''; }} />
            </>
          )}
          {canTime && (
            <div className="flex items-center gap-1 text-[12px] text-muted">
              <Input type="number" min={1} value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder="min" className="w-20 h-7 py-0 text-[12.5px]" title="Minutes spent (creates a time entry)" />
              <span>min</span>
            </div>
          )}
          <span className="ml-auto text-[11px] text-subtle hidden sm:inline">
            <Kbd>Ctrl</Kbd> + <Kbd>Enter</Kbd>
          </span>
          <span className="inline-flex items-stretch">
            <Button size="sm" onClick={() => void submit(first ? thenOf(first) : null)} loading={submitting} disabled={!ready} icon={<Send className="h-3.5 w-3.5" />} variant={kind === 'work_note' ? 'outline' : 'primary'} className={cn(menuItems.length > 0 && 'rounded-r-none')} data-testid="composer-submit">
              {primaryLabel}
            </Button>
            {menuItems.length > 0 && (
              <Menu
                align="right"
                trigger={
                  <Button size="sm" variant={kind === 'work_note' ? 'outline' : 'primary'} disabled={!ready || submitting} className="rounded-l-none border-l border-white/20 px-1.5" aria-label={kind === 'comment' ? 'Reply and…' : 'Note and…'} data-testid="composer-split">
                    <ChevronDown className="h-3.5 w-3.5" />
                  </Button>
                }
                items={menuItems}
              />
            )}
          </span>
        </div>
      </div>
      {dragging && canAttach && <div className="absolute inset-0 rounded-lg bg-brand-500/5 flex items-center justify-center text-[13px] text-brand-700 pointer-events-none">Drop to attach</div>}
    </div>
  );
}
