import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Loader2, Search, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useLookups, useOptionChildren, useOptionSearch, hitToOption, rememberOptions, type ConfigOption, type OptionSearchHit } from '@/hooks/useLookups';
import { ancestorsOf, attributeHint, joinPath, pathLabel, PATH_SEP, UNCATEGORISED_LABEL } from '@/lib/optionPath';
import { useMediaQuery } from '@/hooks/useMediaQuery';

/**
 * How deep a form goes: `category` stops at root › category (a request: the catalog item is the leaf), `leaf` offers
 * the leaf column and expects it (incidents and changes), `leaf-optional` offers it and puts "category only" first
 * (a problem manager is not forced to pick a symptom). Every mode still lets a category stand alone, so a category
 * without leaves is never a dead end.
 */
export type ClassificationLevels = 'category' | 'leaf' | 'leaf-optional';

export interface ClassificationValue {
  /** A `ticket_category` id, or a `ticket_service_area` id when `allowRoot` is set (a scope line or a filter naming a whole area). */
  categoryId: string | null;
  subcategoryId: string | null;
}

export interface ClassificationNodes {
  root: ConfigOption | null;
  category: ConfigOption | null;
  subcategory: ConfigOption | null;
}

type TreeType = 'ticket_service_area' | 'ticket_category' | 'ticket_subcategory';
const ROOT: TreeType = 'ticket_service_area';
const CATEGORY: TreeType = 'ticket_category';
const LEAF: TreeType = 'ticket_subcategory';
/** The uncategorised group: categories without a root, shown as one virtual area. */
const LOOSE = '__uncategorised__';

const TYPE_WORD: Record<string, string> = { ticket_service_area: 'area', ticket_category: 'category', ticket_subcategory: 'type' };

const leafWord = (ticketType?: string) => (ticketType === 'change' ? 'Activity' : ticketType === 'request' ? 'Item' : 'Type');
/** "activities", "items", "types": the leaf word in the plural for the search placeholder and the empty column. */
const leafWords = (word: string) => (word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`);

const asOption = (r: OptionSearchHit | ConfigOption): ConfigOption => ('pausesSla' in r ? (r as ConfigOption) : hitToOption(r as OptionSearchHit));

/** The parent of a search hit from its path when lookups do not hold it yet: the right id, label, type and grandparent, nothing borrowed from the hit. */
const parentFromPath = (h: OptionSearchHit, byId: (id?: string | null) => ConfigOption | undefined): ConfigOption | null => {
  const p = h.path[h.path.length - 1];
  if (!p) return null;
  const known = byId(p.id);
  if (known) return known;
  const grand = h.path[h.path.length - 2];
  return { id: p.id, type: h.type === LEAF ? CATEGORY : ROOT, key: '', label: p.label, parentId: grand?.id ?? null, domain: h.domain, pausesSla: false, sortOrder: 0, isDefault: false, isSystem: false, isActive: true, appliesTo: [], metadata: {}, path: h.path.slice(0, -1), pathLabel: h.path.map((x) => x.label).join(PATH_SEP) };
};

/** Resolves a value's nodes through lookups and the session cache (a leaf id is fetched once and lands on a re-render). */
export function useClassificationNodes(value: ClassificationValue): ClassificationNodes {
  const { byId } = useLookups();
  const category = value.categoryId ? byId(value.categoryId) ?? null : null;
  const subcategory = value.subcategoryId ? byId(value.subcategoryId) ?? null : null;
  const root = category ? (category.type === ROOT ? category : ancestorsOf(category, byId)[0] ?? null) : subcategory ? ancestorsOf(subcategory, byId)[0] ?? null : null;
  return { root, category: category && category.type === ROOT ? null : category, subcategory };
}

/** "Network › Firewall Incident › Firewall Down" as segments, the separators muted; `…` while a segment is still loading. */
/** The path as inline segments: a long path wraps like a sentence when the field is narrow (the trigger grows with it); the full path sits in the title. */
export function ClassificationPath({ value, className, empty = '—' }: { value: ClassificationValue; className?: string; empty?: ReactNode }) {
  const { byId } = useLookups();
  const leaf = value.subcategoryId ? byId(value.subcategoryId) : undefined;
  const cat = value.categoryId ? byId(value.categoryId) : undefined;
  const target = leaf ?? cat;
  if (!value.categoryId && !value.subcategoryId) return <span className={cn('text-subtle', className)}>{empty}</span>;
  if (!target) return <span className={cn('text-subtle', className)}>…</span>;
  const full = pathLabel(target, byId);
  const parts = full.split(PATH_SEP);
  return (
    // Inline flow, not flex: a long path wraps like a sentence ("Managed Hosting › Server / Infrastructure Incident › Other") and never splits a segment per word.
    <span className={cn('min-w-0 break-words', className)} title={full}>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && <span className="text-subtle" aria-hidden>{' › '}</span>}
          <span className={i === parts.length - 1 ? 'text-default' : 'text-muted'}>{p}</span>
        </span>
      ))}
    </span>
  );
}

/** The path the record carries, printed like `ClassificationPath` (segments, the last one dark) without resolving anything. */
function GivenPath({ path }: { path: string }) {
  const parts = path.split(PATH_SEP);
  return (
    <span className="min-w-0 break-words text-[13px]" title={path}>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && <span className="text-subtle" aria-hidden>{' › '}</span>}
          <span className={i === parts.length - 1 ? 'text-default' : 'text-muted'}>{p}</span>
        </span>
      ))}
    </span>
  );
}

// ---------------------------------------------------------------- positioning (a portal under the trigger)

interface Placement { top?: number; bottom?: number; left: number; width: number; maxHeight: number }

function usePlacement(open: boolean, anchor: React.RefObject<HTMLElement | null>, wide: boolean) {
  const [place, setPlace] = useState<Placement | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const compute = () => {
      const el = anchor.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 8;
      const width = Math.min(Math.max(r.width, wide ? 680 : 360), vw - margin * 2);
      const left = Math.min(Math.max(r.left, margin), vw - width - margin);
      const below = vh - r.bottom - margin;
      const above = r.top - margin;
      const wanted = 420;
      if (below >= wanted || below >= above) setPlace({ top: r.bottom + 4, left, width, maxHeight: Math.max(220, Math.min(wanted + 60, below - 4)) });
      else setPlace({ bottom: vh - r.top + 4, left, width, maxHeight: Math.max(220, Math.min(wanted + 60, above - 4)) });
    };
    compute();
    window.addEventListener('resize', compute);
    window.addEventListener('scroll', compute, true);
    return () => {
      window.removeEventListener('resize', compute);
      window.removeEventListener('scroll', compute, true);
    };
  }, [open, anchor, wide]);
  return place;
}

// ---------------------------------------------------------------- the tree panel (shared by single and multi)

interface TreePanelProps {
  ticketType?: string;
  levels: ClassificationLevels;
  includeInactive?: boolean;
  /** A root alone may be chosen ("the whole area"). */
  allowRoot?: boolean;
  /** The option types a row of which can be chosen (multi mode); single mode derives them from `levels` and `allowRoot`. */
  pickable: TreeType[];
  multi: boolean;
  isSelected: (id: string) => boolean;
  onPick: (node: ConfigOption, parent: ConfigOption | null) => void;
  /** Where browsing starts (the current value's root and category). */
  start: { rootId: string | null; categoryId: string | null };
  onClose: () => void;
  narrow: boolean;
}

function TreePanel({ ticketType, levels, includeInactive, allowRoot, pickable, multi, isSelected, onPick, start, onClose, narrow }: TreePanelProps) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [rootId, setRootId] = useState<string | null>(start.rootId);
  const [categoryId, setCategoryId] = useState<string | null>(levels === 'category' ? null : start.categoryId);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { byId } = useLookups();
  const withLeaves = levels !== 'category';

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(q.trim()), 200);
    return () => window.clearTimeout(t);
  }, [q]);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const roots = useOptionChildren(ROOT, null, { ticketType, includeInactive });
  const loose = useOptionChildren(CATEGORY, null, { ticketType, includeInactive });
  const categories = useOptionChildren(CATEGORY, rootId === LOOSE ? null : rootId, { ticketType, includeInactive, enabled: !!rootId && rootId !== LOOSE });
  const leaves = useOptionChildren(LEAF, categoryId, { ticketType, includeInactive, enabled: withLeaves && !!categoryId });
  const searchTypes = useMemo(() => {
    const t: TreeType[] = [];
    if (allowRoot || pickable.includes(ROOT)) t.push(ROOT);
    t.push(CATEGORY);
    if (withLeaves) t.push(LEAF);
    return t;
  }, [allowRoot, pickable, withLeaves]);
  const search = useOptionSearch(debounced, { ticketType, includeInactive, types: searchTypes, limit: 40 });
  useEffect(() => {
    const rows = [...(roots.data ?? []), ...(loose.data ?? []), ...(categories.data ?? []), ...(leaves.data ?? [])];
    if (rows.length) rememberOptions(rows);
  }, [roots.data, loose.data, categories.data, leaves.data]);

  const rootRows = useMemo(() => {
    const rows = (roots.data ?? []).map(asOption);
    if ((loose.data ?? []).length) rows.push({ id: LOOSE, type: ROOT, key: LOOSE, label: UNCATEGORISED_LABEL, parentId: null, domain: 'general', pausesSla: false, sortOrder: 99_999, isDefault: false, isSystem: true, isActive: true, appliesTo: [], metadata: {} });
    return rows;
  }, [roots.data, loose.data]);
  const categoryRows = useMemo(() => (rootId === LOOSE ? (loose.data ?? []) : rootId ? (categories.data ?? []) : []).map(asOption), [rootId, loose.data, categories.data]);
  const leafRows = useMemo(() => (leaves.data ?? []).map(asOption), [leaves.data]);
  const activeRoot = rootId ? rootRows.find((r) => r.id === rootId) ?? (rootId !== LOOSE ? byId(rootId) : undefined) ?? null : null;
  const activeCategory = categoryId ? categoryRows.find((c) => c.id === categoryId) ?? byId(categoryId) ?? null : null;

  const openRoot = (r: ConfigOption) => {
    setRootId(r.id);
    setCategoryId(null);
  };
  const openCategory = (c: ConfigOption) => {
    if (c.parentId && c.parentId !== rootId) setRootId(c.parentId);
    else if (!c.parentId && rootId !== LOOSE) setRootId(LOOSE);
    setCategoryId(c.id);
  };
  const pickCategory = (c: ConfigOption) => onPick(c, c.parentId ? byId(c.parentId) ?? null : null);
  const pickLeaf = (l: ConfigOption, parent: ConfigOption | null) => onPick(l, parent);

  /** Arrow keys move inside a column, left and right between columns, Escape closes (the EntityPicker pattern). */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    const target = e.target as HTMLElement;
    const inInput = target === inputRef.current;
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const cols = [...(panelRef.current?.querySelectorAll<HTMLElement>('[data-col]') ?? [])];
    const col = inInput ? cols[0] : target.closest<HTMLElement>('[data-col]');
    if (!col) return;
    const opts = [...col.querySelectorAll<HTMLElement>('button[data-opt]')];
    if (inInput && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
    e.preventDefault();
    const i = opts.indexOf(target);
    if (e.key === 'ArrowDown') (inInput ? opts[0] : opts[Math.min(i + 1, opts.length - 1)])?.focus();
    else if (e.key === 'ArrowUp') {
      if (i <= 0) inputRef.current?.focus();
      else opts[i - 1]?.focus();
    } else if (e.key === 'Home') opts[0]?.focus();
    else if (e.key === 'End') opts[opts.length - 1]?.focus();
    else {
      const ci = cols.indexOf(col);
      const next = cols[ci + (e.key === 'ArrowRight' ? 1 : -1)];
      const first = next?.querySelector<HTMLElement>('button[data-opt]');
      if (first) first.focus();
    }
  };

  const searching = debounced.length > 0;
  const leafLabel = leafWord(ticketType);
  // On a phone one column shows at a time with a back row; the breadcrumb says where you are.
  const depth: 0 | 1 | 2 = categoryId && withLeaves ? 2 : rootId ? 1 : 0;

  const columns = (
    <div className={cn('grid gap-2 min-h-0', narrow ? 'grid-cols-1' : withLeaves ? 'grid-cols-3' : 'grid-cols-2')}>
      {(!narrow || depth === 0) && (
        <Column title="Service area" loading={roots.isLoading} empty="No service areas for this ticket type" testId="col-roots">
          {rootRows.map((r) => (
            <Row
              key={r.id}
              label={r.label}
              muted={r.id === LOOSE}
              active={r.id === rootId}
              inactive={!r.isActive}
              checked={multi && r.id !== LOOSE && pickable.includes(ROOT) ? isSelected(r.id) : undefined}
              onToggle={multi && r.id !== LOOSE && pickable.includes(ROOT) ? () => onPick(r, null) : undefined}
              onClick={() => openRoot(r)}
              chevron
            />
          ))}
        </Column>
      )}
      {(!narrow || depth === 1) && (
        <Column title={narrow && activeRoot ? undefined : 'Category'} loading={!!rootId && rootId !== LOOSE && categories.isLoading} empty={rootId ? 'No categories here for this ticket type' : 'Pick a service area'} testId="col-categories">
          {rootId && rootId !== LOOSE && allowRoot && activeRoot && (
            <Row label={`Whole area: ${activeRoot.label}`} hint="any category under it" active={!multi && isSelected(activeRoot.id)} checked={multi ? isSelected(activeRoot.id) : undefined} onClick={() => onPick(activeRoot, null)} onToggle={multi ? () => onPick(activeRoot, null) : undefined} />
          )}
          {categoryRows.map((c) => (
            <Row
              key={c.id}
              label={c.label}
              active={c.id === categoryId}
              inactive={!c.isActive}
              checked={multi && pickable.includes(CATEGORY) ? isSelected(c.id) : undefined}
              onToggle={multi && pickable.includes(CATEGORY) ? () => pickCategory(c) : undefined}
              onClick={() => (withLeaves ? openCategory(c) : pickCategory(c))}
              chevron={withLeaves}
              selected={!multi && !withLeaves && isSelected(c.id)}
            />
          ))}
        </Column>
      )}
      {withLeaves && (!narrow || depth === 2) && (
        <Column title={narrow ? undefined : leafLabel} loading={!!categoryId && leaves.isLoading} empty={categoryId ? `No ${leafWords(leafLabel.toLowerCase())} under this category` : 'Pick a category'} testId="col-leaves">
          {activeCategory && (levels === 'leaf-optional' || !multi) && (
            <Row
              label={`${activeCategory.label} only`}
              hint={levels === 'leaf-optional' ? `no ${leafLabel.toLowerCase()}` : `no ${leafLabel.toLowerCase()} chosen`}
              muted={levels !== 'leaf-optional'}
              selected={!multi && isSelected(activeCategory.id)}
              checked={multi ? isSelected(activeCategory.id) : undefined}
              onClick={() => pickCategory(activeCategory)}
              onToggle={multi ? () => pickCategory(activeCategory) : undefined}
            />
          )}
          {leafRows.map((l) => (
            <Row
              key={l.id}
              label={l.label}
              hint={l.metadata?.other === true ? joinPath([activeRoot?.label, activeCategory?.label, l.label]) : undefined}
              inactive={!l.isActive}
              selected={!multi && isSelected(l.id)}
              checked={multi ? isSelected(l.id) : undefined}
              onClick={() => pickLeaf(l, activeCategory)}
              onToggle={multi ? () => pickLeaf(l, activeCategory) : undefined}
            />
          ))}
        </Column>
      )}
    </div>
  );

  return (
    <div ref={panelRef} onKeyDown={onKeyDown} className="flex flex-col gap-2 min-h-0" data-testid="classification-panel">
      <div className="relative shrink-0">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-subtle" />
        <input ref={inputRef} className="input pl-8 h-8 py-0 text-[13px]" placeholder={`Search ${allowRoot ? 'areas, ' : ''}categories${withLeaves ? ` and ${leafWords(leafLabel.toLowerCase())}` : ''}…`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the classification" data-testid="classification-search" />
        {search.isFetching && <Loader2 className="absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 animate-spin text-subtle" />}
      </div>
      {searching ? (
        <div className="min-h-0 overflow-y-auto" data-col="search" role="listbox" aria-label="Matches">
          {search.isError && <div className="px-2 py-2 text-[12.5px] text-muted">Search unavailable.</div>}
          {!search.isError && !search.isFetching && (search.data ?? []).length === 0 && <div className="px-2 py-2 text-[12.5px] text-muted">No matches.</div>}
          {(search.data ?? []).map((h) => {
            const o = asOption(h);
            const parent = parentFromPath(h, byId);
            const canPick = pickable.includes(h.type as TreeType) || (h.type === ROOT && !!allowRoot) || (h.type === CATEGORY && !multi);
            return (
              <Row
                key={h.id}
                label={h.label}
                hint={h.path.length ? h.path.map((p) => p.label).join(PATH_SEP) : TYPE_WORD[h.type]}
                tag={TYPE_WORD[h.type]}
                inactive={!h.isActive}
                selected={!multi && isSelected(h.id)}
                checked={multi && canPick ? isSelected(h.id) : undefined}
                onToggle={multi && canPick ? () => onPick(o, parent) : undefined}
                onClick={() => {
                  if (h.type === ROOT) {
                    if (canPick && (multi || allowRoot)) onPick(o, null);
                    else {
                      setQ('');
                      openRoot(o);
                    }
                    return;
                  }
                  if (h.type === CATEGORY && withLeaves && !multi) {
                    // A category hit on a form that goes to the leaf: open its leaves (the category stays pickable there).
                    setQ('');
                    openCategory(o);
                    return;
                  }
                  if (canPick) onPick(o, parent);
                }}
                chevron={!multi && (h.type === ROOT || (h.type === CATEGORY && withLeaves))}
              />
            );
          })}
        </div>
      ) : (
        <div className="min-h-0 overflow-y-auto flex flex-col gap-1.5">
          {narrow && depth > 0 && (
            <button type="button" className="inline-flex items-center gap-1 text-[12.5px] text-muted hover:text-default px-1 h-7 self-start" onClick={() => (depth === 2 ? setCategoryId(null) : setRootId(null))}>
              <ChevronLeft className="h-3.5 w-3.5" /> {depth === 2 ? activeRoot?.label ?? 'Categories' : 'Service areas'}
            </button>
          )}
          {!narrow && (activeRoot || activeCategory) && <div className="text-[11.5px] text-subtle px-1 truncate">{joinPath([activeRoot?.label, activeCategory?.label])}</div>}
          {columns}
        </div>
      )}
    </div>
  );
}

function Column({ title, loading, empty, children, testId }: { title?: string; loading?: boolean; empty: string; children: ReactNode[]; testId: string }) {
  const rows = children.filter(Boolean);
  return (
    <div className="min-w-0 flex flex-col gap-1" data-col={testId} data-testid={testId}>
      {title && <div className="text-[11px] uppercase tracking-wide text-subtle font-medium px-1">{title}</div>}
      <div role="listbox" aria-label={title} className="rounded-md border border-default bg-surface max-h-[300px] overflow-y-auto py-1 min-h-[80px]">
        {loading && <div className="px-2 py-2 text-[12.5px] text-subtle inline-flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</div>}
        {!loading && rows.length === 0 && <div className="px-2 py-2 text-[12.5px] text-subtle">{empty}</div>}
        {rows}
      </div>
    </div>
  );
}

function Row({ label, hint, tag, active, selected, inactive, muted, chevron, checked, onClick, onToggle }: { label: string; hint?: string; tag?: string; active?: boolean; selected?: boolean; inactive?: boolean; muted?: boolean; chevron?: boolean; checked?: boolean; onClick: () => void; onToggle?: () => void }) {
  return (
    <div className={cn('flex items-stretch', (active || selected) && 'bg-surface-2')}>
      {checked !== undefined && (
        <button type="button" role="checkbox" aria-checked={checked} aria-label={`${checked ? 'Remove' : 'Add'} ${label}`} onClick={onToggle} className="pl-2 pr-1 flex items-center text-subtle hover:text-default">
          <span className={cn('h-4 w-4 rounded border border-default flex items-center justify-center shrink-0', checked && 'bg-brand-600 border-brand-600 text-white')}>{checked && <Check className="h-3 w-3" />}</span>
        </button>
      )}
      <button type="button" data-opt role="option" aria-selected={!!selected || !!active} onClick={onClick} className={cn('flex-1 min-w-0 text-left px-2 py-1.5 flex items-center gap-2 hover:bg-surface-2 focus:bg-surface-2 outline-none', checked !== undefined && 'pl-1')}>
        <div className="min-w-0 flex-1">
          <div className={cn('text-[13px] truncate', muted && 'text-muted', inactive && 'line-through text-subtle')}>
            {label}
            {tag && <span className="ml-1.5 text-[10.5px] uppercase tracking-wide text-subtle">{tag}</span>}
            {inactive && <span className="ml-1.5 text-[10.5px] uppercase tracking-wide text-subtle no-underline">inactive</span>}
          </div>
          {hint && <div className="text-[11.5px] text-muted truncate">{hint}</div>}
        </div>
        {selected && !chevron && <Check className="h-3.5 w-3.5 text-brand-600 shrink-0" />}
        {chevron && <ChevronRight className="h-3.5 w-3.5 text-subtle shrink-0" />}
      </button>
    </div>
  );
}

/** The popover frame: a portal under the trigger, closed by a click outside or Escape (shared with `CatalogItemPicker`). */
export function Popover({ open, anchor, onClose, wide, children }: { open: boolean; anchor: React.RefObject<HTMLElement | null>; onClose: () => void; wide: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const place = usePlacement(open, anchor, wide);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.current?.contains(t)) return;
      onClose();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open, onClose, anchor]);
  if (!open || !place) return null;
  return createPortal(
    <div ref={ref} className="fixed z-[60] card shadow-lg p-2 flex flex-col" style={{ top: place.top, bottom: place.bottom, left: place.left, width: place.width, maxHeight: place.maxHeight }} data-testid="classification-popover">
      {children}
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- single value: forms and record fields

export interface ClassificationPickerProps {
  value: ClassificationValue;
  onChange: (value: ClassificationValue, nodes: ClassificationNodes) => void;
  ticketType?: string;
  levels?: ClassificationLevels;
  /** A root alone may be the value (scope lines, filters): `categoryId` then holds the root id. */
  allowRoot?: boolean;
  includeInactive?: boolean;
  disabled?: boolean;
  /** The field is required (an enforcement rule or the form says so): announced on the trigger and written as `data-required` for the checks. */
  required?: boolean;
  placeholder?: string;
  className?: string;
  /** Compact trigger for record fields. */
  size?: 'sm' | 'md';
  /** Hide the attribute line a change activity carries. */
  noHint?: boolean;
  /**
   * The path as the record already carries it ("Root › Category › Leaf"): printed on the trigger without resolving the
   * leaf through `GET /config/options/:id`; the lookup runs only once the picker opens and needs the nodes to browse from.
   */
  pathLabel?: string | null;
  id?: string;
  'data-testid'?: string;
}

/**
 * One control for root › category › leaf. The trigger shows the current path; the panel has a search box (every hit
 * with its path, so "Other" reads "Network › Firewall Incident › Other") and, when nothing is typed, the browse
 * columns fed by `/config/options/children`, sliced by `ticketType`. Keyboard: arrows, Enter, Escape. Emits
 * `{ categoryId, subcategoryId }` and the nodes picked.
 */
const NO_VALUE: ClassificationValue = { categoryId: null, subcategoryId: null };

export function ClassificationPicker({ value, onChange, ticketType, levels = 'leaf', allowRoot, includeInactive, disabled, required, placeholder = 'Choose a classification…', className, size = 'md', noHint, pathLabel: givenPath, id, ...rest }: ClassificationPickerProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const narrow = useMediaQuery('(max-width: 639px)');
  const { byId } = useLookups();
  // With the path given, the nodes are resolved (and a leaf fetched) only once the picker opens; the trigger prints the given path meanwhile.
  const nodes = useClassificationNodes(givenPath && !open ? NO_VALUE : value);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const start = { rootId: nodes.root?.id ?? (nodes.category && !nodes.category.parentId ? LOOSE : null), categoryId: nodes.category?.id ?? null };
  const pick = (node: ConfigOption, parent: ConfigOption | null) => {
    if (node.type === LEAF) {
      const cat = parent ?? (node.parentId ? byId(node.parentId) ?? null : null);
      onChange({ categoryId: cat?.id ?? node.parentId ?? null, subcategoryId: node.id }, { root: cat ? ancestorsOf(cat, byId)[0] ?? (cat.parentId ? byId(cat.parentId) ?? null : null) : null, category: cat, subcategory: node });
    } else if (node.type === CATEGORY) {
      onChange({ categoryId: node.id, subcategoryId: null }, { root: parent ?? (node.parentId ? byId(node.parentId) ?? null : null), category: node, subcategory: null });
    } else {
      onChange({ categoryId: node.id, subcategoryId: null }, { root: node, category: null, subcategory: null });
    }
    close();
  };
  const isSelected = (oid: string) => (value.subcategoryId ? oid === value.subcategoryId : oid === value.categoryId);
  const hasValue = !!(value.categoryId || value.subcategoryId);
  const hint = !noHint && nodes.subcategory ? attributeHint(nodes.subcategory.metadata) : '';
  const pickable: TreeType[] = levels === 'category' ? [CATEGORY] : [CATEGORY, LEAF];
  if (allowRoot) pickable.unshift(ROOT);

  return (
    <div ref={anchor} className={cn('relative min-w-0', className)} data-testid={rest['data-testid'] ?? 'classification-picker'}>
      <div className={cn('input flex items-center gap-1 pr-1 cursor-pointer', size === 'sm' ? 'h-auto min-h-7 py-0.5 leading-[18px] text-[12.5px]' : 'h-auto min-h-[34px] py-1 leading-5', disabled && 'opacity-60 cursor-not-allowed')}>
        <button
          id={id}
          ref={trigger}
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-required={required || undefined}
          data-required={required || undefined}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpen(true);
            }
          }}
          className="flex-1 min-w-0 text-left flex items-center gap-1 outline-none"
          data-testid="classification-trigger"
        >
          {hasValue ? (givenPath && !open ? <GivenPath path={givenPath} /> : <ClassificationPath value={value} className="text-[13px]" />) : <span className="text-subtle truncate">{placeholder}</span>}
        </button>
        {hasValue && !disabled && (
          <button type="button" aria-label="Clear classification" className="h-6 w-6 rounded-md inline-flex items-center justify-center text-subtle hover:text-default hover:bg-surface-2 shrink-0" onClick={() => onChange({ categoryId: null, subcategoryId: null }, { root: null, category: null, subcategory: null })}>
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <ChevronDown className="h-3.5 w-3.5 text-subtle shrink-0 mr-1" aria-hidden />
      </div>
      {hint && <div className="mt-1 text-[11.5px] text-muted">{hint}</div>}
      <Popover open={open} anchor={anchor} onClose={() => setOpen(false)} wide={levels !== 'category'}>
        <TreePanel ticketType={ticketType} levels={levels} includeInactive={includeInactive} allowRoot={allowRoot} pickable={pickable} multi={false} isSelected={isSelected} onPick={pick} start={start} onClose={close} narrow={narrow} />
      </Popover>
    </div>
  );
}

// ---------------------------------------------------------------- several values: rule and template dialogs, report filters

export interface ClassificationMultiPickerProps {
  value: string[];
  onChange: (ids: string[]) => void;
  ticketType?: string;
  /** Which levels can be chosen; the browse always goes down to the deepest one. Default: categories only. */
  types?: TreeType[];
  includeInactive?: boolean;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  'data-testid'?: string;
}

/** Many categories (or leaves, or roots) with checkboxes in the same panel; the chosen ones read as path chips grouped by root. */
export function ClassificationMultiPicker({ value, onChange, ticketType, types = [CATEGORY], includeInactive, disabled, placeholder = 'Add categories…', className, ...rest }: ClassificationMultiPickerProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const narrow = useMediaQuery('(max-width: 639px)');
  const { byId } = useLookups();
  const levels: ClassificationLevels = types.includes(LEAF) ? 'leaf-optional' : 'category';
  const toggle = (node: ConfigOption) => onChange(value.includes(node.id) ? value.filter((v) => v !== node.id) : [...value, node.id]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  // Chips grouped by root, in the order chosen within a group.
  const groups = useMemo(() => {
    const map = new Map<string, { label: string; items: { id: string; option: ConfigOption | undefined }[] }>();
    for (const id of value) {
      const o = byId(id);
      const root = o ? (o.type === ROOT ? o : ancestorsOf(o, byId)[0]) : undefined;
      const key = root?.id ?? (o ? LOOSE : 'loading');
      const g = map.get(key) ?? { label: root?.label ?? (o ? UNCATEGORISED_LABEL : '…'), items: [] };
      g.items.push({ id, option: o });
      map.set(key, g);
    }
    return [...map.values()];
  }, [value, byId]);
  return (
    <div ref={anchor} className={cn('min-w-0', className)} data-testid={rest['data-testid'] ?? 'classification-multi-picker'}>
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn('input h-8 py-0 text-[13px] text-left flex items-center gap-2 w-full', disabled && 'opacity-60 cursor-not-allowed')}
        data-testid="classification-multi-trigger"
      >
        <Search className="h-3.5 w-3.5 text-subtle shrink-0" />
        <span className="flex-1 min-w-0 truncate text-subtle">{placeholder}</span>
        <span className="text-[11.5px] text-muted tabular-nums shrink-0">{value.length ? `${value.length} chosen` : ''}</span>
        <ChevronDown className="h-3.5 w-3.5 text-subtle shrink-0" aria-hidden />
      </button>
      {groups.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-1.5">
          {groups.map((g, gi) => (
            <div key={gi} className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] uppercase tracking-wide text-subtle font-medium mr-0.5">{g.label}</span>
              {g.items.map(({ id, option }) => (
                <span key={id} className="inline-flex items-center gap-1 rounded-md bg-surface-2 border border-default px-2 py-0.5 text-[12.5px] max-w-full">
                  <span className="truncate">{option ? (option.type === ROOT ? `Whole area: ${option.label}` : ancestorsOf(option, byId).slice(1).concat(option).map((o) => o.label).join(PATH_SEP) || option.label) : '…'}</span>
                  {!disabled && (
                    <button type="button" onClick={() => onChange(value.filter((v) => v !== id))} className="text-subtle hover:text-default" aria-label={`Remove ${option?.label ?? 'entry'}`}>
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
          ))}
        </div>
      )}
      <Popover open={open} anchor={anchor} onClose={() => setOpen(false)} wide={levels !== 'category'}>
        <TreePanel ticketType={ticketType} levels={levels} includeInactive={includeInactive} allowRoot={types.includes(ROOT)} pickable={types} multi isSelected={(id) => value.includes(id)} onPick={toggle} start={{ rootId: null, categoryId: null }} onClose={close} narrow={narrow} />
        <div className="flex items-center justify-between pt-2 mt-1 border-t border-default text-[12px] text-muted">
          <span>{value.length ? `${value.length} chosen` : 'Tick what applies'}</span>
          <button type="button" className="h-7 px-2 rounded-md hover:bg-surface-2 text-default" onClick={close}>Done</button>
        </div>
      </Popover>
    </div>
  );
}
