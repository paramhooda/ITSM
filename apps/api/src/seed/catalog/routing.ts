import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { OPTION_SEEDS, TEAM_SEEDS } from '../options';
import { CLASSIFICATION_ROWS } from './rows';
import { once, hasStamp } from './stamps';
import teamsMapJson from './data/teams-map.json';

/**
 * Default routing (catalog defaults batch, commit 3; plan section 3.6).
 *
 * Requests follow the catalog item's team (commit 4 writes it from the request
 * master's assignment group through `TEAMS_MAP.groups`); incidents, problems and
 * changes follow seeded assignment rules, one per classification root, with the
 * overrides the operating model needs sorted before their root rule:
 *
 *   Incidents · <root>                        ticketTypes incident, problem; categoryIds = the root and its catalogs   15 rules
 *   Incidents · Network › Firewall, VPN       -> Network Security & Firewall                                       2 overrides
 *   Incidents · Managed Hosting › Storage     -> Storage, Backup & DR
 *   Changes · Commercial-first activities     subcategoryIds = the 28 commercial_first change activities -> Service Desk (Q24)
 *   Changes · Network › Firewall, IDS & DDoS  -> Network Security & Firewall
 *   Changes · <main>                          ticketTypes change; categoryIds = the main and its subs                19 rules
 *
 * A root rule names the root itself beside its catalogs, so a ticket classified
 * to the area alone (the portal's *Not sure*: the root in `category_id`) routes
 * with the catalogs under it instead of falling through to the contract team or
 * the service-desk fallback (`evaluateAssignment` matches a rule's `categoryIds`
 * against the ticket's classification and its ancestors). Rules seeded before
 * the root was named get it through the stamped upgrade `assignment_rules_v2`,
 * which touches only a root rule whose categories are still exactly the seeded
 * catalog set (a rule an administrator re-scoped is left alone).
 *
 * Rules are named by scope only: the team is a column on the Assignment rules
 * page, so a re-routed rule's name never lies. They are seeded once, under the
 * stamp `assignment_rules_v1` (the table has no key and names are not unique, so
 * insert-if-missing by name would re-create a renamed or deleted rule); after
 * that the administrator renames, reorders, re-routes or deletes them freely and
 * nothing comes back. On an installation that already holds rules the seeded
 * ones sort after them. No conditionless last rule is seeded: the service-desk
 * fallback lives in `evaluateAssignment` behind `tickets.fallback_team_key` and
 * `tickets.fallback_ticket_types`, so the service and contract teams keep
 * their turn. Every key here is checked against the trees and `TEAM_SEEDS` when
 * the module loads, so a drifted data file fails the start, never silently
 * seeds a rule with no categories.
 */

interface TeamsMapFile {
  groups: Record<string, string>;
  incidentRoots: Record<string, string>;
  incidentOverrides: { root: string; label: string; categories: string[]; team: string }[];
  changeMains: Record<string, string>;
  changeOverrides: { root: string; label: string; categories: string[]; team: string }[];
  commercialFirst: { label: string; team: string };
}

/** The 25 → 13 group map and the root → team tables (`data/teams-map.json`). */
export const TEAMS_MAP = teamsMapJson as unknown as TeamsMapFile;

export interface AssignmentRuleSpec {
  name: string;
  teamKey: string;
  /** `rootKey`: the service area or change main a root rule covers; seeded into `categoryIds` beside `categoryKeys`. */
  conditions: { ticketTypes: string[]; rootKey?: string; categoryKeys?: string[]; subcategoryKeys?: string[] };
}

const TEAM_KEYS = new Set(TEAM_SEEDS.map((t) => t.key));
const ROOT_LABELS = new Map<string, string>([...CLASSIFICATION_ROWS.roots, ...OPTION_SEEDS.ticket_service_area].map((r) => [r.key, r.label]));
const CATEGORY_KEYS = new Set([...CLASSIFICATION_ROWS.categories, ...OPTION_SEEDS.ticket_category].map((c) => c.key));

function fail(msg: string): never {
  throw new Error(`catalog defaults (routing): ${msg}`);
}

/**
 * Every category under a root that the rule's ticket types can carry: the
 * generated ones and the platform rows of options.ts (the AMC categories). A
 * shared root such as Network holds incident catalogs and activity subs; the
 * incident rule lists the catalogs, the change rule the subs, so the rule reads
 * as its scope on the Assignment rules page. A node with no `appliesTo` is open
 * to every type and is listed on both.
 */
function categoriesUnder(root: string, ticketTypes: string[]): string[] {
  const rows = [...CLASSIFICATION_ROWS.categories, ...OPTION_SEEDS.ticket_category].filter((c) => c.parent === root);
  const keys = rows.filter((c) => !c.appliesTo?.length || c.appliesTo.some((t) => ticketTypes.includes(t))).map((c) => c.key);
  if (!keys.length) fail(`root ${root} has no categories for ${ticketTypes.join(', ')}`);
  return keys;
}

function team(key: string, where: string): string {
  if (!TEAM_KEYS.has(key)) fail(`${where} names team ${key}, which TEAM_SEEDS does not define`);
  return key;
}

function rootLabel(root: string): string {
  const label = ROOT_LABELS.get(root);
  if (!label) fail(`root ${root} is not in the trees`);
  return label;
}

function categories(keys: string[], where: string): string[] {
  for (const k of keys) if (!CATEGORY_KEYS.has(k)) fail(`${where} names category ${k}, which is not in the trees`);
  return keys;
}

/** The change activities the master marks commercial-first (`metadata.processRoute`), routed to the Service Desk by one rule. */
export const COMMERCIAL_FIRST_LEAF_KEYS: string[] = CLASSIFICATION_ROWS.leaves.filter((l) => l.metadata.processRoute === 'commercial_first').map((l) => l.key);

function buildSpecs(): AssignmentRuleSpec[] {
  const specs: AssignmentRuleSpec[] = [];
  // Incidents and problems: the override rules sit immediately before their root rule.
  for (const [root, teamKey] of Object.entries(TEAMS_MAP.incidentRoots)) {
    const label = rootLabel(root);
    for (const o of TEAMS_MAP.incidentOverrides.filter((x) => x.root === root)) {
      specs.push({ name: `Incidents · ${label} › ${o.label}`, teamKey: team(o.team, `incident override ${o.label}`), conditions: { ticketTypes: ['incident', 'problem'], categoryKeys: categories(o.categories, `incident override ${o.label}`) } });
    }
    specs.push({ name: `Incidents · ${label}`, teamKey: team(teamKey, `incident root ${root}`), conditions: { ticketTypes: ['incident', 'problem'], rootKey: root, categoryKeys: categoriesUnder(root, ['incident', 'problem']) } });
  }
  // Changes: the commercial-first rule crosses every main, so it leads; then each main with its overrides first.
  if (!COMMERCIAL_FIRST_LEAF_KEYS.length) fail('no change activity is marked commercial_first');
  specs.push({ name: `Changes · ${TEAMS_MAP.commercialFirst.label}`, teamKey: team(TEAMS_MAP.commercialFirst.team, 'commercial-first rule'), conditions: { ticketTypes: ['change'], subcategoryKeys: COMMERCIAL_FIRST_LEAF_KEYS } });
  for (const [main, teamKey] of Object.entries(TEAMS_MAP.changeMains)) {
    const label = rootLabel(main);
    for (const o of TEAMS_MAP.changeOverrides.filter((x) => x.root === main)) {
      specs.push({ name: `Changes · ${label} › ${o.label}`, teamKey: team(o.team, `change override ${o.label}`), conditions: { ticketTypes: ['change'], categoryKeys: categories(o.categories, `change override ${o.label}`) } });
    }
    specs.push({ name: `Changes · ${label}`, teamKey: team(teamKey, `change main ${main}`), conditions: { ticketTypes: ['change'], rootKey: main, categoryKeys: categoriesUnder(main, ['change']) } });
  }
  for (const o of [...TEAMS_MAP.incidentOverrides, ...TEAMS_MAP.changeOverrides]) if (!ROOT_LABELS.has(o.root)) fail(`override ${o.label} names root ${o.root}, which is not in the trees`);
  for (const t of Object.values(TEAMS_MAP.groups)) team(t, 'the assignment-group map');
  return specs;
}

/** The 38 rules in seed order (17 incident/problem, 21 change). */
export const ASSIGNMENT_RULE_SPECS: AssignmentRuleSpec[] = buildSpecs();

export const ASSIGNMENT_RULES_STAMP = 'assignment_rules_v1';
/** The root rules name their root beside the catalogs (a root-only ticket routes with the area). */
export const ASSIGNMENT_RULES_ROOTS_STAMP = 'assignment_rules_v2';

async function idsByKey(tx: Tx, type: string, keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < keys.length; i += 500) {
    const rows = await tx.select({ id: schema.configOptions.id, key: schema.configOptions.key }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), inArray(schema.configOptions.key, keys.slice(i, i + 500))));
    for (const r of rows) out.set(r.key, r.id);
  }
  return out;
}

/**
 * Seeds the routing rules once (stamp `assignment_rules_v1`), in spec order,
 * after any rule the installation already holds. Category and leaf keys resolve
 * to ids from the loaded trees; a key that resolves to nothing throws, because
 * the data files are generated together. Returns whether the rules were seeded
 * on this start.
 */
export async function seedAssignmentRules(tx: Tx): Promise<{ applied: boolean; total: number }> {
  const { applied } = await once(tx, ASSIGNMENT_RULES_STAMP, async () => {
    const teams = new Map((await tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams).where(inArray(schema.teams.key, [...TEAM_KEYS]))).map((t) => [t.key, t.id]));
    const ids = await specIds(tx);
    const [{ max }] = await tx.select({ max: sql<number>`coalesce(max(${schema.assignmentRules.sortOrder}), 0)::int` }).from(schema.assignmentRules);
    let order = Number(max ?? 0);
    for (const spec of ASSIGNMENT_RULE_SPECS) {
      const teamId = teams.get(spec.teamKey) ?? fail(`rule "${spec.name}" names team ${spec.teamKey}, which is not seeded`);
      order += 10;
      const conditions: Record<string, unknown> = { ticketTypes: spec.conditions.ticketTypes };
      const categoryIds = ruleCategoryIds(spec, ids);
      if (categoryIds) conditions.categoryIds = categoryIds;
      if (spec.conditions.subcategoryKeys) conditions.subcategoryIds = ids.resolve(ids.leaves, spec.conditions.subcategoryKeys, 'leaf', spec.name);
      await tx.insert(schema.assignmentRules).values({ name: spec.name, sortOrder: order, conditions, teamId, strategy: 'team', isActive: true });
    }
    return { rules: ASSIGNMENT_RULE_SPECS.length };
  });
  return { applied, total: ASSIGNMENT_RULE_SPECS.length };
}

interface SpecIds {
  roots: Map<string, string>;
  categories: Map<string, string>;
  leaves: Map<string, string>;
  resolve: (map: Map<string, string>, keys: string[], type: string, rule: string) => string[];
}

/** The ids every spec's keys resolve to (roots, categories, leaves), failing on a key the trees did not seed. */
async function specIds(tx: Tx): Promise<SpecIds> {
  const roots = await idsByKey(tx, 'ticket_service_area', [...new Set(ASSIGNMENT_RULE_SPECS.flatMap((s) => (s.conditions.rootKey ? [s.conditions.rootKey] : [])))]);
  const categories = await idsByKey(tx, 'ticket_category', [...new Set(ASSIGNMENT_RULE_SPECS.flatMap((s) => s.conditions.categoryKeys ?? []))]);
  const leaves = await idsByKey(tx, 'ticket_subcategory', [...new Set(ASSIGNMENT_RULE_SPECS.flatMap((s) => s.conditions.subcategoryKeys ?? []))]);
  const resolve = (map: Map<string, string>, keys: string[], type: string, rule: string) => keys.map((k) => map.get(k) ?? fail(`rule "${rule}" names ${type} ${k}, which is not seeded`));
  return { roots, categories, leaves, resolve };
}

/** A spec's `categoryIds` condition: the root first (when the rule covers one), then its catalogs; undefined for a rule on leaves alone. */
function ruleCategoryIds(spec: AssignmentRuleSpec, ids: SpecIds): string[] | undefined {
  if (!spec.conditions.rootKey && !spec.conditions.categoryKeys) return undefined;
  const root = spec.conditions.rootKey ? ids.resolve(ids.roots, [spec.conditions.rootKey], 'root', spec.name) : [];
  return [...root, ...(spec.conditions.categoryKeys ? ids.resolve(ids.categories, spec.conditions.categoryKeys, 'category', spec.name) : [])];
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));

/**
 * Adds the root id to every seeded root rule that still names exactly the seeded
 * catalog set (whatever its name, team or order now: those are the administrator's
 * to change); a rule whose categories were re-scoped is left as it stands. Returns
 * the number of rules changed. On a fresh database the rules are seeded with the
 * root already named, so this finds nothing to do.
 */
export async function addRootsToSeededRules(tx: Tx): Promise<number> {
  const ids = await specIds(tx);
  const rules = await tx.select({ id: schema.assignmentRules.id, conditions: schema.assignmentRules.conditions }).from(schema.assignmentRules);
  let updated = 0;
  for (const spec of ASSIGNMENT_RULE_SPECS) {
    if (!spec.conditions.rootKey || !spec.conditions.categoryKeys) continue;
    const rootId = ids.resolve(ids.roots, [spec.conditions.rootKey], 'root', spec.name)[0]!;
    const catalogs = ids.resolve(ids.categories, spec.conditions.categoryKeys, 'category', spec.name);
    for (const rule of rules) {
      const c = (rule.conditions ?? {}) as { ticketTypes?: unknown; categoryIds?: unknown };
      const types = Array.isArray(c.ticketTypes) ? c.ticketTypes.map(String) : [];
      const cats = Array.isArray(c.categoryIds) ? c.categoryIds.map(String) : [];
      if (!sameSet(types, spec.conditions.ticketTypes) || !sameSet(cats, catalogs)) continue;
      await tx.update(schema.assignmentRules).set({ conditions: { ...(rule.conditions as Record<string, unknown>), categoryIds: [rootId, ...cats] } }).where(eq(schema.assignmentRules.id, rule.id));
      updated += 1;
    }
  }
  return updated;
}

/** The stamped upgrade `assignment_rules_v2`: runs `addRootsToSeededRules` once per installation (after the rules themselves are seeded). */
export async function upgradeAssignmentRuleRoots(tx: Tx): Promise<{ applied: boolean; updated: number }> {
  const { applied, detail } = await once(tx, ASSIGNMENT_RULES_ROOTS_STAMP, async () => ({ updated: await addRootsToSeededRules(tx) }));
  return { applied, updated: Number(detail?.updated ?? 0) };
}

/** Whether the routing rules were seeded on this installation (the log line and the tests read it). */
export const assignmentRulesSeeded = (tx: Tx) => hasStamp(tx, ASSIGNMENT_RULES_STAMP);
