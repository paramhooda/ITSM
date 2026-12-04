import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronLeft, ChevronRight, Loader2, Search, ShieldCheck, X } from 'lucide-react';
import { get } from '@/api/client';
import { cn } from '@/lib/utils';
import { useLookups, type ConfigOption } from '@/hooks/useLookups';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { Popover } from './ClassificationPicker';
import { itemsOf } from './api';
import { catalogPathOf, type CatalogItem } from './types';

const ROOT = 'ticket_service_area';
const OTHER_MAIN = 'Other requests';

export interface CatalogItemPickerProps {
  /** The chosen item (the row the list routes return), or null for a free-form request. */
  value: CatalogItem | null;
  onChange: (item: CatalogItem | null) => void;
  /** True for a customer user: the list is fenced to what the portal offers (`portal=true`). */
  portal?: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Characters typed before the search runs; shorter text browses the list by main instead. */
  minChars?: number;
  className?: string;
  id?: string;
  'data-testid'?: string;
}

/** The list route's parameters for one view: the portal fence only when it applies (staff browse the internal items too), active rows only, then a search or one main. */
const listParams = (portal: boolean, more: Record<string, string>) => ({ ...(portal ? { portal: 'true' } : {}), active: 'true', ...more });

const fetchItems = (params: Record<string, string>) => get<unknown>('/catalog/items', params).then((d) => itemsOf<CatalogItem>(d));

/** Items grouped Main → Sub in the order they arrive (the catalog's sort order); items without a classification fall under "Other requests". */
export function groupCatalog(items: CatalogItem[]): { main: string; subs: { sub: string; items: CatalogItem[] }[]; count: number }[] {
  const mains = new Map<string, Map<string, CatalogItem[]>>();
  for (const i of items) {
    const main = i.rootLabel ?? (i.ticketCategoryPath?.length === 1 ? i.ticketCategoryPath[0] : null) ?? OTHER_MAIN;
    const sub = i.rootLabel ? i.ticketCategoryLabel ?? '' : '';
    const subs = mains.get(main) ?? new Map<string, CatalogItem[]>();
    subs.set(sub, [...(subs.get(sub) ?? []), i]);
    mains.set(main, subs);
  }
  return [...mains].map(([main, subs]) => ({ main, subs: [...subs].map(([sub, list]) => ({ sub, items: list })), count: [...subs.values()].reduce((n, l) => n + l.length, 0) }));
}

/** The chip line under a row or a trigger: class and approval. */
function ItemTags({ item, className }: { item: CatalogItem; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-[11px] text-subtle whitespace-nowrap', className)}>
      {item.fulfilmentClassLabel && <span>{item.fulfilmentClassLabel}</span>}
      {item.approvalWorkflowId && (
        <span className="inline-flex items-center gap-0.5 text-purple-700" title={`Approval: ${item.approvalWorkflowName ?? 'required'}`}>
          <ShieldCheck className="h-3 w-3" aria-hidden /> Approval
        </span>
      )}
    </span>
  );
}

function ItemRow({ item, active, selected, showPath, onClick, onHover }: { item: CatalogItem; active: boolean; selected: boolean; showPath: boolean; onClick: () => void; onHover: () => void }) {
  const path = catalogPathOf(item);
  return (
    <button type="button" role="option" aria-selected={selected || active} data-item={item.id} onClick={onClick} onMouseEnter={onHover} className={cn('w-full text-left px-2 py-1.5 flex items-center gap-2 rounded-md outline-none hover:bg-surface-2 focus:bg-surface-2', (active || selected) && 'bg-surface-2')}>
      <div className="min-w-0 flex-1">
        <div className={cn('text-[13px] truncate', selected && 'font-medium')}>{item.name}</div>
        {showPath && path && <div className="text-[11.5px] text-muted truncate">{path}</div>}
      </div>
      <ItemTags item={item} className="hidden sm:inline-flex" />
      {selected && <span className="text-[10.5px] uppercase tracking-wide text-brand-600 shrink-0">chosen</span>}
    </button>
  );
}

interface PanelProps {
  portal: boolean;
  minChars: number;
  value: CatalogItem | null;
  onPick: (item: CatalogItem) => void;
  onClose: () => void;
  narrow: boolean;
}

/**
 * The popover's content: a search box first, then either the hits grouped by main (two or more characters typed) or
 * the browse columns Main → items of that main grouped by sub (nothing typed). Both read `/catalog/items` with the
 * viewer's fence, so a customer user never sees a hidden item.
 */
function PickerPanel({ portal, minChars, value, onPick, onClose, narrow }: PanelProps) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [mainId, setMainId] = useState<string | null>(value?.rootId ?? null);
  // True while the main was opened by the panel itself (the first main, or the next one while that is empty), not tapped by the person.
  const [autoMain, setAutoMain] = useState(!value?.rootId);
  const [depth, setDepth] = useState<0 | 1>(value?.rootId ? 1 : 0);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { options } = useLookups();
  const mains = options(ROOT, { ticketType: 'request' });
  const searching = debounced.length >= minChars;

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(q.trim()), 200);
    return () => window.clearTimeout(t);
  }, [q]);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  // The first main opens by itself on a wide screen; a phone shows the mains until one is tapped.
  useEffect(() => {
    if (!mainId && mains.length && !narrow) {
      setMainId(mains[0].id);
      setAutoMain(true);
    }
  }, [mains, mainId, narrow]);

  const hits = useQuery({ queryKey: ['catalog', 'picker', 'search', portal, debounced], queryFn: () => fetchItems(listParams(portal, { q: debounced })), enabled: searching, staleTime: 30_000, retry: false });
  const browse = useQuery({ queryKey: ['catalog', 'picker', 'main', portal, mainId], queryFn: () => fetchItems(listParams(portal, { rootId: mainId! })), enabled: !searching && !!mainId, staleTime: 5 * 60_000, retry: false });

  // A main the panel opened by itself may hold no request types (a service area that only takes incidents); move on to the next one so the first view is never empty.
  useEffect(() => {
    if (!autoMain || searching || !mainId || !browse.isSuccess || browse.data.length > 0) return;
    const at = mains.findIndex((m) => m.id === mainId);
    const next = mains[at + 1];
    if (next) setMainId(next.id);
  }, [autoMain, searching, mainId, browse.isSuccess, browse.data, mains]);
  const groups = useMemo(() => groupCatalog(searching ? hits.data ?? [] : browse.data ?? []), [searching, hits.data, browse.data]);
  const flat = useMemo(() => groups.flatMap((g) => g.subs.flatMap((s) => s.items)), [groups]);
  useEffect(() => setActive(0), [debounced, mainId]);
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-item="${flat[active]?.id ?? ''}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active, flat]);

  const main = (id: string | null): ConfigOption | undefined => mains.find((m) => m.id === id);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, Math.max(flat.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter') {
      if (flat[active]) {
        e.preventDefault();
        onPick(flat[active]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  const loading = searching ? hits.isLoading : !!mainId && browse.isLoading;
  const error = searching ? hits.isError : browse.isError;
  const showPath = searching || narrow;
  const list: ReactNode = (
    <div ref={listRef} role="listbox" aria-label={searching ? 'Matching request types' : 'Request types'} className="rounded-md border border-default bg-surface overflow-y-auto py-1 min-h-[80px] flex-1" data-testid="catalog-picker-items" style={{ maxHeight: 340 }}>
      {loading && <div className="px-2 py-2 text-[12.5px] text-subtle inline-flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</div>}
      {error && <div className="px-2 py-2 text-[12.5px] text-muted">The catalog could not be read. Try again.</div>}
      {!loading && !error && flat.length === 0 && (
        <div className="px-2 py-2 text-[12.5px] text-subtle">{searching ? `Nothing matches "${debounced}". Try another word, or browse the mains with the box empty.` : mainId ? 'No request types under this main' : 'Pick a main on the left'}</div>
      )}
      {!loading &&
        groups.map((g) => (
          <div key={g.main} className="px-1 pb-1">
            {searching && <div className="px-1 pt-1.5 pb-0.5 text-[11px] uppercase tracking-wide text-subtle font-medium">{g.main}</div>}
            {g.subs.map((s) => (
              <div key={s.sub || '_'}>
                {!searching && s.sub && <div className="px-1 pt-1.5 pb-0.5 text-[11px] uppercase tracking-wide text-subtle font-medium">{s.sub}</div>}
                {s.items.map((i) => (
                  <ItemRow key={i.id} item={i} active={flat[active]?.id === i.id} selected={value?.id === i.id} showPath={showPath} onClick={() => onPick(i)} onHover={() => setActive(flat.indexOf(i))} />
                ))}
              </div>
            ))}
          </div>
        ))}
    </div>
  );

  return (
    <div className="flex flex-col gap-2 min-h-0" onKeyDown={onKey} data-testid="catalog-picker-panel">
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-subtle" aria-hidden />
        <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search request types by name or path…" aria-label="Search request types" className="input pl-8 h-8 py-0 text-[13px]" data-testid="catalog-picker-search" />
        {(hits.isFetching || browse.isFetching) && <Loader2 className="absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 animate-spin text-subtle" />}
      </div>
      {q.trim().length > 0 && q.trim().length < minChars && <div className="text-[11.5px] text-subtle px-1">Type {minChars} characters or more to search; the list below browses by main.</div>}
      {searching ? (
        list
      ) : (
        <div className={cn('grid gap-2 min-h-0', narrow ? 'grid-cols-1' : 'grid-cols-[220px_1fr]')}>
          {(!narrow || depth === 0) && (
            <div className="min-w-0 flex flex-col gap-1" data-testid="catalog-picker-mains">
              <div className="text-[11px] uppercase tracking-wide text-subtle font-medium px-1">Main</div>
              <div role="listbox" aria-label="Main" className="rounded-md border border-default bg-surface overflow-y-auto py-1 min-h-[80px]" style={{ maxHeight: 340 }}>
                {mains.length === 0 && <div className="px-2 py-2 text-[12.5px] text-subtle">No service areas take requests</div>}
                {mains.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={m.id === mainId}
                    data-main={m.id}
                    onClick={() => {
                      setMainId(m.id);
                      setAutoMain(false);
                      setDepth(1);
                    }}
                    className={cn('w-full text-left px-2 py-1.5 flex items-center gap-2 hover:bg-surface-2 focus:bg-surface-2 outline-none', m.id === mainId && 'bg-surface-2')}
                  >
                    <span className="text-[13px] truncate flex-1">{m.label}</span>
                    <ChevronRight className="h-3.5 w-3.5 text-subtle shrink-0" aria-hidden />
                  </button>
                ))}
              </div>
            </div>
          )}
          {(!narrow || depth === 1) && (
            <div className="min-w-0 flex flex-col gap-1">
              <div className="flex items-center gap-1 px-1 text-[11px] uppercase tracking-wide text-subtle font-medium min-h-[16px]">
                {narrow && (
                  <button type="button" onClick={() => setDepth(0)} className="inline-flex items-center gap-0.5 text-subtle hover:text-default normal-case tracking-normal mr-1" aria-label="Back to mains">
                    <ChevronLeft className="h-3.5 w-3.5" /> Mains
                  </button>
                )}
                <span className="truncate">{main(mainId)?.label ?? 'Request types'}</span>
              </div>
              {list}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Picks a request type from the service request catalog: a trigger that shows the chosen item with its Main › Sub
 * path, class and approval, and a popover with a search box first (hits grouped by main, two characters or more)
 * and the whole catalog browsable by main while the box is empty. Used by the staff New ticket form in place of a
 * flat select over five hundred items; the portal has its own browsing page. Test ids: `catalog-picker`,
 * `catalog-picker-trigger`, `catalog-picker-search`, `catalog-picker-mains` (`button[data-main]`),
 * `catalog-picker-items` (`button[data-item]`).
 */
export function CatalogItemPicker({ value, onChange, portal = false, disabled, placeholder = 'Free-form request — or pick a request type', minChars = 2, className, id, ...rest }: CatalogItemPickerProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const narrow = useMediaQuery('(max-width: 639px)');
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const pick = (item: CatalogItem) => {
    onChange(item);
    close();
  };
  const path = catalogPathOf(value);
  return (
    <div ref={anchor} className={cn('relative min-w-0', className)} data-testid={rest['data-testid'] ?? 'catalog-picker'}>
      <div className={cn('input flex items-center gap-1 pr-1 cursor-pointer h-auto min-h-[34px] py-1 leading-5', disabled && 'opacity-60 cursor-not-allowed')}>
        <button
          id={id}
          ref={trigger}
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpen(true);
            }
          }}
          className="flex-1 min-w-0 text-left flex items-center gap-2 outline-none"
          data-testid="catalog-picker-trigger"
        >
          {value ? (
            <span className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-2 text-[13px]">
              <span className="truncate">{value.name}</span>
              {path && <span className="text-[11.5px] text-muted truncate">{path}</span>}
            </span>
          ) : (
            <span className="text-subtle truncate">{placeholder}</span>
          )}
        </button>
        {value && !disabled && (
          <button type="button" aria-label="Clear request type" className="h-6 w-6 rounded-md inline-flex items-center justify-center text-subtle hover:text-default hover:bg-surface-2 shrink-0" onClick={() => onChange(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="h-3.5 w-3.5 text-subtle shrink-0 mr-1" aria-hidden />
      </div>
      <Popover open={open} anchor={anchor} onClose={() => setOpen(false)} wide>
        <PickerPanel portal={portal} minChars={minChars} value={value} onPick={pick} onClose={close} narrow={narrow} />
      </Popover>
    </div>
  );
}
