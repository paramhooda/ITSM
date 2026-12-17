import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type SelectHTMLAttributes, type TextareaHTMLAttributes, type ReactNode, useEffect, useId, useRef, useState, type HTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { X, Loader2, Search, ChevronLeft, ChevronRight, Inbox, AlertTriangle, Check } from 'lucide-react';
import { cn, colorClass } from '@/lib/utils';
import { enforcementIsRelaxed, missingLine, type EnforcementKey } from '@itsm/shared';
import { useEnforcement } from '@/hooks/useLookups';

// ------------------------------------------------------------------ Button
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
type Size = 'sm' | 'md' | 'lg' | 'icon';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
}

const variantClasses: Record<Variant, string> = {
  primary: 'bg-primary text-white hover:bg-[var(--primary-hover)] shadow-[0_1px_2px_rgba(9,9,11,0.2),inset_0_1px_0_rgba(255,255,255,0.12)]',
  /** Retired alias of `outline`; kept so old call sites render the same. */
  secondary: 'bg-white text-default border border-default hover:bg-surface-2 hover:border-strong shadow-[0_1px_2px_rgba(9,9,11,0.04)]',
  outline: 'bg-white text-default border border-default hover:bg-surface-2 hover:border-strong shadow-[0_1px_2px_rgba(9,9,11,0.04)]',
  ghost: 'bg-transparent text-muted hover:bg-surface-2 hover:text-default',
  danger: 'bg-red-600 text-white hover:bg-red-700 shadow-[0_1px_2px_rgba(9,9,11,0.15)]',
};
const sizeClasses: Record<Size, string> = {
  sm: 'h-8 px-2.5 text-[12.5px] gap-1.5',
  md: 'h-9 px-3.5 text-[13px] gap-2',
  lg: 'h-10 px-4 text-[13.5px] gap-2',
  icon: 'h-9 w-9 p-0 justify-center',
};

/** The Button's classes for an element that is not a `button` (a router `Link` or an `a` that must stay a link, such as `tel:`), so a link never wraps a button. */
export const buttonClasses = (variant: Variant = 'primary', size: Size = 'md', className?: string) =>
  cn('inline-flex items-center rounded-lg font-medium whitespace-nowrap transition-[background-color,border-color,box-shadow,transform] duration-150 active:translate-y-px focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-500/30', variantClasses[variant], sizeClasses[size], className);

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(({ className, variant = 'primary', size = 'md', loading, icon, children, disabled, ...props }, ref) => (
  <button
    ref={ref}
    disabled={disabled || loading}
    className={cn('inline-flex items-center rounded-lg font-medium whitespace-nowrap transition-[background-color,border-color,box-shadow,transform] duration-150 active:translate-y-px focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-500/30 disabled:opacity-50 disabled:cursor-not-allowed disabled:active:translate-y-0', variantClasses[variant], sizeClasses[size], className)}
    {...props}
  >
    {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : icon}
    {children}
  </button>
));
Button.displayName = 'Button';

// ------------------------------------------------------------------ Inputs
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => <input ref={ref} className={cn('input', className)} {...props} />);
Input.displayName = 'Input';

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...props }, ref) => <textarea ref={ref} className={cn('input min-h-[80px] resize-y', className)} {...props} />);
Textarea.displayName = 'Textarea';

export interface SelectOption { value: string; label: string; disabled?: boolean }
/** An `optgroup`: the filter bars group categories under their service area this way (DESIGN.md, *Lists*). */
export interface SelectGroup { label: string; options: SelectOption[] }
export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  options?: SelectOption[];
  /** Grouped choices rendered after `options`, one `optgroup` each; never a flat list of a tree's second level. */
  groups?: SelectGroup[];
  placeholder?: string;
}
/** Every option of a select, groups flattened, for labelling a chosen value. */
export const selectChoices = (props: Pick<SelectProps, 'options' | 'groups'>): SelectOption[] => [...(props.options ?? []), ...(props.groups ?? []).flatMap((g) => g.options)];
export const Select = forwardRef<HTMLSelectElement, SelectProps>(({ className, options, groups, placeholder, children, ...props }, ref) => (
  <select ref={ref} className={cn('input', className)} {...props}>
    {placeholder !== undefined && <option value="">{placeholder}</option>}
    {options?.map((o) => (
      <option key={o.value} value={o.value} disabled={o.disabled}>
        {o.label}
      </option>
    ))}
    {groups?.map((g) => (
      <optgroup key={g.label} label={g.label}>
        {g.options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </optgroup>
    ))}
    {children}
  </select>
));
Select.displayName = 'Select';

export function Checkbox({ label, className, ...props }: InputHTMLAttributes<HTMLInputElement> & { label?: ReactNode }) {
  const id = useId();
  return (
    <label htmlFor={props.id ?? id} className={cn('inline-flex items-center gap-2 text-[13px] cursor-pointer select-none', className)}>
      <input id={props.id ?? id} type="checkbox" className="h-4 w-4 rounded border-strong accent-brand-600" {...props} />
      {label}
    </label>
  );
}

export interface FieldProps {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  /** The mark. Given with `rule`, it overrides what the rule says (a creation rule scoped by ticket type passes the page's own answer). */
  required?: boolean;
  /**
   * The `enforcement.*` setting this field's mark follows (DESIGN.md, *Buttons, dialogs, tables, states*): written as
   * `data-rule` so the web test `enforcement-marks.test.ts` finds every shipped rule on a form, and read through
   * `useEnforcement` so the mark disappears when an administrator relaxes the rule. The submit beside it is disabled with
   * a `MissingLine` naming the same fields the API would refuse.
   */
  rule?: EnforcementKey;
  children: ReactNode;
  className?: string;
  /** `data-testid` on the wrapper, for the browser checks that read a form's marks by field. */
  testId?: string;
}

export function Field(props: FieldProps) {
  // The hook is asked only by a field that names a rule, so the hundreds of plain fields subscribe to nothing.
  return props.rule ? <EnforcedField {...props} rule={props.rule} /> : <FieldBase {...props} />;
}

function EnforcedField({ rule, required, ...props }: FieldProps & { rule: EnforcementKey }) {
  const enf = useEnforcement();
  return <FieldBase {...props} rule={rule} required={required ?? !enforcementIsRelaxed(rule, enf[rule])} />;
}

function FieldBase({ label, hint, error, required, rule, children, className, testId }: FieldProps) {
  return (
    <div className={cn('flex flex-col gap-1.5', className)} data-rule={rule} data-required={required || undefined} data-testid={testId}>
      {label && (
        <label className="text-[12.5px] font-medium text-secondary">
          {label}
          {required && <span className="text-red-500 ml-0.5" data-testid="required-mark" aria-hidden>*</span>}
        </label>
      )}
      {children}
      {hint && !error && <div className="text-xs text-subtle">{hint}</div>}
      {error && <div className="text-xs text-red-600">{error}</div>}
    </div>
  );
}

/**
 * "Missing: classification, impact" under a disabled submit: the fields the rules still want, in the words the API
 * refuses with (`missingLine` in `@itsm/shared`). Renders nothing when the list is empty; wraps under the button on a phone.
 */
export function MissingLine({ items, className, testId = 'missing-line' }: { items: readonly string[]; className?: string; testId?: string }) {
  if (!items.length) return null;
  // In a wrapping footer the line takes a row of its own on a phone and sits left of the buttons from `sm`.
  return (
    <div className={cn('text-[12.5px] text-amber-700 leading-snug basis-full sm:basis-auto', className)} data-testid={testId} role="status">
      {missingLine(items)}
    </div>
  );
}

// ------------------------------------------------------------------ Badge
export function Badge({ color, className, children, dot, ...props }: HTMLAttributes<HTMLSpanElement> & { color?: string | null; dot?: boolean }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-md border border-current/10 px-1.5 py-[2px] text-[11.5px] font-medium leading-[16px] whitespace-nowrap', colorClass(color), className)} {...props}>
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

// ------------------------------------------------------------------ Card
export function Card({ className, children, title, actions, padded = true, ...props }: Omit<HTMLAttributes<HTMLDivElement>, 'title'> & { title?: ReactNode; actions?: ReactNode; padded?: boolean }) {
  return (
    <div className={cn('card', className)} {...props}>
      {(title || actions) && (
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-b border-default">
          <div className="font-semibold text-[14px] text-default tracking-[-0.01em]">{title}</div>
          <div className="flex items-center gap-2">{actions}</div>
        </div>
      )}
      <div className={cn(padded && 'p-5')}>{children}</div>
    </div>
  );
}

// ------------------------------------------------------------------ Page header
export function PageHeader({ title, subtitle, actions, breadcrumb }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; breadcrumb?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
      {/* the title keeps at least 12rem, so a wide action group wraps under it on a phone instead of crushing it */}
      <div className="flex-1 min-w-[12rem]">
        {breadcrumb && <div className="text-[12.5px] text-subtle mb-1.5">{breadcrumb}</div>}
        <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.025em] truncate">{title}</h1>
        {subtitle && <div className="text-[13.5px] text-muted mt-1">{subtitle}</div>}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0 ml-auto">{actions}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ Filter chips
// The filter bar itself is ListFilterBar (ListShell.tsx): the lists and the configuration toolbar share it.

/** Pill used for quick status/category filters; shows the state colour as a dot. */
export function FilterChip({ active, onClick, dot, count, children, className, testId }: { active: boolean; onClick: () => void; dot?: string | null; count?: number | null; children: ReactNode; className?: string; testId?: string }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active} data-testid={testId} data-active={active || undefined} className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition-colors', active ? 'border-brand-500 bg-brand-600/10 text-brand-700' : 'border-default text-muted hover:text-default hover:border-strong', className)}>
      {dot && <span className={cn('h-1.5 w-1.5 rounded-full', dot)} />}
      {children}
      {count !== undefined && count !== null && <span className={cn('tnum', active ? 'text-brand-700/70' : 'text-subtle')}>{count}</span>}
    </button>
  );
}

// ------------------------------------------------------------------ Empty / loading / error states
export function EmptyState({ title = 'Nothing here yet', description, action, icon }: { title?: ReactNode; description?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-14 px-4">
      <div className="h-11 w-11 rounded-xl bg-surface-2 border border-default flex items-center justify-center text-subtle mb-3">{icon ?? <Inbox className="h-5 w-5" />}</div>
      <div className="font-medium text-[14px]">{title}</div>
      {description && <div className="text-[13px] text-muted mt-1 max-w-sm">{description}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('h-5 w-5 animate-spin text-subtle', className)} />;
}

export function LoadingBlock({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-12 text-muted text-[13px]">
      <Spinner /> {label}
    </div>
  );
}

export function ErrorBlock({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = (error as { message?: string })?.message ?? 'Something went wrong';
  return (
    <div className="flex flex-col items-center justify-center text-center py-10 px-4">
      <AlertTriangle className="h-6 w-6 text-amber-500 mb-2" />
      <div className="font-medium">Could not load data</div>
      <div className="text-[13px] text-muted mt-1">{message}</div>
      {retry && (
        <Button variant="outline" size="sm" className="mt-3" onClick={retry}>
          Retry
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Dialog / Drawer
export function Dialog({ open, onClose, title, children, footer, width = 'max-w-lg' }: { open: boolean; onClose: () => void; title?: ReactNode; children: ReactNode; footer?: ReactNode; width?: string }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 sm:pt-[8vh]">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" onClick={onClose} />
      <div className={cn('relative card w-full shadow-pop scale-in max-h-[88vh] flex flex-col', width)} role="dialog" aria-modal>
        {title && (
          <div className="flex items-center justify-between px-5 py-3.5 border-b border-default">
            <div className="font-semibold text-[15px] tracking-[-0.01em]">{title}</div>
            <button onClick={onClose} className="h-7 w-7 rounded-md flex items-center justify-center text-muted hover:text-default hover:bg-surface-2" aria-label="Close">
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        <div className="px-5 py-4 overflow-y-auto">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3.5 border-t border-default bg-surface-2/60 rounded-b-[12px]">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Drawer({ open, onClose, title, children, width = 'max-w-xl', footer }: { open: boolean; onClose: () => void; title?: ReactNode; children: ReactNode; width?: string; footer?: ReactNode }) {
  const titleId = useId();
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" onClick={onClose} />
      <div className={cn('relative bg-surface border-l border-default w-full h-full shadow-pop flex flex-col fade-in', width)} role="dialog" aria-modal aria-labelledby={title ? titleId : undefined}>
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-default">
          <div className="font-semibold text-[15px] tracking-[-0.01em] min-w-0 flex-1" id={titleId}>{title}</div>
          <button onClick={onClose} className="h-7 w-7 shrink-0 ml-3 rounded-md flex items-center justify-center text-muted hover:text-default hover:bg-surface-2" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3 border-t border-default">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({ open, onClose, onConfirm, title = 'Are you sure?', description, confirmLabel = 'Confirm', danger, loading }: { open: boolean; onClose: () => void; onConfirm: () => void; title?: ReactNode; description?: ReactNode; confirmLabel?: string; danger?: boolean; loading?: boolean }) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} loading={loading}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-[13.5px] text-muted">{description}</div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ Tabs
export function Tabs<T extends string>({ tabs, value, onChange, className }: { tabs: { key: T; label: ReactNode; count?: number }[]; value: T; onChange: (v: T) => void; className?: string }) {
  return (
    <div className={cn('flex items-center gap-1 border-b border-default overflow-x-auto', className)}>
      {tabs.map((t) => (
        <button
          key={t.key}
          onClick={() => onChange(t.key)}
          className={cn('px-3 py-2.5 text-[13.5px] font-medium border-b-2 -mb-px whitespace-nowrap transition-colors', value === t.key ? 'border-navy-900 text-default' : 'border-transparent text-muted hover:text-default')}
        >
          {t.label}
          {t.count !== undefined && <span className={cn('ml-1.5 rounded-md px-1.5 py-px text-[11px] tnum border', value === t.key ? 'bg-surface-2 text-secondary border-default' : 'bg-transparent text-subtle border-transparent')}>{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ Table
export interface Column<T> {
  key: string;
  header: ReactNode;
  render?: (row: T) => ReactNode;
  className?: string;
  width?: string;
  sortable?: boolean;
}

export function DataTable<T extends { id?: string }>({ columns, rows, onRowClick, loading, empty, rowKey, sort, onSort, dense, rowClassName }: { columns: Column<T>[]; rows: T[]; onRowClick?: (row: T) => void; loading?: boolean; empty?: ReactNode; rowKey?: (row: T) => string; sort?: { key: string; order: 'asc' | 'desc' }; onSort?: (key: string) => void; dense?: boolean; /** Per-row accent (e.g. a left rail for breached rows). */ rowClassName?: (row: T) => string | undefined }) {
  return (
    <div className="overflow-auto">
      <table className={cn('table', dense && '[&_td]:py-1.5 [&_th]:py-1.5')}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={c.width ? { width: c.width } : undefined} className={cn(c.className, c.sortable && onSort && 'cursor-pointer select-none hover:text-default')} onClick={() => c.sortable && onSort?.(c.key)}>
                {c.header}
                {sort?.key === c.key && <span className="ml-1 text-[10px]">{sort.order === 'asc' ? '▲' : '▼'}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading && rows.length === 0 && (
            <tr>
              <td colSpan={columns.length}>
                <LoadingBlock />
              </td>
            </tr>
          )}
          {!loading && rows.length === 0 && (
            <tr>
              <td colSpan={columns.length}>{empty ?? <EmptyState />}</td>
            </tr>
          )}
          {rows.map((row, i) => (
            <tr key={rowKey ? rowKey(row) : row.id ?? i} className={cn(onRowClick && 'clickable', rowClassName?.(row))} onClick={() => onRowClick?.(row)}>
              {columns.map((c) => (
                <td key={c.key} className={c.className}>
                  {c.render ? c.render(row) : ((row as Record<string, unknown>)[c.key] as ReactNode) ?? '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Pagination({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return <div className="text-[12.5px] text-muted px-4 py-2.5">{total} {total === 1 ? 'record' : 'records'}</div>;
  return (
    <div className="flex items-center justify-between px-4 py-2.5 text-[12.5px] text-muted border-t border-default">
      <div>
        {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}
      </div>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page">
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <span className="px-2">
          {page} / {pages}
        </span>
        <Button variant="ghost" size="icon" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page">
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Search input
export function SearchInput({ value, onChange, placeholder = 'Search…', className, autoFocus, testId, label }: { value: string; onChange: (v: string) => void; placeholder?: string; className?: string; autoFocus?: boolean; /** `data-testid` on the input itself. */ testId?: string; /** Accessible name when the placeholder is not enough. */ label?: string }) {
  const [local, setLocal] = useState(value);
  const t = useRef<number | null>(null);
  useEffect(() => setLocal(value), [value]);
  return (
    <div className={cn('relative', className)}>
      <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-subtle pointer-events-none" />
      <input
        autoFocus={autoFocus}
        className="input pl-9"
        placeholder={placeholder}
        aria-label={label ?? placeholder}
        data-testid={testId}
        value={local}
        onChange={(e) => {
          setLocal(e.target.value);
          if (t.current) window.clearTimeout(t.current);
          t.current = window.setTimeout(() => onChange(e.target.value), 250);
        }}
      />
    </div>
  );
}

// ------------------------------------------------------------------ Key/value descriptions
export function KeyValue({ items, columns = 2, className }: { items: { label: ReactNode; value: ReactNode; span?: number }[]; columns?: 1 | 2 | 3 | 4; className?: string }) {
  const cols = { 1: 'grid-cols-1', 2: 'grid-cols-1 sm:grid-cols-2', 3: 'grid-cols-1 sm:grid-cols-3', 4: 'grid-cols-2 sm:grid-cols-4' }[columns];
  return (
    <dl className={cn('grid gap-x-6 gap-y-3', cols, className)}>
      {items.map((it, i) => (
        <div key={i} className={cn(it.span === 2 && 'sm:col-span-2', it.span === 3 && 'sm:col-span-3')}>
          <dt className="text-[12px] text-muted font-medium">{it.label}</dt>
          <dd className="text-[13.5px] mt-0.5 break-words text-default">{it.value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

// ------------------------------------------------------------------ Stat tile
/** Compact stat: a quiet card for counts. `to` makes it a link to the matching records; `onClick` with `active` makes it an in-place filter. */
export function StatTile({ label, value, hint, tone, onClick, to, active, icon, className }: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: 'default' | 'good' | 'warn' | 'bad'; onClick?: () => void; to?: string; active?: boolean; icon?: ReactNode; className?: string }) {
  const toneClass = { default: 'text-default', good: 'text-emerald-600', warn: 'text-amber-600', bad: 'text-red-600' }[tone ?? 'default'];
  const clickable = !!onClick || !!to;
  const cls = cn('card p-5 flex flex-col gap-1.5 text-left', clickable && 'cursor-pointer hover:border-strong hover:shadow-raised transition-[box-shadow,border-color]', active && 'border-brand-400 ring-2 ring-brand-500/25', className);
  const body = (
    <>
      <div className="flex items-center justify-between text-[13px] text-muted font-medium">
        <span>{label}</span>
        {icon && <span className="text-subtle">{icon}</span>}
      </div>
      <div className={cn('text-[28px] leading-none font-semibold tracking-[-0.03em] tnum', toneClass)}>{value}</div>
      {hint && <div className="text-[12px] text-subtle mt-0.5">{hint}</div>}
    </>
  );
  if (to) return <Link to={to} className={cls}>{body}</Link>;
  if (onClick) return <button type="button" className={cls} onClick={onClick} aria-pressed={active}>{body}</button>;
  return <div className={cls}>{body}</div>;
}

// ------------------------------------------------------------------ Avatar
export function Avatar({ name, size = 'sm', className }: { name?: string | null; size?: 'xs' | 'sm' | 'md'; className?: string }) {
  const s = { xs: 'h-5 w-5 text-[9px]', sm: 'h-7 w-7 text-[11px]', md: 'h-9 w-9 text-sm' }[size];
  const txt = (name ?? '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
  return <span className={cn('inline-flex items-center justify-center rounded-full bg-surface-2 text-secondary border border-default font-semibold shrink-0', s, className)}>{txt || '?'}</span>;
}

// ------------------------------------------------------------------ Progress bar
export function ProgressBar({ pct, tone, className }: { pct: number; tone?: 'auto' | 'good' | 'warn' | 'bad' | 'neutral'; className?: string }) {
  const p = Math.max(0, Math.min(100, pct));
  const t = tone === 'auto' || !tone ? (p >= 100 ? 'bad' : p >= 75 ? 'warn' : 'good') : tone;
  const color = { good: 'bg-emerald-500', warn: 'bg-amber-500', bad: 'bg-red-500', neutral: 'bg-brand-600' }[t];
  return (
    <div className={cn('h-1.5 w-full rounded-full bg-surface-3 overflow-hidden', className)}>
      <div className={cn('h-full rounded-full transition-all', color)} style={{ width: `${p}%` }} />
    </div>
  );
}

/** A switch; `disabled` keeps it visible but inert (announced as disabled, out of the tab order). Space or Enter flips it from the keyboard. */
export function Toggle({ checked, onChange, label, disabled, title }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean; title?: string }) {
  const flip = () => {
    if (!disabled) onChange(!checked);
  };
  return (
    <label className={cn('inline-flex items-center gap-2 select-none text-[13px]', disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')} title={title}>
      <span
        role="switch"
        aria-checked={checked}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={flip}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            flip();
          }
        }}
        className={cn('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40', checked ? 'bg-brand-600' : 'bg-surface-3 border border-strong')}
      >
        <span className={cn('inline-block h-4 w-4 rounded-full bg-white shadow transform transition-transform', checked ? 'translate-x-4' : 'translate-x-0.5')} />
      </span>
      {label}
    </label>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-md border border-default bg-surface-2 px-1.5 py-0.5 text-[10.5px] font-mono text-muted">{children}</kbd>;
}

export const CheckIcon = Check;

export { ModuleNav } from './ModuleNav';
export { ListShell, ListFilterBar, ResetButton, BreadcrumbRow, FilterGroup, FilterOptions, FilterSelect, FilterDateRange, FilterToggle, type AppliedFilter, type FilterOption, type ListShellProps, type BreadcrumbRowProps } from './ListShell';
