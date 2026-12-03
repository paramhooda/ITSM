import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { LEGACY_CATEGORY_MAP, LEGACY_SUBCATEGORY_MAP, AMC_LEGACY_CATEGORY_KEYS, AMC_LEGACY_SUBCATEGORY_KEYS } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { once } from './stamps';

/**
 * Stamped upgrades for an installation that started before the catalog masters
 * became the defaults. Each runs once (`seed_stamps`) and touches only rows still
 * at the old seed value, so an administrator's edit survives. On a fresh database
 * nothing legacy exists: the stamps find nothing, write themselves and are done.
 *
 * Legacy rows are never deleted (`deleteOption` refuses system rows anyway and
 * historical tickets keep their labels). What happens to them:
 *
 * - the eight AMC categories and their three leaves stay active, re-parented
 *   under the platform root `amc_field` (the field module uses them);
 * - the nine platform workplace catalog items move to `End User Computing › Workplace`;
 * - every other legacy category and subcategory is deactivated when nothing
 *   references it, and a referenced category is gathered under the platform root
 *   `legacy` ("Legacy classification") so it stays reachable in the picker and
 *   reads "Legacy classification › Network" wherever a path is shown;
 * - the four legacy change templates and stored integration rules are re-pointed
 *   from legacy keys and ids to the new tree through the two legacy maps.
 *
 * Moving historical tickets onto the new tree is an explicit command
 * (`db:remap-legacy`, a later commit), never a side effect of a restart.
 */

const AMC_CATEGORIES = new Set<string>(AMC_LEGACY_CATEGORY_KEYS);
const AMC_LEAVES = new Set<string>(AMC_LEGACY_SUBCATEGORY_KEYS);
/** The nine platform workplace requests and the legacy categories they pointed at. */
export const WORKPLACE_ITEM_KEYS = ['access_request', 'new_user', 'software_install', 'config_change', 'backup_restore', 'new_device', 'certificate_renewal', 'report_request', 'maintenance_request'];
const WORKPLACE_LEGACY_CATEGORIES = ['access', 'software', 'network', 'backup', 'hardware'];
export const WORKPLACE_SUB_KEY = 'end_user_computing__workplace';
/** The four legacy change templates: legacy category key -> the activity sub they classify under now. */
export const LEGACY_TEMPLATE_CATEGORIES: Record<string, { from: string; to: string }> = {
  fw_patch: { from: 'network', to: 'network__firewall' },
  server_patching: { from: 'server', to: 'server__os_administration' },
  switch_port_change: { from: 'network', to: 'network__switch' },
  cert_renewal: { from: 'software', to: 'server__web_server' },
};

type OptionRow = { id: string; type: string; key: string; parentId: string | null; isActive: boolean };

async function optionId(tx: Tx, type: string, key: string): Promise<string | null> {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  return row?.id ?? null;
}

/** The legacy rows still present: system rows of the two types whose keys are in the legacy maps (the AMC set excluded when asked). */
async function legacyRows(tx: Tx, includeAmc: boolean): Promise<OptionRow[]> {
  const catKeys = Object.keys(LEGACY_CATEGORY_MAP).filter((k) => includeAmc || !AMC_CATEGORIES.has(k));
  const subKeys = Object.keys(LEGACY_SUBCATEGORY_MAP).filter((k) => includeAmc || !AMC_LEAVES.has(k));
  const sel = { id: schema.configOptions.id, type: schema.configOptions.type, key: schema.configOptions.key, parentId: schema.configOptions.parentId, isActive: schema.configOptions.isActive };
  const cats = await tx.select(sel).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_category'), eq(schema.configOptions.isSystem, true), inArray(schema.configOptions.key, catKeys)));
  const subs = await tx.select(sel).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_subcategory'), eq(schema.configOptions.isSystem, true), inArray(schema.configOptions.key, subKeys)));
  // A legacy subcategory counts only under a legacy category: an administrator's own `restore` under a new catalog is theirs.
  const catIds = new Set(cats.map((c) => c.id));
  return [...cats, ...subs.filter((s) => s.parentId && catIds.has(s.parentId))];
}

/** Legacy ids referenced anywhere a classification id or key can be stored. */
async function referencedIds(tx: Tx, rows: OptionRow[]): Promise<Set<string>> {
  const ids = rows.map((r) => r.id);
  const referenced = new Set<string>();
  if (!ids.length) return referenced;
  const add = (v: string | null | undefined) => {
    if (v && ids.includes(v)) referenced.add(v);
  };
  for (const t of await tx.select({ c: schema.tickets.categoryId, s: schema.tickets.subcategoryId }).from(schema.tickets).where(or(inArray(schema.tickets.categoryId, ids), inArray(schema.tickets.subcategoryId, ids)))) {
    add(t.c);
    add(t.s);
  }
  for (const s of await tx.select({ c: schema.services.defaultTicketCategoryId }).from(schema.services).where(inArray(schema.services.defaultTicketCategoryId, ids))) add(s.c);
  for (const i of await tx.select({ c: schema.catalogItems.ticketCategoryId }).from(schema.catalogItems).where(inArray(schema.catalogItems.ticketCategoryId, ids))) add(i.c);
  for (const t of await tx.select({ c: schema.changeTemplates.categoryId, s: schema.changeTemplates.subcategoryId }).from(schema.changeTemplates).where(or(inArray(schema.changeTemplates.categoryId, ids), inArray(schema.changeTemplates.subcategoryId, ids)))) {
    add(t.c);
    add(t.s);
  }
  for (const s of await tx.select({ c: schema.scopeItems.ticketCategoryId }).from(schema.scopeItems).where(inArray(schema.scopeItems.ticketCategoryId, ids))) add(s.c);
  // JSON carriers: ids and keys inside rule conditions, integration rules and settings.
  const texts: string[] = [];
  for (const r of await tx.select({ j: sql<string>`${schema.assignmentRules.conditions}::text` }).from(schema.assignmentRules)) texts.push(r.j);
  for (const r of await tx.select({ j: sql<string>`${schema.integrations.rules}::text` }).from(schema.integrations)) texts.push(r.j);
  for (const r of await tx.select({ j: sql<string>`${schema.systemSettings.value}::text` }).from(schema.systemSettings)) texts.push(r.j);
  for (const row of rows) {
    if (referenced.has(row.id)) continue;
    const keyToken = `"${row.key}"`;
    if (texts.some((t) => t.includes(row.id) || t.includes(keyToken))) referenced.add(row.id);
  }
  return referenced;
}

/**
 * `legacy_categories_v1`: AMC categories under `amc_field`, the nine workplace
 * items on the Workplace sub, unused legacy rows deactivated, referenced legacy
 * categories gathered under the `legacy` root (created only when needed).
 */
export async function applyLegacyCategoryUpgrade(tx: Tx) {
  return once(tx, 'legacy_categories_v1', async () => {
    const detail: Record<string, unknown> = { amcReparented: 0, amcAppliesTo: 0, workplaceRepointed: 0, legacyRows: 0, deactivated: 0, referencedCategories: [] as string[], legacyRootCreated: false };

    const amcRoot = await optionId(tx, 'ticket_service_area', 'amc_field');
    if (!amcRoot) throw new Error('catalog defaults: the platform root amc_field is not seeded (options.ts must list it before the upgrade runs)');
    const amcKeys = [...AMC_CATEGORIES];
    const reparented = await tx
      .update(schema.configOptions)
      .set({ parentId: amcRoot })
      .where(and(eq(schema.configOptions.type, 'ticket_category'), inArray(schema.configOptions.key, amcKeys), isNull(schema.configOptions.parentId)))
      .returning({ id: schema.configOptions.id });
    detail.amcReparented = reparented.length;
    const applies = await tx
      .update(schema.configOptions)
      .set({ appliesTo: ['incident', 'request'] })
      .where(and(eq(schema.configOptions.type, 'ticket_category'), inArray(schema.configOptions.key, amcKeys), sql`${schema.configOptions.appliesTo} = '{}'::text[]`))
      .returning({ id: schema.configOptions.id });
    detail.amcAppliesTo = applies.length;

    const workplace = await optionId(tx, 'ticket_category', WORKPLACE_SUB_KEY);
    if (!workplace) throw new Error(`catalog defaults: the platform sub ${WORKPLACE_SUB_KEY} is not seeded`);
    const legacyItemCats = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_category'), inArray(schema.configOptions.key, WORKPLACE_LEGACY_CATEGORIES)));
    const legacyItemCatIds = legacyItemCats.map((c) => c.id);
    const repointed = await tx
      .update(schema.catalogItems)
      .set({ ticketCategoryId: workplace })
      .where(and(inArray(schema.catalogItems.key, WORKPLACE_ITEM_KEYS), legacyItemCatIds.length ? or(isNull(schema.catalogItems.ticketCategoryId), inArray(schema.catalogItems.ticketCategoryId, legacyItemCatIds)) : isNull(schema.catalogItems.ticketCategoryId)))
      .returning({ id: schema.catalogItems.id });
    detail.workplaceRepointed = repointed.length;

    const rows = await legacyRows(tx, false);
    detail.legacyRows = rows.length;
    if (!rows.length) return detail;
    const referenced = await referencedIds(tx, rows);
    // A category is referenced when it or one of its subcategories is.
    for (const sub of rows) if (sub.type === 'ticket_subcategory' && referenced.has(sub.id) && sub.parentId) referenced.add(sub.parentId);
    const unused = rows.filter((r) => !referenced.has(r.id) && r.isActive).map((r) => r.id);
    if (unused.length) await tx.update(schema.configOptions).set({ isActive: false, updatedAt: new Date() }).where(inArray(schema.configOptions.id, unused));
    detail.deactivated = unused.length;

    const referencedCats = rows.filter((r) => r.type === 'ticket_category' && referenced.has(r.id));
    detail.referencedCategories = referencedCats.map((r) => r.key);
    if (referencedCats.length) {
      let legacyRoot = await optionId(tx, 'ticket_service_area', 'legacy');
      if (!legacyRoot) {
        const [created] = await tx
          .insert(schema.configOptions)
          .values({ type: 'ticket_service_area', key: 'legacy', label: 'Legacy classification', description: 'Categories from before the catalog masters became the defaults, kept because tickets or configuration still reference them. The remap command moves them onto the new tree.', domain: 'general', sortOrder: 9990, isSystem: true, appliesTo: ['incident', 'problem'], metadata: { source: 'platform' } })
          .returning({ id: schema.configOptions.id });
        legacyRoot = created.id;
        detail.legacyRootCreated = true;
      }
      await tx.update(schema.configOptions).set({ parentId: legacyRoot }).where(and(inArray(schema.configOptions.id, referencedCats.map((r) => r.id)), isNull(schema.configOptions.parentId)));
    }
    return detail;
  });
}

/** `legacy_templates_v1`: the four legacy change templates classify under the new activity subs. */
export async function applyLegacyTemplateUpgrade(tx: Tx) {
  return once(tx, 'legacy_templates_v1', async () => {
    const repointed: string[] = [];
    for (const [templateKey, { from, to }] of Object.entries(LEGACY_TEMPLATE_CATEGORIES)) {
      const fromId = await optionId(tx, 'ticket_category', from);
      const toId = await optionId(tx, 'ticket_category', to);
      if (!fromId || !toId) continue;
      const rows = await tx.update(schema.changeTemplates).set({ categoryId: toId }).where(and(eq(schema.changeTemplates.key, templateKey), eq(schema.changeTemplates.categoryId, fromId))).returning({ id: schema.changeTemplates.id });
      if (rows.length) repointed.push(templateKey);
    }
    return { repointed };
  });
}

/**
 * `integration_defaults_v1`: stored integration rules carry classification as
 * keys (`defaultCategoryKey`, `defaultSubcategoryKey`, `categoryBy*` maps) and as
 * ids (`defaultCategoryId`, `defaultSubcategoryId`); both are rewritten from the
 * legacy keys and ids to the new tree. A pair decides the catalog: a legacy
 * subcategory sets the category too.
 */
export async function applyIntegrationDefaultsUpgrade(tx: Tx) {
  return once(tx, 'integration_defaults_v1', async () => {
    const legacy = await legacyRows(tx, true);
    const legacyKeyById = new Map(legacy.map((r) => [r.id, `${r.type}:${r.key}`]));
    const newIds = new Map<string, string>();
    const idOf = async (type: string, key: string) => {
      const k = `${type}:${key}`;
      if (!newIds.has(k)) newIds.set(k, (await optionId(tx, type, key)) ?? '');
      return newIds.get(k) || null;
    };
    const touched: string[] = [];
    const rows = await tx.select({ id: schema.integrations.id, name: schema.integrations.name, rules: schema.integrations.rules }).from(schema.integrations);
    for (const row of rows) {
      const rules = { ...(row.rules as Record<string, unknown>) };
      let changed = false;
      const catKey = rules.defaultCategoryKey;
      if (typeof catKey === 'string' && LEGACY_CATEGORY_MAP[catKey]) {
        rules.defaultCategoryKey = LEGACY_CATEGORY_MAP[catKey].category;
        changed = true;
      }
      const subKey = rules.defaultSubcategoryKey;
      if (typeof subKey === 'string' && LEGACY_SUBCATEGORY_MAP[subKey]) {
        rules.defaultSubcategoryKey = LEGACY_SUBCATEGORY_MAP[subKey].subcategory;
        rules.defaultCategoryKey = LEGACY_SUBCATEGORY_MAP[subKey].category;
        changed = true;
      }
      for (const [field, value] of Object.entries(rules)) {
        if (!field.startsWith('categoryBy') || !value || typeof value !== 'object' || Array.isArray(value)) continue;
        const map = { ...(value as Record<string, unknown>) };
        let mapChanged = false;
        for (const [k, v] of Object.entries(map)) {
          if (typeof v === 'string' && LEGACY_CATEGORY_MAP[v]) {
            map[k] = LEGACY_CATEGORY_MAP[v].category;
            mapChanged = true;
          }
        }
        if (mapChanged) {
          rules[field] = map;
          changed = true;
        }
      }
      const catId = rules.defaultCategoryId;
      if (typeof catId === 'string' && legacyKeyById.has(catId)) {
        const key = legacyKeyById.get(catId)!.split(':')[1];
        const target = LEGACY_CATEGORY_MAP[key];
        const id = target ? await idOf('ticket_category', target.category) : null;
        if (id) {
          rules.defaultCategoryId = id;
          changed = true;
        }
      }
      const subId = rules.defaultSubcategoryId;
      if (typeof subId === 'string' && legacyKeyById.has(subId)) {
        const key = legacyKeyById.get(subId)!.split(':')[1];
        const target = LEGACY_SUBCATEGORY_MAP[key];
        const leafId = target ? await idOf('ticket_subcategory', target.subcategory) : null;
        const categoryId = target ? await idOf('ticket_category', target.category) : null;
        if (leafId && categoryId) {
          rules.defaultSubcategoryId = leafId;
          rules.defaultCategoryId = categoryId;
          changed = true;
        }
      }
      if (changed) {
        await tx.update(schema.integrations).set({ rules }).where(eq(schema.integrations.id, row.id));
        touched.push(row.name);
      }
    }
    return { integrations: touched };
  });
}
