import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, sql, inArray, isNull } from 'drizzle-orm';
import { OPTION_PARENT_TYPES, LEGACY_CATEGORY_MAP, LEGACY_SUBCATEGORY_MAP, AMC_LEGACY_CATEGORY_KEYS, AMC_LEGACY_SUBCATEGORY_KEYS } from '@itsm/shared';
import { withSystem, closeDb, schema } from '../src/db/client';
import { seedDefaults } from '../src/seed/defaults';
import { OPTION_SEEDS } from '../src/seed/options';
import { CATALOG_REPORT, CLASSIFICATION_ROWS } from '../src/seed/catalog';
import { applyLegacyCategoryUpgrade, WORKPLACE_ITEM_KEYS, WORKPLACE_SUB_KEY } from '../src/seed/catalog/legacy';
import { hasStamp } from '../src/seed/catalog/stamps';
import { tombstone, isTombstoned, clearTombstone, tombstonedKeys } from '../src/seed/catalog/tombstones';

/**
 * The classification defaults loaded from the catalog masters (seed/catalog).
 * Every expected number comes from the generator's report.json, never from a
 * figure typed here, so a regenerated data set cannot fail on a copied count.
 * Runs on the test database after the default seed; seeds once more itself to
 * prove idempotence.
 */

type Opt = typeof schema.configOptions.$inferSelect;
const options = (type: string) => withSystem((tx) => tx.select().from(schema.configOptions).where(eq(schema.configOptions.type, type)));
const byKey = (rows: Opt[]) => new Map(rows.map((r) => [r.key, r]));

let roots: Opt[];
let categories: Opt[];
let leaves: Opt[];

beforeAll(async () => {
  await withSystem((tx) => seedDefaults(tx));
  roots = await options('ticket_service_area');
  categories = await options('ticket_category');
  leaves = await options('ticket_subcategory');
}, 120_000);

afterAll(async () => {
  await closeDb();
});

describe('classification defaults from the masters', () => {
  const c = CATALOG_REPORT.counts;

  it('loads the counts the generator reported, plus the platform rows of options.ts', () => {
    expect(CLASSIFICATION_ROWS.roots).toHaveLength(c.options.roots);
    expect(CLASSIFICATION_ROWS.categories).toHaveLength(c.options.categories);
    expect(CLASSIFICATION_ROWS.leaves).toHaveLength(c.options.leaves);
    expect(roots.length).toBe(c.totals.roots);
    expect(categories.length).toBe(c.totals.categories);
    expect(leaves.length).toBe(c.totals.leaves);
    // The platform rows the report lists are exactly the ones options.ts seeds.
    const platform = CATALOG_REPORT.platformAdded;
    expect(OPTION_SEEDS.ticket_service_area.map((o) => o.key).sort()).toEqual(platform.filter((p) => p.type === 'ticket_service_area').map((p) => p.key).sort());
    expect(OPTION_SEEDS.ticket_category.map((o) => o.key).sort()).toEqual(platform.filter((p) => p.type === 'ticket_category').map((p) => p.key).sort());
    expect(OPTION_SEEDS.ticket_subcategory.map((o) => o.key).sort()).toEqual(platform.filter((p) => p.type === 'ticket_subcategory').map((p) => p.key).sort());
  });

  it('chains the three levels: every leaf under a category, every loaded category under a root, every row a system row', () => {
    expect(OPTION_PARENT_TYPES.ticket_category).toBe('ticket_service_area');
    expect(OPTION_PARENT_TYPES.ticket_subcategory).toBe('ticket_category');
    const rootIds = new Set(roots.map((r) => r.id));
    const catIds = new Set(categories.map((r) => r.id));
    expect(categories.filter((r) => !r.parentId || !rootIds.has(r.parentId))).toEqual([]);
    expect(leaves.filter((r) => !r.parentId || !catIds.has(r.parentId))).toEqual([]);
    expect([...roots, ...categories, ...leaves].filter((r) => !r.isSystem)).toEqual([]);
    expect(roots.filter((r) => r.parentId)).toEqual([]);
  });

  it('keys follow the masters: inc_NNNN and chg_NNNN leaves with source ids, path-qualified categories, 80 Other leaves', () => {
    const inc = leaves.filter((l) => l.key.startsWith('inc_'));
    const chg = leaves.filter((l) => l.key.startsWith('chg_'));
    expect(inc).toHaveLength(c.incident.types);
    expect(chg).toHaveLength(c.activity.changeActivities);
    expect(chg.every((l) => String(l.metadata.sourceId).startsWith('CHG-'))).toBe(true);
    expect(inc.every((l) => typeof l.metadata.sourceId === 'number')).toBe(true);
    const other = leaves.filter((l) => l.metadata.other === true);
    expect(other.map((l) => l.key).sort()).toEqual([...CATALOG_REPORT.otherLeaves].sort());
    expect(other).toHaveLength(c.incident.other);
    // Other sorts last in its catalog.
    for (const o of other) {
      const siblings = leaves.filter((l) => l.parentId === o.parentId);
      expect(Math.max(...siblings.map((s) => s.sortOrder))).toBe(o.sortOrder);
    }
    for (const cat of categories.filter((r) => !OPTION_SEEDS.ticket_category.some((p) => p.key === r.key))) expect(cat.key).toMatch(/^[a-z0-9_]+__[a-z0-9_]+$/);
    for (const row of [...roots, ...categories, ...leaves]) expect(row.key.length).toBeLessThanOrEqual(64);
  });

  it('applies the appliesTo slices per ticket type', () => {
    const rootMap = byKey(roots);
    for (const r of CATALOG_REPORT.roots) {
      const row = rootMap.get(r.key)!;
      expect(row, r.key).toBeDefined();
      expect(row.appliesTo).toEqual(r.appliesTo);
      expect(row.domain).toBe(r.domain);
      expect(row.metadata.source).toBe(r.source);
      expect(row.metadata.sourceNames).toEqual(r.sourceNames);
    }
    // The four synonym roots carry both master names; incident-only roots exclude requests; shared roots apply to every type.
    const synonyms = CATALOG_REPORT.roots.filter((r) => r.source === 'both' && r.sourceNames.length > 1);
    expect(synonyms).toHaveLength(4);
    // End User Computing is the documented exception: an incident area that carries the platform's Workplace request sub, so it applies to every type.
    for (const r of roots.filter((x) => x.metadata.source === 'incident' && x.key !== 'end_user_computing')) expect(r.appliesTo).toEqual(['incident', 'problem']);
    for (const r of roots.filter((x) => x.metadata.source === 'activity')) expect(r.appliesTo).toEqual(['request', 'change']);
    for (const r of roots.filter((x) => x.metadata.source === 'both')) expect(r.appliesTo).toEqual([]);
    expect(rootMap.get('end_user_computing')!.appliesTo).toEqual([]);
    expect(rootMap.get('amc_field')!.appliesTo).toEqual(['incident', 'request']);
    const catalogs = categories.filter((x) => x.metadata.sourceLevel === 'catalog');
    const subs = categories.filter((x) => x.metadata.sourceLevel === 'sub' && x.metadata.source !== 'platform');
    expect(catalogs).toHaveLength(c.incident.catalogs);
    expect(subs).toHaveLength(c.activity.subs);
    for (const x of catalogs) expect(x.appliesTo).toEqual(['incident', 'problem']);
    expect(subs.filter((x) => x.metadata.requestSub && x.metadata.changeSub).every((x) => x.appliesTo.join() === 'request,change')).toBe(true);
    expect(subs.filter((x) => x.metadata.requestSub && !x.metadata.changeSub).every((x) => x.appliesTo.join() === 'request')).toBe(true);
    expect(subs.filter((x) => !x.metadata.requestSub && x.metadata.changeSub).every((x) => x.appliesTo.join() === 'change')).toBe(true);
    expect(subs.filter((x) => x.metadata.requestSub && x.metadata.changeSub)).toHaveLength(c.activity.shared);
    expect(leaves.filter((l) => l.key.startsWith('chg_')).every((l) => l.appliesTo.join() === 'change')).toBe(true);
    expect(leaves.filter((l) => l.key.startsWith('inc_')).every((l) => l.appliesTo.join() === 'incident,problem')).toBe(true);
  });

  it('writes the domain per root on every category: incident catalogs inherit, activity subs under soc roots load general', () => {
    const rootMap = new Map(roots.map((r) => [r.id, r]));
    for (const cat of categories) {
      const root = rootMap.get(cat.parentId!)!;
      if (cat.metadata.sourceLevel === 'catalog') expect(cat.domain, cat.key).toBe(root.domain);
      else if (cat.metadata.sourceLevel === 'sub' && cat.metadata.source !== 'platform') expect(cat.domain, cat.key).toBe(root.domain === 'soc' ? 'general' : root.domain);
    }
    const catMap = new Map(categories.map((r) => [r.id, r]));
    for (const leaf of leaves) expect(leaf.domain, leaf.key).toBe(catMap.get(leaf.parentId!)!.domain);
    expect(byKey(categories).get('security_soc__security_incident_response')!.domain).toBe('soc');
    expect(byKey(categories).get('security_soc__siem_platform')!.domain).toBe('general');
    expect(byKey(categories).get('network__firewall_incident')!.domain).toBe('noc');
  });

  it('loads the Q10 duplicate catalogs inactive with their leaves, and nothing else inactive on a fresh database', () => {
    const inactiveCats = categories.filter((r) => !r.isActive).map((r) => r.key).sort();
    expect(inactiveCats).toEqual(CATALOG_REPORT.loadedInactive.map((i) => i.key).sort());
    const inactiveLeaves = leaves.filter((r) => !r.isActive).map((r) => r.key).sort();
    expect(inactiveLeaves).toEqual(CATALOG_REPORT.loadedInactive.flatMap((i) => i.leaves).sort());
    expect(inactiveLeaves).toHaveLength(c.incident.inactiveTypes);
    for (const i of CATALOG_REPORT.loadedInactive) expect(byKey(categories).get(i.activeCopy)!.isActive).toBe(true);
    expect(roots.filter((r) => !r.isActive)).toEqual([]);
    expect(roots.find((r) => r.key === 'legacy')).toBeUndefined();
    // No legacy classification seed row exists on a fresh database (the AMC set excepted).
    const legacyCats = categories.filter((r) => LEGACY_CATEGORY_MAP[r.key] && !(AMC_LEGACY_CATEGORY_KEYS as readonly string[]).includes(r.key));
    const legacySubs = leaves.filter((r) => LEGACY_SUBCATEGORY_MAP[r.key] && !(AMC_LEGACY_SUBCATEGORY_KEYS as readonly string[]).includes(r.key));
    expect(legacyCats).toEqual([]);
    expect(legacySubs).toEqual([]);
  });

  it('keeps the AMC root with its eight categories and three leaves, and the nine workplace items under End User Computing › Workplace', async () => {
    const amc = byKey(roots).get('amc_field')!;
    const amcCats = categories.filter((r) => r.parentId === amc.id);
    expect(amcCats.map((r) => r.key).sort()).toEqual([...AMC_LEGACY_CATEGORY_KEYS].sort());
    expect(amcCats.every((r) => r.isActive && r.appliesTo.join() === 'incident,request')).toBe(true);
    const amcLeaves = leaves.filter((l) => amcCats.some((x) => x.id === l.parentId));
    expect(amcLeaves.map((r) => r.key).sort()).toEqual([...AMC_LEGACY_SUBCATEGORY_KEYS].sort());
    const workplace = byKey(categories).get(WORKPLACE_SUB_KEY)!;
    expect(workplace.parentId).toBe(byKey(roots).get('end_user_computing')!.id);
    expect(workplace.appliesTo).toEqual(['request']);
    const items = await withSystem((tx) => tx.select({ key: schema.catalogItems.key, cat: schema.catalogItems.ticketCategoryId }).from(schema.catalogItems).where(inArray(schema.catalogItems.key, WORKPLACE_ITEM_KEYS)));
    expect(items).toHaveLength(WORKPLACE_ITEM_KEYS.length);
    expect(items.every((i) => i.cat === workplace.id)).toBe(true);
    // The legacy maps point at keys that exist.
    const catKeys = new Set(categories.map((r) => r.key));
    const leafKeys = new Set(leaves.map((r) => r.key));
    for (const [k, t] of Object.entries(LEGACY_CATEGORY_MAP)) expect(catKeys.has(t.category), `${k} -> ${t.category}`).toBe(true);
    for (const [k, t] of Object.entries(LEGACY_SUBCATEGORY_MAP)) {
      expect(catKeys.has(t.category), `${k} -> ${t.category}`).toBe(true);
      expect(leafKeys.has(t.subcategory), `${k} -> ${t.subcategory}`).toBe(true);
      const leaf = byKey(leaves).get(t.subcategory)!;
      expect(leaf.parentId, `${k}: ${t.subcategory} is not under ${t.category}`).toBe(byKey(categories).get(t.category)!.id);
    }
    // The four seeded change templates classify under activity subs of the new tree.
    const templates = await withSystem((tx) => tx.select({ key: schema.changeTemplates.key, cat: schema.changeTemplates.categoryId }).from(schema.changeTemplates).where(inArray(schema.changeTemplates.key, ['fw_patch', 'server_patching', 'switch_port_change', 'cert_renewal'])));
    for (const t of templates) expect(categories.find((r) => r.id === t.cat)?.metadata.changeSub, t.key).toBe(true);
  });

  it('is idempotent: a second seed inserts nothing, re-applies no stamp and leaves an edited root alone', async () => {
    const before = await withSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.configOptions));
    // Tombstones are written by the delete paths other suites exercise on a shared database; the upgrade stamps are the fixed set.
    const stampsBefore = (await withSystem((tx) => tx.select().from(schema.seedStamps))).filter((s) => !s.name.startsWith('tombstone:'));
    expect(stampsBefore.map((s) => s.name).sort()).toEqual(['assignment_rules_v1', 'catalog_keys_v1', 'integration_defaults_v1', 'legacy_categories_v1', 'legacy_policies_v1', 'legacy_templates_v1', 'team_names_v1', 'team_shifts_v1']);
    const network = byKey(roots).get('network')!;
    await withSystem((tx) => tx.update(schema.configOptions).set({ label: 'Network (edited)', updatedAt: new Date('2020-01-01T00:00:00Z') }).where(eq(schema.configOptions.id, network.id)));
    try {
      await withSystem((tx) => seedDefaults(tx));
      const after = await withSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.configOptions));
      expect(after[0].n).toBe(before[0].n);
      const stampsAfter = (await withSystem((tx) => tx.select().from(schema.seedStamps))).filter((s) => !s.name.startsWith('tombstone:'));
      expect(stampsAfter.map((s) => `${s.name}:${s.appliedAt.toISOString()}`).sort()).toEqual(stampsBefore.map((s) => `${s.name}:${s.appliedAt.toISOString()}`).sort());
      const [edited] = await withSystem((tx) => tx.select().from(schema.configOptions).where(eq(schema.configOptions.id, network.id)));
      expect(edited.label).toBe('Network (edited)');
      expect(edited.updatedAt.toISOString()).toBe('2020-01-01T00:00:00.000Z');
      expect(await withSystem((tx) => hasStamp(tx, 'legacy_categories_v1'))).toBe(true);
    } finally {
      await withSystem((tx) => tx.update(schema.configOptions).set({ label: network.label, updatedAt: network.updatedAt }).where(eq(schema.configOptions.id, network.id)));
    }
  });

  it('tombstones: a deleted default key is remembered until the row is re-created', async () => {
    await withSystem((tx) => tombstone(tx, 'catalog_items', 'test_item'));
    expect(await withSystem((tx) => isTombstoned(tx, 'catalog_items', 'test_item'))).toBe(true);
    expect([...(await withSystem((tx) => tombstonedKeys(tx, 'catalog_items')))]).toContain('test_item');
    expect(await withSystem((tx) => isTombstoned(tx, 'change_templates', 'test_item'))).toBe(false);
    await withSystem((tx) => clearTombstone(tx, 'catalog_items', 'test_item'));
    expect(await withSystem((tx) => isTombstoned(tx, 'catalog_items', 'test_item'))).toBe(false);
  });

  it('upgrade: a referenced legacy category is gathered under the legacy root, an unreferenced one is deactivated', async () => {
    // Simulate an installation that predates the trees: two legacy categories with a leaf each, one referenced by a ticket.
    const legacyRows = await withSystem(async (tx) => {
      const [ref] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: 'network', label: 'Network', domain: 'noc', isSystem: true }).returning();
      const [refLeaf] = await tx.insert(schema.configOptions).values({ type: 'ticket_subcategory', key: 'switch', label: 'Switch', parentId: ref.id, domain: 'noc', isSystem: true }).returning();
      const [unused] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: 'phishing', label: 'Phishing', domain: 'soc', isSystem: true }).returning();
      const [unusedLeaf] = await tx.insert(schema.configOptions).values({ type: 'ticket_subcategory', key: 'credential_phishing', label: 'Credential Phishing', parentId: unused.id, domain: 'soc', isSystem: true }).returning();
      return { ref, refLeaf, unused, unusedLeaf };
    });
    // A customer, a status and a ticket on the referenced pair.
    const ids = await withSystem(async (tx) => {
      const [cust] = await tx.insert(schema.customers).values({ code: 'LEGACYTEST', name: 'Legacy test customer' }).returning();
      const [status] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_status'), eq(schema.configOptions.key, 'new'))).limit(1);
      const [ticket] = await tx.insert(schema.tickets).values({ number: 'INC-LEGACY-1', type: 'incident', customerId: cust.id, title: 'Legacy classified', statusId: status.id, categoryId: legacyRows.ref.id, subcategoryId: legacyRows.refLeaf.id }).returning();
      return { cust: cust.id, ticket: ticket.id };
    });
    try {
      // The stamp already ran on this database; run the upgrade body again under a fresh stamp name.
      await withSystem(async (tx) => {
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, 'legacy_categories_v1'));
        await applyLegacyCategoryUpgrade(tx);
      });
      const after = await withSystem((tx) => tx.select().from(schema.configOptions).where(inArray(schema.configOptions.id, [legacyRows.ref.id, legacyRows.refLeaf.id, legacyRows.unused.id, legacyRows.unusedLeaf.id])));
      const row = (id: string) => after.find((r) => r.id === id)!;
      const [legacyRoot] = await withSystem((tx) => tx.select().from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_service_area'), eq(schema.configOptions.key, 'legacy'))));
      expect(legacyRoot).toBeDefined();
      expect(legacyRoot.label).toBe('Legacy classification');
      expect(row(legacyRows.ref.id).isActive).toBe(true);
      expect(row(legacyRows.ref.id).parentId).toBe(legacyRoot.id);
      expect(row(legacyRows.refLeaf.id).isActive).toBe(true);
      expect(row(legacyRows.unused.id).isActive).toBe(false);
      expect(row(legacyRows.unused.id).parentId).toBeNull();
      expect(row(legacyRows.unusedLeaf.id).isActive).toBe(false);
      const [stamp] = await withSystem((tx) => tx.select().from(schema.seedStamps).where(eq(schema.seedStamps.name, 'legacy_categories_v1')));
      expect(stamp.detail).toMatchObject({ legacyRows: 4, deactivated: 2, referencedCategories: ['network'], legacyRootCreated: true });
    } finally {
      await withSystem(async (tx) => {
        await tx.delete(schema.tickets).where(eq(schema.tickets.id, ids.ticket));
        await tx.delete(schema.customers).where(eq(schema.customers.id, ids.cust));
        await tx.delete(schema.configOptions).where(inArray(schema.configOptions.id, [legacyRows.refLeaf.id, legacyRows.unusedLeaf.id, legacyRows.ref.id, legacyRows.unused.id]));
        await tx.delete(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_service_area'), eq(schema.configOptions.key, 'legacy'), isNull(schema.configOptions.parentId)));
      });
    }
  });
});

