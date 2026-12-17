import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { HEAVY_OPTION_TYPES, enforcementOf, lifecycleSettingsOf, type Enforcement, type LifecycleSettings } from '@itsm/shared';
import { get, ApiError } from '@/api/client';
import { useAuthStore } from '@/stores/auth';

export interface ConfigOption {
  id: string;
  type: string;
  key: string;
  label: string;
  description?: string | null;
  parentId?: string | null;
  domain: string;
  statusCategory?: string | null;
  pausesSla: boolean;
  level?: number | null;
  color?: string | null;
  icon?: string | null;
  sortOrder: number;
  isDefault: boolean;
  isSystem: boolean;
  isActive: boolean;
  appliesTo: string[];
  metadata: Record<string, unknown>;
  /** Ancestors first (root, then category for a leaf); present on rows that came through the tree routes. */
  path?: { id: string; label: string }[];
  /** "Root › Category › Leaf" as the API prints it; present on rows that came through the tree routes. */
  pathLabel?: string;
}

/** One node of the classification tree as `/config/options/search`, `/children` and `/:id` return it. */
export interface OptionSearchHit {
  id: string;
  type: string;
  key: string;
  label: string;
  parentId: string | null;
  domain: string;
  appliesTo: string[];
  isActive: boolean;
  metadata: Record<string, unknown>;
  path: { id: string; label: string }[];
  pathLabel: string;
}

/** A tree hit as a `ConfigOption`, so labels, badges and pickers read either shape. */
export const hitToOption = (h: OptionSearchHit): ConfigOption => ({ id: h.id, type: h.type, key: h.key, label: h.label, parentId: h.parentId, domain: h.domain, pausesSla: false, sortOrder: 0, isDefault: false, isSystem: false, isActive: h.isActive, appliesTo: h.appliesTo, metadata: h.metadata ?? {}, path: h.path, pathLabel: h.pathLabel });

// ---------------------------------------------------------------- ids not in lookups (the leaves)
// `/config/lookups` leaves the heavy types out (HEAVY_OPTION_TYPES: the 1,467 incident types and change activities).
// A leaf id met in a ticket row, a saved view or a filter chip is resolved once through `GET /config/options/:id`
// and kept here for the session; `byId` reads this cache synchronously and starts the fetch when the id is new.
const optionCache = new Map<string, ConfigOption | null>();
const optionPending = new Set<string>();
const optionListeners = new Set<() => void>();
let optionVersion = 0;
const notifyOptionCache = () => {
  optionVersion++;
  for (const l of optionListeners) l();
};
const subscribeOptionCache = (l: () => void) => {
  optionListeners.add(l);
  return () => {
    optionListeners.delete(l);
  };
};
const optionSnapshot = () => optionVersion;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fetches one option by id into the session cache (idempotent); a 404 is remembered so the id is not asked again. */
export function fetchOptionById(id: string): void {
  if (!UUID_RE.test(id) || optionCache.has(id) || optionPending.has(id)) return;
  optionPending.add(id);
  get<OptionSearchHit>(`/config/options/${id}`)
    .then((h) => optionCache.set(id, hitToOption(h)))
    .catch((e: unknown) => {
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) optionCache.set(id, null);
    })
    .finally(() => {
      optionPending.delete(id);
      notifyOptionCache();
    });
}
/** Puts rows the page already fetched (search hits, children) into the same cache so `byId` finds them without a request. */
export function rememberOptions(rows: (OptionSearchHit | ConfigOption)[]) {
  let changed = false;
  for (const r of rows) {
    if (optionCache.get(r.id)) continue;
    optionCache.set(r.id, 'pathLabel' in r && r.pathLabel !== undefined ? (r as ConfigOption) : hitToOption(r as OptionSearchHit));
    changed = true;
  }
  if (changed) notifyOptionCache();
}
/**
 * Drops every cached row (and every remembered miss) so a label, parent or status an administrator
 * just changed on Option lists is read again; `byId` re-fetches an id the next time it is asked.
 */
export function clearOptionCache() {
  if (optionCache.size === 0) return;
  optionCache.clear();
  notifyOptionCache();
}
/** True for an option type `/config/lookups` does not carry. */
export const isHeavyOptionType = (type: string) => (HEAVY_OPTION_TYPES as readonly string[]).includes(type);

export interface Lookups {
  options: Record<string, ConfigOption[]>;
  teams: { id: string; key: string; name: string; teamType: string }[];
  ciTypes: { id: string; key: string; name: string; icon?: string | null; color?: string | null; attributeSchema: Record<string, unknown>[] }[];
  relationshipTypes: { id: string; key: string; name: string; inverseName: string }[];
  slaPolicies: { id: string; name: string; isDefault: boolean }[];
  calendars: { id: string; name: string; timezone: string; is24x7: boolean; dayMinutes: number }[];
  services: { id: string; key: string; name: string; domain: string; categoryId?: string | null }[];
  settings: Record<string, unknown>;
}

/**
 * All configurable option lists in one cached call (used by forms, filters and badges). A customer (portal) user
 * receives the portal subset only (`PORTAL_LOOKUP_OPTION_TYPES`: statuses, priorities, impacts, urgencies, closure
 * codes and asset categories, labels only; `platform.*` and `portal.*` settings; empty teams, services, CI types,
 * relationship types, policies and calendars), so a portal page reads anything else through `/portal/options`
 * (`portalApi.options`); every accessor below returns an empty list or `undefined` for what the subset leaves out.
 */
export function useLookups() {
  const q = useQuery({ queryKey: ['lookups'], queryFn: () => get<Lookups>('/config/lookups'), staleTime: 5 * 60_000 });
  // Re-render when a lazily fetched option lands, so a chip that read "…" shows its label.
  useSyncExternalStore(subscribeOptionCache, optionSnapshot, optionSnapshot);
  const options = (type: string, opts?: { ticketType?: string; domain?: string; parentId?: string | null; includeInactive?: boolean }) => {
    const list = q.data?.options[type] ?? [];
    return list.filter((o) => {
      if (!opts?.includeInactive && !o.isActive) return false;
      if (opts?.ticketType && o.appliesTo.length && !o.appliesTo.includes(opts.ticketType)) return false;
      if (opts?.domain && o.domain !== 'general' && o.domain !== opts.domain) return false;
      if (opts?.parentId !== undefined && o.parentId !== opts.parentId) return false;
      return true;
    });
  };
  /**
   * The option for an id: from lookups, else from the session cache of tree nodes, else `undefined` while
   * `GET /config/options/:id` runs (the hook re-renders when it lands). Ids never asked before start a fetch here;
   * ids the API does not know are remembered as missing.
   */
  const byId = (id?: string | null) => {
    if (!id || !q.data) return undefined;
    for (const list of Object.values(q.data.options)) {
      const hit = list.find((o) => o.id === id);
      if (hit) return hit;
    }
    const cached = optionCache.get(id);
    if (cached !== undefined) return cached ?? undefined;
    fetchOptionById(id);
    return undefined;
  };
  const byKey = (type: string, key: string) => q.data?.options[type]?.find((o) => o.key === key);
  const team = (id?: string | null) => q.data?.teams.find((t) => t.id === id);
  const service = (id?: string | null) => q.data?.services.find((s) => s.id === id);
  const ciType = (id?: string | null) => q.data?.ciTypes.find((t) => t.id === id);
  return { ...q, lookups: q.data, options, byId, byKey, team, service, ciType };
}

/** Browse and search parameters shared by the tree hooks. */
export interface OptionTreeOpts {
  /** Slice by `appliesTo` (an empty `appliesTo` applies to every type). */
  ticketType?: string;
  includeInactive?: boolean;
  enabled?: boolean;
}

/**
 * The options of one type under one parent (`GET /config/options/children`): the roots (`ticket_service_area`,
 * parentId null), the categories of a root, the leaves of a category; `parentId` null on `ticket_category` returns
 * the parentless rows (the "Uncategorised" group). Cached five minutes per parent and slice; `enabled: false` waits.
 */
export function useOptionChildren(type: string, parentId: string | null | undefined, opts: OptionTreeOpts = {}) {
  const enabled = opts.enabled !== false && parentId !== undefined;
  return useQuery({
    queryKey: ['config', 'options', 'children', type, parentId ?? null, opts.ticketType ?? null, !!opts.includeInactive],
    queryFn: async () => {
      const rows = await get<OptionSearchHit[]>('/config/options/children', { type, parentId: parentId ?? undefined, ticketType: opts.ticketType, includeInactive: opts.includeInactive ? true : undefined });
      return rows;
    },
    enabled,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * Text search over the classification tree (`GET /config/options/search`): roots, categories and leaves, or the
 * `types` given, each hit with its path. Runs once the text has at least one character; `parentId` limits the
 * hits to the node's children and grandchildren.
 */
export function useOptionSearch(q: string, opts: OptionTreeOpts & { types?: string[]; parentId?: string | null; limit?: number } = {}) {
  const text = q.trim();
  const enabled = opts.enabled !== false && text.length > 0;
  return useQuery({
    queryKey: ['config', 'options', 'search', text, opts.ticketType ?? null, (opts.types ?? []).join(','), opts.parentId ?? null, opts.limit ?? 25, !!opts.includeInactive],
    queryFn: async () => {
      const rows = await get<OptionSearchHit[]>('/config/options/search', { q: text, ticketType: opts.ticketType, types: opts.types?.length ? opts.types.join(',') : undefined, parentId: opts.parentId ?? undefined, limit: opts.limit, includeInactive: opts.includeInactive ? true : undefined });
      rememberOptions(rows);
      return rows;
    },
    enabled,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** One option with its parent chain (`GET /config/options/:id`), for a leaf the page holds only the id of. */
export function useOptionPath(id: string | null | undefined) {
  return useQuery({
    queryKey: ['config', 'options', 'one', id ?? null],
    queryFn: async () => {
      const hit = await get<OptionSearchHit>(`/config/options/${id}`);
      rememberOptions([hit]);
      return hit;
    },
    enabled: !!id && UUID_RE.test(id),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** A stable `byId`-like resolver for callbacks (memoised on the lookups data and the option cache version). */
export function useOptionResolver() {
  const { byId, data } = useLookups();
  const version = useSyncExternalStore(subscribeOptionCache, optionSnapshot, optionSnapshot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useCallback((id?: string | null) => byId(id), [data, version]);
}

/**
 * The lifecycle rules an administrator can change (Administration → Settings, the Tickets and Approvals groups), read
 * the way the API's `loadLifecycleSettings` reads them: the parser and the shipped defaults (strict, always, true,
 * true, return, all) live in `@itsm/shared` so the two sides cannot drift. The transition profile filters the status
 * menu and the board drops; the reason rule marks the pending dialog's Reason field; the two comment rules mark the
 * cancel and reopen dialogs.
 */
export type { LifecycleSettings };
export { lifecycleSettingsOf };
/** Whether a wait on `waitingOn` needs a written reason under the setting (every wait under the shipped `always`). */
export const reasonRequiredFor = (s: LifecycleSettings, waitingOn: string | null | undefined) => s.pendingReasonRequired === 'always' || (s.pendingReasonRequired === 'customer' && waitingOn === 'customer');
export function useLifecycleSettings(): LifecycleSettings {
  const { lookups } = useLookups();
  return lifecycleSettingsOf(lookups?.settings);
}

/**
 * The enforcement registry read over the lookups' settings (`enforcementOf`: a missing or malformed row reads as the
 * shipped default), so a form draws the same required marks and the same "Missing: …" line the API refuses with. A
 * customer principal's lookups carry no `enforcement.*` key (the portal keeps `portal.issue_form.*`), so for them every
 * rule reads as the default and the portal forms never ask this hook.
 */
export function useEnforcement(): Enforcement {
  const { lookups } = useLookups();
  return useMemo(() => enforcementOf(lookups?.settings), [lookups?.settings]);
}

export function useEngineers() {
  return useQuery({ queryKey: ['engineers'], queryFn: () => get<{ id: string; name: string; email: string; title?: string | null; teamIds: string[] }[]>('/iam/directory/engineers'), staleTime: 60_000 });
}

/** A row of the minimal customer picker (`GET /customers?fields=min`): the state fields let a form say "still being set up" the moment the customer is known. */
export interface CustomerLookupItem {
  id: string;
  code: string;
  name: string;
  onboardingCompletedAt: string | null;
  statusKey: string | null;
  live: boolean;
}

/**
 * The MSP-wide customer picker. `live: true` hides the customers still being set up and the prospects
 * (`enforcement.customer_live_before_tickets` = `all`); only the ticket form passes it, and only under that value, so
 * assets, CIs, visits and contracts can still be attached to a customer being set up.
 */
export function useCustomersLookup(opts: { live?: boolean } = {}) {
  // Customer (portal) users never need the MSP-wide customer picker.
  const isCustomer = useAuthStore((s) => s.user?.userType === 'customer');
  const live = opts.live === true;
  return useQuery({ queryKey: ['customers', 'lookup', live ? 'live' : 'all'], queryFn: () => get<{ items: CustomerLookupItem[] }>('/customers', { pageSize: 500, sort: 'name', order: 'asc', fields: 'min', ...(live ? { live: 'true' } : {}) }), staleTime: 60_000, enabled: !isCustomer });
}
