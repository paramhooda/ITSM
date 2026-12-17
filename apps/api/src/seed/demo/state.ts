import { eq } from 'drizzle-orm';
import type { Permission } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { buildCtx, type Ctx } from '@/core/context';
import type { Principal } from '@/core/principal';
import { Rng } from './rng';
import { INDIA_HOLIDAY_CALENDAR, UK_HOLIDAY_CALENDAR } from '../holidays';

/** A node of the classification tree resolved by its label path. */
export interface ClassificationRef {
  /** The deepest node named (a root, a category or a leaf). */
  id: string;
  rootId: string;
  /** The root option key (`network`, `security_soc`), for the demo heuristics that group by service area. */
  rootKey: string;
  /** The `ticket_category` option key (`network__switch_incident`), null when the path names a root only. */
  categoryKey: string | null;
  /** The `ticket_category` id, null when the path names a root only. */
  categoryId: string | null;
  /** The `ticket_subcategory` id, null unless the path goes to a leaf. */
  subcategoryId: string | null;
  /** The leaf's option key (`chg_0045`), null unless the path goes to a leaf; the demo's routing heuristics read the commercial-first list by key. */
  subcategoryKey: string | null;
  pathLabel: string;
}

/** Resolved ids of configuration data created by the default seed. */
export interface Refs {
  option(type: string, key: string): string;
  optionRow(type: string, key: string): typeof schema.configOptions.$inferSelect;
  optionsOf(type: string): (typeof schema.configOptions.$inferSelect)[];
  /**
   * A classification node by its label path over the active loaded tree:
   * `['Network']` (a root, for scope items), `['Network', 'Firewall Incident']`
   * (a category) or `['Network', 'Firewall Incident', 'Firewall Down']` (a leaf).
   * Labels match case-insensitively; a path that names an inactive copy (the
   * Q10 duplicates) or nothing throws `default seed missing classification "…"`.
   */
  classification(path: string[]): ClassificationRef;
  team(key: string): string;
  /** The key of a team by id (the demo reads a catalog item's fulfilment team back as a key); throws for an unknown id. */
  teamKey(id: string): string;
  role(key: string): string;
  ciType(key: string): string;
  relType(key: string): string;
  kbCategory(key: string): string;
  /** A business calendar by its `key` (the three seeded ones and the demo's `cal_uk_business`). */
  calendar(key: string): string;
  /** An SLA policy by its `key` (`standard_9x5`, `gold_24x7`, `gold_9x5`, `silver_24x7`). */
  policy(key: string): string;
  catalogItem(key: string): typeof schema.catalogItems.$inferSelect;
  /** An approval workflow by its `key` (`customer_approval`, `service_manager_approval`, `cab_approval`). */
  workflow(key: string): string;
  /** The India Public Holidays calendar, by name. */
  holidayCalendarId: string | null;
  /** The UK Bank Holidays calendar the demo creates, by name; null until the contracts phase. */
  ukHolidayCalendarId: string | null;
}

export interface DemoUser {
  key: string;
  id: string;
  name: string;
  email: string;
  roleKey: string;
  teamKeys: string[];
  title: string;
}

export interface DemoSite {
  key: string;
  id: string;
  code: string;
  name: string;
  typeKey: string;
  /** Large sites get the full infrastructure topology. */
  size: 'large' | 'small';
  subnet: number;
}

export interface DemoContact {
  id: string;
  name: string;
  email: string;
  title: string;
  isPrimary: boolean;
  escalationLevel: number | null;
  userId: string | null;
}

export interface DemoPortalUser {
  id: string;
  name: string;
  email: string;
  roleKey: 'customer_admin' | 'customer_user';
  contactId: string;
  /** Holds portal:approve for the organisation: an administrator by role, or a user given the Customer approver role. */
  approver: boolean;
}

export interface DemoEntitlement {
  id: string;
  typeKey: string;
  contractId: string;
  quantity: number;
  unit: string;
}

export interface DemoContract {
  key: string;
  id: string;
  number: string;
  name: string;
  typeKey: string;
  status: string;
  startDate: string;
  endDate: string;
  serviceKeys: string[];
  siteKeys: string[];
  entitlements: DemoEntitlement[];
}

export interface DemoCustomer {
  key: string;
  id: string;
  code: string;
  name: string;
  short: string;
  industryKey: string;
  timezone: string;
  index: number;
  domains: { soc: boolean; amc: boolean; cloud: boolean; eus: boolean };
  sites: DemoSite[];
  contacts: DemoContact[];
  portalUsers: DemoPortalUser[];
  contracts: DemoContract[];
  /** Field engineers with explicit access to this customer. */
  fieldEngineerKeys: string[];
  cis: DemoCi[];
  assets: DemoAsset[];
}

export interface DemoCi {
  id: string;
  customerKey: string;
  siteKey: string | null;
  typeKey: string;
  name: string;
  hostname: string | null;
  ipAddress: string | null;
  monitoringRef: string | null;
  assetId: string | null;
  attributes: Record<string, unknown>;
}

export interface DemoAsset {
  id: string;
  tag: string;
  name: string;
  customerKey: string;
  siteKey: string | null;
  categoryKey: string;
  ciId: string | null;
}

export interface DemoService {
  key: string;
  id: string;
  name: string;
  domain: string;
  teamKey: string;
  /** The service's default ticket classification (a category on the incident tree), null for services without one. */
  classification: ClassificationRef | null;
}

export interface DemoState {
  now: Date;
  seedStartedAt: Date;
  rng: Rng;
  refs: Refs;
  admin: Principal;
  users: Map<string, DemoUser>;
  principals: Map<string, Principal>;
  /** The ten live customers every later phase (inventory, tickets, visits, knowledge, surveys) seeds work for. */
  customers: DemoCustomer[];
  /** The customer being set up and the prospect: real rows on the product path (details, sites, contacts, portal users, a draft contract) that no later phase touches, so they read as the stepper left them. */
  onboardingCustomers: DemoCustomer[];
  services: Map<string, DemoService>;
  counts: Record<string, number>;
  /** Ticket ids by plan key, filled by the ticket phase; `rootKey`/`categoryKey` are the classification option keys (empty when unclassified), `templateKey` the demo template. */
  tickets: Map<string, { id: string; number: string; customerKey: string; type: string; createdAt: Date; title: string; rootKey: string; categoryKey: string; templateKey?: string; ciId: string | null; siteKey: string | null; resolvedAt: Date | null; open: boolean; priorityKey: string }>;
  /** Field visit ids created by the field phase. */
  visits: { id: string; number: string; customerKey: string; ticketId: string | null }[];
  /** Knowledge article ids by key. */
  articles: Map<string, string>;
  /** Integration ids by key. */
  integrations: Map<string, string>;
  /** The CAB meetings the ticket phase held for high-risk changes before they started, by day; the change phase closes and backdates them. */
  cabHeld: Map<string, { id: string; at: Date }>;
}

export const SEED_REQUEST_ID = 'demo-seed';

export function ctxFor(state: DemoState, tx: Tx, who: Principal, source: Ctx['source'] = 'ui'): Ctx {
  void state;
  return buildCtx(who, tx, { requestId: SEED_REQUEST_ID, ip: null, userAgent: null, source });
}

export function adminCtx(state: DemoState, tx: Tx): Ctx {
  return ctxFor(state, tx, state.admin, 'system');
}

export function user(state: DemoState, key: string): DemoUser {
  const u = state.users.get(key);
  if (!u) throw new Error(`demo user ${key} missing`);
  return u;
}

export function principalOf(state: DemoState, key: string): Principal {
  const p = state.principals.get(key);
  if (!p) throw new Error(`principal ${key} not loaded`);
  return p;
}

export function customer(state: DemoState, key: string): DemoCustomer {
  const c = state.customers.find((x) => x.key === key) ?? state.onboardingCustomers.find((x) => x.key === key);
  if (!c) throw new Error(`demo customer ${key} missing`);
  return c;
}

export function service(state: DemoState, key: string): DemoService {
  const s = state.services.get(key);
  if (!s) throw new Error(`demo service ${key} missing`);
  return s;
}

/** Synthetic principal for integration-created tickets (looks like an API key principal). */
export function integrationPrincipal(name: string, apiKeyId: string, customerId: string | null): Principal {
  const perms: Permission[] = ['tenant:all', 'tickets:create', 'tickets:read', 'tickets:update', 'cmdb:read', 'integrations:events', 'soc:read'];
  return {
    id: apiKeyId,
    email: `apikey:${name.toLowerCase().replace(/\s+/g, '-')}`,
    name,
    phone: null,
    whatsappVerifiedAt: null,
    userType: 'msp',
    customerId,
    status: 'active',
    timezone: 'UTC',
    preferences: {},
    globalPermissions: new Set<Permission>(perms),
    customerPermissions: new Map(),
    customerScope: customerId ? [customerId] : 'all',
    roles: [],
    teams: [],
    areas: null,
    apiKeyId,
  };
}

export async function loadRefs(tx: Tx): Promise<Refs> {
  const options = await tx.select().from(schema.configOptions);
  const byTypeKey = new Map(options.map((o) => [`${o.type}:${o.key}`, o]));
  const byType = new Map<string, (typeof options)[number][]>();
  for (const o of options) byType.set(o.type, [...(byType.get(o.type) ?? []), o]);
  const teamRows = await tx.select().from(schema.teams);
  const teams = new Map(teamRows.map((t) => [t.key, t.id]));
  const teamKeys = new Map(teamRows.map((t) => [t.id, t.key]));
  const roles = new Map((await tx.select().from(schema.roles)).map((r) => [r.key, r.id]));
  const ciTypes = new Map((await tx.select().from(schema.ciTypes)).map((t) => [t.key, t.id]));
  const relTypes = new Map((await tx.select().from(schema.ciRelationshipTypes)).map((t) => [t.key, t.id]));
  const kbCats = new Map((await tx.select().from(schema.kbCategories)).map((c) => [c.key, c.id]));
  // Calendars, policies and workflows are addressed by key: an administrator may rename any of them before the demo loads.
  const keyed = <T extends { key: string | null; id: string }>(rows: T[]) => new Map(rows.filter((r) => r.key !== null).map((r) => [r.key as string, r.id]));
  const calendars = keyed(await tx.select({ key: schema.businessCalendars.key, id: schema.businessCalendars.id }).from(schema.businessCalendars));
  const policies = keyed(await tx.select({ key: schema.slaPolicies.key, id: schema.slaPolicies.id }).from(schema.slaPolicies));
  const catalog = new Map((await tx.select().from(schema.catalogItems)).map((c) => [c.key, c]));
  const workflows = keyed(await tx.select({ key: schema.approvalWorkflows.key, id: schema.approvalWorkflows.id }).from(schema.approvalWorkflows));
  const holidayCalendars = new Map((await tx.select({ id: schema.holidayCalendars.id, name: schema.holidayCalendars.name }).from(schema.holidayCalendars)).map((h) => [h.name, h.id]));
  const need = <T>(map: Map<string, T>, key: string, what: string): T => {
    const v = map.get(key);
    if (v === undefined) throw new Error(`default seed missing ${what} "${key}"`);
    return v;
  };
  const TREE = ['ticket_service_area', 'ticket_category', 'ticket_subcategory'];
  const classificationCache = new Map<string, ClassificationRef>();
  const classification = (path: string[]): ClassificationRef => {
    const pathLabel = path.join(' › ');
    const cached = classificationCache.get(pathLabel);
    if (cached) return cached;
    if (!path.length || path.length > TREE.length) throw new Error(`default seed missing classification "${pathLabel}" (a path names a root, a category or a leaf)`);
    let parentId: string | null = null;
    const nodes: (typeof options)[number][] = [];
    path.forEach((label, depth) => {
      const want = label.trim().toLowerCase();
      const candidates = (byType.get(TREE[depth]!) ?? []).filter((o) => o.label.trim().toLowerCase() === want && (depth === 0 ? true : o.parentId === parentId));
      const active = candidates.filter((o) => o.isActive);
      if (!active.length) throw new Error(`default seed missing classification "${pathLabel}"${candidates.length ? ' (only an inactive copy exists)' : ''}`);
      if (active.length > 1) throw new Error(`default seed classification "${pathLabel}" is ambiguous at "${label}" (${active.map((o) => o.key).join(', ')})`);
      nodes.push(active[0]!);
      parentId = active[0]!.id;
    });
    const ref: ClassificationRef = { id: nodes[nodes.length - 1]!.id, rootId: nodes[0]!.id, rootKey: nodes[0]!.key, categoryKey: nodes[1]?.key ?? null, categoryId: nodes[1]?.id ?? null, subcategoryId: nodes[2]?.id ?? null, subcategoryKey: nodes[2]?.key ?? null, pathLabel };
    classificationCache.set(pathLabel, ref);
    return ref;
  };
  return {
    option: (type, key) => need(byTypeKey, `${type}:${key}`, 'option').id,
    optionRow: (type, key) => need(byTypeKey, `${type}:${key}`, 'option'),
    optionsOf: (type) => byType.get(type) ?? [],
    classification,
    team: (key) => need(teams, key, 'team'),
    teamKey: (id) => need(teamKeys, id, 'team id'),
    role: (key) => need(roles, key, 'role'),
    ciType: (key) => need(ciTypes, key, 'CI type'),
    relType: (key) => need(relTypes, key, 'relationship type'),
    kbCategory: (key) => need(kbCats, key, 'KB category'),
    calendar: (key) => need(calendars, key, 'calendar'),
    policy: (key) => need(policies, key, 'SLA policy'),
    catalogItem: (key) => need(catalog, key, 'catalog item'),
    workflow: (key) => need(workflows, key, 'approval workflow'),
    holidayCalendarId: holidayCalendars.get(INDIA_HOLIDAY_CALENDAR) ?? null,
    ukHolidayCalendarId: holidayCalendars.get(UK_HOLIDAY_CALENDAR) ?? null,
  };
}

export async function findAdminUserId(tx: Tx, email: string): Promise<string> {
  const [row] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email.toLowerCase())).limit(1);
  if (!row) throw new Error(`administrator ${email} not found; run the default seed first`);
  return row.id;
}

// Keys of the seeded calendars and policies (apps/api/src/seed/catalog/sla.ts); the demo never matches a name.
export const CAL_24X7 = 'cal_24x7';
export const CAL_BUSINESS = 'cal_business_9x5';
export const CAL_EXTENDED = 'cal_extended';
/** The UK business calendar the demo creates for Crestline (key); its name is `CAL_UK_NAME`. */
export const CAL_UK = 'cal_uk_business';
export const CAL_UK_NAME = 'UK Business Hours (Mon-Fri 09:00-17:30 London)';
/** Standard 9x5: the platform default, business hours only, the policy most demo contracts run on. */
export const POLICY_STANDARD = 'standard_9x5';
/** Gold 24x7: the premium uplift (Meridian Bank, the SOC services, Sterling's hospital monitoring). */
export const POLICY_PREMIUM = 'gold_24x7';
/** Gold 9x5: tighter targets in business hours (Riverside University, Crestline Hotels on UK hours). */
export const POLICY_BUSINESS = 'gold_9x5';
/** Silver 24x7: round-the-clock clocks with wider targets (Northwind Pharma's plant). */
export const POLICY_SILVER = 'silver_24x7';
/** The 24x7 pair: every target runs on calendar time, so these contracts carry no support-hours calendar. */
export const POLICIES_24X7: readonly string[] = [POLICY_PREMIUM, POLICY_SILVER];
