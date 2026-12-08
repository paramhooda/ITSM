import { useEffect, useRef, useState } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { Search, X, Loader2, Server, Boxes } from 'lucide-react';
import { cn } from '@/lib/utils';
import { portalApi, type PortalAsset, type PortalCi } from './api';

/** The affected device or system on the portal issue form: one asset or one configuration item, by id, with the words the chip prints. */
export interface DeviceValue {
  kind: 'asset' | 'ci';
  id: string;
  label: string;
  sublabel?: string | null;
}

/** How many of each the picker lists: enough to browse a site, few enough to read; a word narrows the rest. */
const PAGE = 20;

export const assetDevice = (a: PortalAsset): DeviceValue => ({ kind: 'asset', id: a.id, label: `${a.name} (${a.tag})`, sublabel: [a.siteName, a.categoryLabel].filter(Boolean).join(' · ') || null });
export const ciDevice = (c: PortalCi): DeviceValue => ({ kind: 'ci', id: c.id, label: c.name, sublabel: [c.typeName, c.hostname ?? c.ipAddress, c.siteName].filter(Boolean).join(' · ') || null });

/**
 * Search-as-you-type over the organisation's assets and configuration items
 * (`GET /portal/assets?q=&siteId=&pageSize=20` and `/portal/cis`), filtered by
 * the chosen site, the first twenty of each on focus so a short inventory is
 * browsed without typing. One value: a chip with Remove. Keyboard: arrows over
 * the rows, Enter picks, Escape closes. `data-testid="device-picker"`; the rows
 * are `button[data-device="asset:<id>"|"ci:<id>"]`.
 */
export function DevicePicker({ value, onChange, siteId, disabled, placeholder = 'Search by name, tag, hostname…', className }: { value: DeviceValue | null; onChange: (v: DeviceValue | null) => void; siteId?: string | null; disabled?: boolean; placeholder?: string; className?: string }) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(q.trim()), 250);
    return () => window.clearTimeout(t);
  }, [q]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const params = { q: debounced || undefined, siteId: siteId || undefined, pageSize: PAGE, sort: 'name', order: 'asc' as const };
  const assets = useQuery({ queryKey: ['portal', 'device-picker', 'assets', params], queryFn: () => portalApi.assets(params), enabled: open, staleTime: 30_000, retry: false, placeholderData: keepPreviousData });
  const cis = useQuery({ queryKey: ['portal', 'device-picker', 'cis', params], queryFn: () => portalApi.cis(params), enabled: open, staleTime: 30_000, retry: false, placeholderData: keepPreviousData });
  const items: DeviceValue[] = [...(assets.data?.items ?? []).map(assetDevice), ...(cis.data?.items ?? []).map(ciDevice)];
  const fetching = assets.isFetching || cis.isFetching;
  const more = (assets.data?.total ?? 0) > (assets.data?.items.length ?? 0) || (cis.data?.total ?? 0) > (cis.data?.items.length ?? 0);
  const firstCi = items.findIndex((i) => i.kind === 'ci');

  function pick(item: DeviceValue) {
    onChange(item);
    setQ('');
    setOpen(false);
  }

  return (
    <div ref={ref} className={cn('relative', className)} data-testid="device-picker" data-value={value ? `${value.kind}:${value.id}` : ''}>
      {value ? (
        <div className="flex items-center gap-2 rounded-lg border border-default bg-surface-2 px-3 min-h-[38px] text-[13px]" data-testid="device-picker-value">
          {value.kind === 'ci' ? <Server className="h-3.5 w-3.5 text-subtle shrink-0" aria-hidden /> : <Boxes className="h-3.5 w-3.5 text-subtle shrink-0" aria-hidden />}
          <span className="min-w-0 flex-1 truncate">
            <span className="font-medium">{value.label}</span>
            {value.sublabel && <span className="text-muted"> · {value.sublabel}</span>}
          </span>
          {!disabled && (
            <button type="button" onClick={() => onChange(null)} className="text-subtle hover:text-default inline-flex items-center justify-center h-8 w-8 -mr-2" aria-label="Remove the device" data-testid="device-picker-clear">
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ) : (
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-subtle" aria-hidden />
          <input
            disabled={disabled}
            className="input pl-9"
            placeholder={placeholder}
            value={q}
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-label="Affected device or system"
            data-testid="device-picker-input"
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQ(e.target.value);
              setOpen(true);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setOpen(true);
                setActive((a) => Math.min(a + 1, Math.max(0, items.length - 1)));
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              }
              if (e.key === 'Enter' && open && items[active]) {
                e.preventDefault();
                pick(items[active]);
              }
              if (e.key === 'Escape') setOpen(false);
            }}
          />
          {fetching && <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-subtle" aria-hidden />}
        </div>
      )}
      {open && !value && (
        <div className="absolute z-30 mt-1 w-full card shadow-lg max-h-72 overflow-y-auto py-1" role="listbox" data-testid="device-picker-list">
          {(assets.isError || cis.isError) && <div className="px-3 py-2 text-[12.5px] text-muted">The inventory is not available right now; you can still raise the ticket and name the device in the details.</div>}
          {!assets.isError && !cis.isError && !fetching && items.length === 0 && <div className="px-3 py-2 text-[12.5px] text-muted">{debounced ? 'Nothing in your inventory matches.' : siteId ? 'No devices on record for this site.' : 'No devices on record.'}</div>}
          {items.map((it, i) => (
            <div key={`${it.kind}:${it.id}`}>
              {(i === 0 || i === firstCi) && <div className="px-3 pt-1.5 pb-1 text-[10.5px] uppercase tracking-wide text-subtle font-semibold">{it.kind === 'asset' ? 'Assets' : 'Systems'}</div>}
              <button type="button" role="option" aria-selected={i === active} data-device={`${it.kind}:${it.id}`} onMouseEnter={() => setActive(i)} onClick={() => pick(it)} className={cn('w-full text-left px-3 py-2 flex items-center gap-2 min-h-[40px]', i === active && 'bg-surface-2')}>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] truncate">{it.label}</div>
                  {it.sublabel && <div className="text-[11.5px] text-muted truncate">{it.sublabel}</div>}
                </div>
              </button>
            </div>
          ))}
          {more && <div className="px-3 py-1.5 text-[11.5px] text-subtle">The first {PAGE} of each are listed; type a word to narrow the list.</div>}
        </div>
      )}
    </div>
  );
}
