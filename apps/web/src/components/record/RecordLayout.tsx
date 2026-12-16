import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/Tooltip';

/**
 * Record page skeleton: header on top, the main column and a sticky rail on the right.
 *
 * `main` is the first slot of the main column and `mainAfter` an optional second one. With `railPosition: 'aside'`
 * (the default) the rail stacks under the whole main column below `xl`; with `'after-main'` it renders between the two
 * slots there, so a phone reads header → conversation → property groups → folded sections, while at `xl` both slots
 * share the first column and the rail the second.
 */
export function RecordLayout({ header, main, mainAfter, aside, asideWidth = 380, railPosition = 'aside', className }: { header: ReactNode; main: ReactNode; mainAfter?: ReactNode; aside?: ReactNode; asideWidth?: number; railPosition?: 'aside' | 'after-main'; className?: string }) {
  const afterMain = railPosition === 'after-main' && !!aside;
  return (
    <div className={cn('flex flex-col gap-3 max-w-[1560px]', className)}>
      {header}
      <div className={cn('grid grid-cols-1 gap-3 items-start', aside && 'xl:grid-cols-[minmax(0,1fr)_var(--aside)]')} style={aside ? ({ '--aside': `${asideWidth}px` } as React.CSSProperties) : undefined}>
        <div className={cn('min-w-0 flex flex-col gap-3', aside && 'xl:col-start-1 xl:row-start-1')}>{main}</div>
        {afterMain && <aside className="min-w-0 xl:sticky xl:top-4 flex flex-col gap-3 xl:col-start-2 xl:row-start-1 xl:row-span-2">{aside}</aside>}
        {mainAfter && <div className={cn('min-w-0 flex flex-col gap-3', aside && 'xl:col-start-1 xl:row-start-2')}>{mainAfter}</div>}
        {aside && !afterMain && <aside className="min-w-0 xl:sticky xl:top-4 flex flex-col gap-3 xl:col-start-2 xl:row-start-1 xl:row-span-2">{aside}</aside>}
      </div>
    </div>
  );
}

export interface RailTab {
  key: string;
  label: string;
  icon: LucideIcon;
  content: ReactNode;
  badge?: number | string | null;
  hidden?: boolean;
}

/** Tabbed right rail (Activity · Details · Assist), like a workspace side panel; the labels are text at every width. */
export function RailTabs({ tabs, defaultTab, className }: { tabs: RailTab[]; defaultTab?: string; className?: string }) {
  const visible = tabs.filter((t) => !t.hidden);
  const [active, setActive] = useState(defaultTab ?? visible[0]?.key ?? '');
  const current = visible.find((t) => t.key === active) ?? visible[0];
  if (!current) return null;
  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <div className="inline-flex items-center gap-1 rounded-lg bg-surface-2 p-0.5 border border-default self-start max-w-full overflow-x-auto">
        {visible.map((t) => (
          <Tooltip key={t.key} label={t.label} side="bottom">
            <button
              type="button"
              onClick={() => setActive(t.key)}
              aria-pressed={current.key === t.key}
              aria-label={t.label}
              className={cn('relative inline-flex items-center gap-1.5 rounded-md px-2.5 h-7 text-[12.5px] font-medium transition-colors whitespace-nowrap', current.key === t.key ? 'bg-white text-default shadow-[0_1px_2px_rgba(9,9,11,0.08)] border border-default' : 'text-muted hover:text-default border border-transparent')}
            >
              <t.icon className="h-3.5 w-3.5" />
              <span>{t.label}</span>
              {t.badge !== undefined && t.badge !== null && t.badge !== 0 && <span className="tnum text-[11px] text-subtle">{t.badge}</span>}
            </button>
          </Tooltip>
        ))}
      </div>
      <div className="min-w-0 flex flex-col gap-3">{current.content}</div>
    </div>
  );
}

/** Small context card for the rail: quiet title, optional action, dense body. */
export function RailCard({ title, action, children, className, padded = true }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; padded?: boolean }) {
  return (
    <section className={cn('card', className)}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-2 px-4 py-2 border-b border-default">
          <h3 className="text-[12.5px] font-semibold text-default flex items-center gap-1.5 min-w-0 truncate">{title}</h3>
          {action}
        </header>
      )}
      <div className={cn(padded && 'px-4 py-3')}>{children}</div>
    </section>
  );
}

const RAIL_GROUP_OPEN = 'itsm:rail-group-open';

/**
 * Opens the rail group with this `id` and scrolls it into view (the banner's remedy links: *Tasks* opens the Tasks group,
 * *Link asset…* the Affected items group in edit mode, *Classify…* the Details group). A DOM event rather than a prop, so
 * the record page does not have to thread an "open this group" state through every panel; the group's own `defaultOpen`
 * still applies on the next state change. `mode` is passed on to the group's body (`CisAssetsPanel` reads `edit`).
 */
export function openRailGroup(id: string, mode?: string) {
  window.dispatchEvent(new CustomEvent(RAIL_GROUP_OPEN, { detail: { id, mode } }));
  window.setTimeout(() => document.getElementById(`rail-group-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);
}

/** The latest open request of the enclosing group (its mode and a counter so a repeat request is seen), read by the body. */
const RailGroupRequest = createContext<{ mode: string | undefined; n: number } | null>(null);

/** The body of a rail group learns it was opened on request, and in which mode (`CisAssetsPanel` opens its pickers on `edit`); the body mounts with the group, so the request is read from context rather than the event. */
export function useRailGroupOpened(onOpened: (mode: string | undefined) => void) {
  const request = useContext(RailGroupRequest);
  useEffect(() => {
    if (request) onOpened(request.mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.n]);
}

/**
 * A collapsible group of the properties rail: a `RailCard` whose header is the disclosure, with a count and an optional
 * header action. Open or closed is decided by the record's state through `defaultOpen` (and re-applied when that
 * state changes), never remembered in the browser, so two testers see the same record and a report reproduces; a
 * remedy link may open a group by its `id` through `openRailGroup`. The body mounts only while open, so a group that
 * fetches does so on expand.
 */
export function RailGroup({ id, title, icon: Icon, count, defaultOpen = false, action, children, className, padded = true, testId, hint }: { /** The handle `openRailGroup` opens the group by. */ id?: string; title: ReactNode; icon?: LucideIcon; /** A figure in the header ("Tasks 2"); 0 prints as 0, null or undefined prints nothing. */ count?: number | string | null; defaultOpen?: boolean; /** A quiet header action (a ghost link such as "+ Add"); clicking it never toggles the group. */ action?: ReactNode; children: ReactNode; className?: string; padded?: boolean; testId?: string; /** A short clause beside the title while closed ("paused", "F2 · 2 bd"). */ hint?: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  const [request, setRequest] = useState<{ mode: string | undefined; n: number } | null>(null);
  useEffect(() => setOpen(defaultOpen), [defaultOpen]);
  useEffect(() => {
    if (!id) return;
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<{ id: string; mode?: string }>).detail;
      if (d?.id !== id) return;
      setOpen(true);
      setRequest((r) => ({ mode: d.mode, n: (r?.n ?? 0) + 1 }));
    };
    window.addEventListener(RAIL_GROUP_OPEN, onOpen);
    return () => window.removeEventListener(RAIL_GROUP_OPEN, onOpen);
  }, [id]);
  return (
    <section className={cn('card', className)} id={id ? `rail-group-${id}` : undefined} data-testid={testId} data-open={open ? 'true' : 'false'}>
      <header className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex-1 min-w-0 inline-flex items-center gap-1.5 text-left text-[12.5px] font-semibold text-default hover:text-default">
          <ChevronRight className={cn('h-3.5 w-3.5 text-subtle shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
          {Icon && <Icon className="h-3.5 w-3.5 text-subtle shrink-0" aria-hidden />}
          <span className="truncate">{title}</span>
          {count !== undefined && count !== null && <span className="tnum text-[11.5px] font-normal text-subtle">{count}</span>}
          {!open && hint && <span className="ml-1 text-[11.5px] font-normal text-muted truncate">{hint}</span>}
        </button>
        {action && <span className="shrink-0 text-[12px]">{action}</span>}
      </header>
      {open && (
        <RailGroupRequest.Provider value={request}>
          <div className={cn('border-t border-default', padded && 'px-4 py-3')}>{children}</div>
        </RailGroupRequest.Provider>
      )}
    </section>
  );
}

/** Rows for the rail: label left, value right, one line each. */
export function RailRows({ rows }: { rows: { label: ReactNode; value: ReactNode; hidden?: boolean }[] }) {
  const shown = rows.filter((r) => !r.hidden);
  if (!shown.length) return null;
  return (
    <dl className="flex flex-col">
      {shown.map((r, i) => (
        <div key={i} className="flex items-start justify-between gap-3 py-1 text-[12.5px] border-b border-default/60 last:border-b-0">
          <dt className="text-muted shrink-0">{r.label}</dt>
          <dd className="text-default text-right min-w-0 break-words">{r.value === null || r.value === undefined || r.value === '' ? <span className="text-subtle">—</span> : r.value}</dd>
        </div>
      ))}
    </dl>
  );
}
