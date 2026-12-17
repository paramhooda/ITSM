import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, or, eq, sql, inArray, isNull } from 'drizzle-orm';
import { OPTION_PARENT_TYPES, LEGACY_CATEGORY_MAP, LEGACY_SUBCATEGORY_MAP, AMC_LEGACY_CATEGORY_KEYS, AMC_LEGACY_SUBCATEGORY_KEYS } from '@itsm/shared';
import { withSystem, closeDb, schema } from '../src/db/client';
import { runAs } from '../src/core/context';
import { loadPrincipal, type Principal } from '../src/core/principal';
import { config } from '../src/config';
import { ValidationError } from '../src/core/errors';
import { seedDefaults, applyCatalogItemsTeamUpgrade, CATALOG_ITEMS_TEAM_STAMP } from '../src/seed/defaults';
import { OPTION_SEEDS, TEAM_SEEDS } from '../src/seed/options';
import { CATALOG_REPORT, CLASSIFICATION_ROWS, REQUEST_ITEMS, REQUEST_FORMS, REQUEST_APPROVAL_WORKFLOW_KEY, TEAMS_MAP, CHANGE_TEMPLATE_ROWS, CHANGE_TEMPLATE_KEYS, CHANGE_TEMPLATE_JUSTIFICATION, DESTRUCTIVE_LOW_RISK_KEYS, READY_TO_ACTIVATE_KEYS, seedChangeTemplates } from '../src/seed/catalog';
import { updateItem, deleteItem, validateFormSchema, bulkSetTeam, listItems, createItem } from '../src/modules/catalog/service';
import * as changes from '../src/modules/changes/service';
import { applyLegacyCategoryUpgrade, WORKPLACE_ITEM_KEYS, WORKPLACE_SUB_KEY } from '../src/seed/catalog/legacy';
import { hasStamp } from '../src/seed/catalog/stamps';
import { tombstone, isTombstoned, clearTombstone, tombstonedKeys } from '../src/seed/catalog/tombstones';
import { buildApp } from '../src/core/app';
import { withSetting } from './_settings';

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
    expect(stampsBefore.map((s) => s.name).sort()).toEqual(['assignment_rules_v1', 'assignment_rules_v2', 'catalog_items_team_v1', 'catalog_keys_v1', 'customer_labels_v1', 'integration_defaults_v1', 'legacy_categories_v1', 'legacy_policies_v1', 'legacy_templates_v1', 'settings_cleanup_v1', 'team_names_v1', 'team_shifts_v1']);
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


describe('the service request catalog from the master (seed/catalog/items.ts)', () => {
  const c = CATALOG_REPORT.counts;
  type Item = typeof schema.catalogItems.$inferSelect;
  let all: Item[];
  let loaded: Item[];
  const byKey = (rows: Item[]) => new Map(rows.map((r) => [r.key, r]));

  beforeAll(async () => {
    all = await withSystem((tx) => tx.select().from(schema.catalogItems));
    loaded = all.filter((i) => typeof i.metadata.sourceId === 'string' && i.metadata.system === true);
  });

  it('loads the counts the generator reported: 498 items plus the nine platform workplace items, every one a system row with its source id', () => {
    expect(REQUEST_ITEMS).toHaveLength(c.request.items);
    expect(loaded).toHaveLength(c.request.items);
    expect(all.length).toBe(c.request.items + WORKPLACE_ITEM_KEYS.length);
    expect(new Set(loaded.map((i) => i.key)).size).toBe(c.request.items);
    for (const i of loaded) expect(i.key, i.key).toMatch(/^[a-z0-9]+_[0-9]{4}$/);
    expect(loaded.map((i) => i.metadata.sourceId).sort()).toEqual(REQUEST_ITEMS.map((r) => r.metadata.sourceId).sort());
  });

  it('approvals, classes, portal-hidden and forms-applied counts equal report.counts; every loaded item has a team, P3, a class and the path as description', async () => {
    expect(loaded.filter((i) => i.approvalWorkflowId).length).toBe(c.request.approvals);
    expect(loaded.filter((i) => !i.portalVisible).length).toBe(c.request.portalHidden);
    expect(loaded.filter((i) => i.formSchema.length > 0).length).toBe(c.request.formsApplied);
    const classes = await withSystem((tx) => tx.select({ id: schema.configOptions.id, key: schema.configOptions.key }).from(schema.configOptions).where(eq(schema.configOptions.type, 'fulfilment_class')));
    const classKey = new Map(classes.map((x) => [x.id, x.key]));
    const perClass: Record<string, number> = {};
    for (const i of loaded) {
      const k = classKey.get(i.fulfilmentClassId!)!;
      expect(k, i.key).toBeDefined();
      perClass[k.toUpperCase()] = (perClass[k.toUpperCase()] ?? 0) + 1;
      expect(i.metadata.fulfilmentClass).toBe(k.toUpperCase());
    }
    expect(perClass).toEqual(c.request.classes);
    const [p3] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_priority'), eq(schema.configOptions.key, 'p3'))));
    const teams = await withSystem((tx) => tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams));
    const teamKey = new Map(teams.map((t) => [t.id, t.key]));
    const perTeam: Record<string, number> = {};
    for (const i of loaded) {
      expect(i.teamId, i.key).not.toBeNull();
      expect(i.defaultPriorityId, i.key).toBe(p3.id);
      expect(i.categoryId, i.key).toBeNull();
      expect(i.slaPolicyId, i.key).toBeNull();
      expect(i.isActive, i.key).toBe(true);
      expect(i.customerIds, i.key).toEqual([]);
      expect(i.description, i.key).toMatch(/^.+ › .+ › .+$/);
      expect(i.description!.split(' › ')[2]).toBe(i.metadata.child);
      // The team is the one the item's assignment group folds onto in teams-map.json.
      expect(teamKey.get(i.teamId!), i.key).toBe(TEAMS_MAP.groups[i.metadata.assignmentGroup as string] ?? TEAMS_MAP.groups[String(i.metadata.assignmentGroup).replace('Network Security Team', 'Network Security / Firewall Team')]);
      const k = teamKey.get(i.teamId!)!;
      perTeam[k] = (perTeam[k] ?? 0) + 1;
    }
    expect(perTeam).toEqual(c.request.teams);
    expect(Object.keys(c.request.teams).every((k) => TEAM_SEEDS.some((t) => t.key === k))).toBe(true);
    // The approval workflow is the one keyed customer_approval; the items the master leaves without approval carry none.
    const [wf] = await withSystem((tx) => tx.select({ id: schema.approvalWorkflows.id }).from(schema.approvalWorkflows).where(eq(schema.approvalWorkflows.key, REQUEST_APPROVAL_WORKFLOW_KEY)));
    expect(loaded.filter((i) => i.approvalWorkflowId).every((i) => i.approvalWorkflowId === wf.id)).toBe(true);
    const rows = new Map(REQUEST_ITEMS.map((r) => [r.key, r]));
    for (const i of loaded) expect(!!i.approvalWorkflowId, i.key).toBe(rows.get(i.key)!.approval);
  });

  it('the items group under the request subs of the activity tree, and the sub is the path\'s Main › Sub', async () => {
    const cats = await withSystem((tx) => tx.select({ id: schema.configOptions.id, key: schema.configOptions.key, label: schema.configOptions.label, parentId: schema.configOptions.parentId, metadata: schema.configOptions.metadata }).from(schema.configOptions).where(eq(schema.configOptions.type, 'ticket_category')));
    const roots = await withSystem((tx) => tx.select({ id: schema.configOptions.id, label: schema.configOptions.label }).from(schema.configOptions).where(eq(schema.configOptions.type, 'ticket_service_area')));
    const catById = new Map(cats.map((x) => [x.id, x]));
    const rootLabel = new Map(roots.map((r) => [r.id, r.label]));
    const rows = new Map(REQUEST_ITEMS.map((r) => [r.key, r]));
    for (const i of loaded) {
      const sub = catById.get(i.ticketCategoryId!)!;
      expect(sub, i.key).toBeDefined();
      expect(sub.key, i.key).toBe(rows.get(i.key)!.sub);
      expect(sub.metadata.requestSub, i.key).toBe(true);
      expect(i.description!.startsWith(`${rootLabel.get(sub.parentId!)} › ${sub.label} › `), `${i.key}: ${i.description}`).toBe(true);
    }
  });

  it('portal-hidden items are the internal ones of N16; forms follow the kinds of N17 and validate as the catalog service requires', () => {
    const hidden = loaded.filter((i) => !i.portalVisible);
    expect(hidden.map((i) => i.key).sort()).toEqual(CATALOG_REPORT.request.portalHidden.map((p) => p.key).sort());
    for (const i of hidden) expect(i.metadata.portalHiddenBy).toBe('N16');
    for (const [kind, fields] of Object.entries(REQUEST_FORMS)) {
      expect(validateFormSchema(fields), kind).toHaveLength(fields.length);
      expect(CATALOG_REPORT.counts.request.formsByKind[kind]).toBeGreaterThan(0);
    }
    const rows = new Map(REQUEST_ITEMS.map((r) => [r.key, r]));
    const perKind: Record<string, number> = {};
    for (const i of loaded) {
      const kind = rows.get(i.key)!.formKind;
      if (kind) {
        expect(i.formSchema, i.key).toEqual(REQUEST_FORMS[kind]);
        expect(i.metadata.formBy, i.key).toBe('N17');
        perKind[kind] = (perKind[kind] ?? 0) + 1;
      } else expect(i.formSchema, i.key).toEqual([]);
    }
    expect(perKind).toEqual(CATALOG_REPORT.counts.request.formsByKind);
    // The names the plan calls out carry a form; the plan's form-less example does not.
    const named = byKey(loaded);
    const m365 = loaded.find((i) => i.name === 'Create M365 User')!;
    expect(m365).toBeDefined();
    expect(m365.formSchema.map((f) => f.key)).toEqual(['fullName', 'email', 'roleOrLicence', 'startDate']);
    expect(named.get('s_0140')!.name).toBe('Create DNS Record');
    expect(named.get('s_0140')!.formSchema).toEqual([]);
  });

  it('the list route reads portal=false and active=false as false: a staff list without the fence reaches the internal items, and the count route agrees with the list', async () => {
    type Row = { key: string; portalVisible: boolean; isActive: boolean };
    const app = await buildApp();
    try {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: config.ADMIN_EMAIL, password: config.ADMIN_PASSWORD } });
      expect(login.statusCode).toBe(200);
      const headers = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };
      const list = async (qs: string) => {
        const res = await app.inject({ method: 'GET', url: `/api/catalog/items${qs}`, headers });
        expect(res.statusCode, qs).toBe(200);
        return (res.json() as { items: Row[] }).items;
      };
      const hiddenKeys = loaded.filter((i) => !i.portalVisible).map((i) => i.key).sort();
      expect(hiddenKeys.length).toBe(c.request.portalHidden);
      // The staff picker browses without the fence (`portal=false`): the N16 internal items are in the list and findable by name.
      const unfenced = await list('?portal=false&active=true');
      expect(unfenced.filter((i) => !i.portalVisible).map((i) => i.key).sort()).toEqual(hiddenKeys);
      expect((await list('?portal=false&active=true&q=create%20ci')).map((i) => i.key)).toContain('ia_0455');
      // The fence itself still hides them, spelled either way.
      for (const qs of ['?portal=true', '?portal=1']) expect((await list(qs)).some((i) => !i.portalVisible), qs).toBe(false);
      // `active=false` is a filter on inactive rows, not a no-op that returns everything.
      const inactive = await list('?active=false');
      expect(inactive.length).toBeLessThan(all.length);
      expect(inactive.every((i) => !i.isActive)).toBe(true);
      // The Overview tile's number is the list's own count under the same conditions.
      const count = async (qs: string) => {
        const res = await app.inject({ method: 'GET', url: `/api/catalog/items/count${qs}`, headers });
        expect(res.statusCode, qs).toBe(200);
        return res.json() as { total: number; active: number; portalVisible: number };
      };
      const everything = await count('');
      expect(everything.active).toBe((await list('?active=true')).length);
      expect(everything.portalVisible).toBe((await list('?portal=true')).length);
      expect(everything.total).toBe(all.length);
      expect((await count('?portal=false&active=true&q=create%20ci')).total).toBe(1);
      expect((await app.inject({ method: 'GET', url: '/api/catalog/items?portal=maybe', headers })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('the nine workplace items stay active, portal-visible, with their own forms and without the system lock', () => {
    const workplace = all.filter((i) => WORKPLACE_ITEM_KEYS.includes(i.key));
    expect(workplace).toHaveLength(WORKPLACE_ITEM_KEYS.length);
    for (const i of workplace) {
      expect(i.isActive, i.key).toBe(true);
      expect(i.portalVisible, i.key).toBe(true);
      expect(i.formSchema.length, i.key).toBeGreaterThan(0);
      expect(i.metadata.system, i.key).toBeUndefined();
    }
  });

  it('is idempotent and honours tombstones: a second seed inserts nothing; a deleted loaded item stays gone until it is re-created', async () => {
    const [adm] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    const admin: Principal = (await loadPrincipal(adm.id))!;
    const asAdmin = <T,>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: 'test-catalog-defaults-items' }, fn);
    const count = () => withSystem(async (tx) => (await tx.select({ n: sql<number>`count(*)::int` }).from(schema.catalogItems))[0].n);
    const before = await count();
    await withSystem((tx) => seedDefaults(tx));
    expect(await count()).toBe(before);
    // Delete a loaded item nothing references (the loaded defaults have no tickets on a fresh database beyond the demo's eleven).
    const victim = loaded.find((i) => i.key === 'n_0094')!;
    const [{ n: refs }] = await withSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.tickets).where(eq(schema.tickets.catalogItemId, victim.id)));
    expect(refs).toBe(0);
    await asAdmin((ctx) => deleteItem(ctx, victim.id));
    expect(await withSystem((tx) => isTombstoned(tx, 'catalog_items', victim.key))).toBe(true);
    try {
      await withSystem((tx) => seedDefaults(tx));
      expect(await count()).toBe(before - 1);
      const gone = await withSystem((tx) => tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, victim.key)));
      expect(gone).toEqual([]);
    } finally {
      // Lifting the tombstone brings the default back on the next seed, as re-creating the row by hand would.
      await withSystem((tx) => clearTombstone(tx, 'catalog_items', victim.key));
      await withSystem((tx) => seedDefaults(tx));
    }
    expect(await count()).toBe(before);
    const [back] = await withSystem((tx) => tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.key, victim.key)));
    expect(back.name).toBe(victim.name);
    expect(back.metadata).toEqual(victim.metadata);
  });

  it('a seeded item keeps its key: the rename is refused, everything else is editable and survives a reseed', async () => {
    const [adm] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    const admin: Principal = (await loadPrincipal(adm.id))!;
    const asAdmin = <T,>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: 'test-catalog-defaults-items' }, fn);
    const item = loaded.find((i) => i.key === 'n_0001')!;
    await expect(asAdmin((ctx) => updateItem(ctx, item.id, { key: 'n_0001_renamed' }))).rejects.toThrow(/key of a loaded default cannot be changed/);
    // The same key is accepted (a no-op rename), and the name, the portal flag and the form are the administrator's to change.
    const edited = await asAdmin((ctx) => updateItem(ctx, item.id, { key: item.key, name: `${item.name} (edited)`, portalVisible: !item.portalVisible, formSchema: [{ key: 'why', label: 'Why', type: 'textarea', required: true }] }));
    expect(edited.name).toBe(`${item.name} (edited)`);
    expect((edited as { metadata?: Record<string, unknown> }).metadata?.system).toBe(true);
    try {
      await withSystem((tx) => seedDefaults(tx));
      const [after] = await withSystem((tx) => tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.id, item.id)));
      expect(after.name).toBe(`${item.name} (edited)`);
      expect(after.portalVisible).toBe(!item.portalVisible);
      expect(after.formSchema).toEqual([{ key: 'why', label: 'Why', type: 'textarea', required: true }]);
    } finally {
      await withSystem((tx) => tx.update(schema.catalogItems).set({ name: item.name, portalVisible: item.portalVisible, formSchema: item.formSchema, updatedAt: item.updatedAt }).where(eq(schema.catalogItems.id, item.id)));
    }
  });

  it('set team for the filtered items: a source group moves onto one team in one call, ids narrow it to the rows the page shows, and the move is audited', async () => {
    const [adm] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    const admin: Principal = (await loadPrincipal(adm.id))!;
    const asAdmin = <T,>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: 'test-catalog-defaults-bulk' }, fn);
    const teams = new Map((await withSystem((tx) => tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams))).map((t) => [t.key, t.id]));
    const wireless = loaded.filter((i) => i.metadata.assignmentGroup === 'Wireless Network Team');
    expect(wireless.length).toBe(25);
    // The folded group sits on the Network Team (teams-map.json); the list's Source group filter finds exactly those rows.
    expect(new Set(wireless.map((i) => i.teamId))).toEqual(new Set([teams.get('network')]));
    const listed = await asAdmin((ctx) => listItems(ctx, { sourceGroup: 'Wireless Network Team' }));
    expect(listed.items.map((i) => i.id).sort()).toEqual(wireless.map((i) => i.id).sort());
    expect(listed.items.every((i) => (i as { sourceGroup?: string | null }).sourceGroup === 'Wireless Network Team' && (i as { rootLabel?: string | null }).rootLabel === 'Network')).toBe(true);
    try {
      // ids narrow the filter: only the five rows named move, the other twenty stay where they were.
      const five = wireless.slice(0, 5).map((i) => i.id);
      const partial = await asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, teams.get('noc')!, five));
      expect(partial.updated).toBe(5);
      expect(partial.ids.sort()).toEqual([...five].sort());
      expect(partial.teamName).toBe('Network Operations Center');
      const after1 = await withSystem((tx) => tx.select({ id: schema.catalogItems.id, teamId: schema.catalogItems.teamId }).from(schema.catalogItems).where(inArray(schema.catalogItems.id, wireless.map((i) => i.id))));
      expect(after1.filter((r) => r.teamId === teams.get('noc')).length).toBe(5);
      expect(after1.filter((r) => r.teamId === teams.get('network')).length).toBe(20);
      // An id outside the filter is ignored, an empty id list moves nothing, and the filter alone moves the whole group.
      const outside = loaded.find((i) => i.metadata.assignmentGroup !== 'Wireless Network Team')!;
      expect((await asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, teams.get('noc')!, [outside.id]))).updated).toBe(0);
      expect((await asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, teams.get('noc')!, []))).updated).toBe(0);
      const whole = await asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, teams.get('noc')!));
      expect(whole.updated).toBe(25);
      const after2 = await withSystem((tx) => tx.select({ teamId: schema.catalogItems.teamId }).from(schema.catalogItems).where(inArray(schema.catalogItems.id, wireless.map((i) => i.id))));
      expect(after2.every((r) => r.teamId === teams.get('noc'))).toBe(true);
      // null clears the team so the assignment rules decide: refused while the items are active (enforcement.catalog_item_team_required, commit 6), accepted with the rule relaxed; an inactive or unknown team is refused.
      await expect(asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, null, five))).rejects.toThrow(/a fulfilment team before activating it/);
      expect((await withSetting('enforcement.catalog_item_team_required', false, () => asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, null, five)))).updated).toBe(5);
      await expect(asAdmin((ctx) => bulkSetTeam(ctx, { sourceGroup: 'Wireless Network Team' }, '00000000-0000-0000-0000-000000000000'))).rejects.toThrow(/Team not found/);
      const audits = await withSystem((tx) => tx.select({ metadata: schema.auditLog.metadata }).from(schema.auditLog).where(and(eq(schema.auditLog.action, 'bulk_set_team'), eq(schema.auditLog.entityType, 'catalog_item'))));
      expect(audits.length).toBeGreaterThanOrEqual(3);
      expect(audits.some((a) => (a.metadata as { count?: number; requested?: number })?.count === 5 && (a.metadata as { requested?: number })?.requested === 5)).toBe(true);
    } finally {
      await withSystem((tx) => tx.update(schema.catalogItems).set({ teamId: teams.get('network')! }).where(inArray(schema.catalogItems.id, wireless.map((i) => i.id))));
    }
  });
});

describe('standard-change candidate templates from the change activity master (commit 5)', () => {
  const c = CATALOG_REPORT.counts.change;
  const LEGACY_KEYS = ['fw_patch', 'server_patching', 'switch_port_change', 'cert_renewal'];
  type Tpl = typeof schema.changeTemplates.$inferSelect;
  let all: Tpl[];
  let loaded: Tpl[];
  let leafByKey: Map<string, Opt>;
  let catById: Map<string, Opt>;
  let rootById: Map<string, Opt>;
  let riskKey: Map<string, string>;
  let adminFn: <T>(fn: Parameters<typeof runAs<T>>[2]) => Promise<T>;

  beforeAll(async () => {
    all = await withSystem((tx) => tx.select().from(schema.changeTemplates));
    loaded = all.filter((t) => CHANGE_TEMPLATE_KEYS.has(t.key));
    leafByKey = byKey(leaves);
    catById = new Map(categories.map((x) => [x.id, x]));
    rootById = new Map(roots.map((x) => [x.id, x]));
    riskKey = new Map((await options('change_risk')).map((o) => [o.id, o.key]));
    const [adm] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    const admin: Principal = (await loadPrincipal(adm.id))!;
    adminFn = <T,>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: 'test-catalog-defaults-templates' }, fn);
  });

  it('the report flags are the keys the seed consumes: eight destructive Low-risk candidates, 33 ready to activate, disjoint, every one a Low-risk candidate', () => {
    expect(CHANGE_TEMPLATE_ROWS).toHaveLength(c.standardCandidates);
    expect(CHANGE_TEMPLATE_ROWS.filter((r) => r.risk === 'low')).toHaveLength(c.lowRiskCandidates);
    expect(CHANGE_TEMPLATE_ROWS.filter((r) => r.risk === 'medium')).toHaveLength(c.mediumRiskCandidates);
    expect(DESTRUCTIVE_LOW_RISK_KEYS).toHaveLength(c.destructiveLowRisk);
    expect(READY_TO_ACTIVATE_KEYS).toHaveLength(c.lowRiskCandidates - c.destructiveLowRisk);
    expect(DESTRUCTIVE_LOW_RISK_KEYS.filter((k) => READY_TO_ACTIVATE_KEYS.includes(k))).toEqual([]);
    const low = new Set(CHANGE_TEMPLATE_ROWS.filter((r) => r.risk === 'low').map((r) => r.key));
    expect([...DESTRUCTIVE_LOW_RISK_KEYS, ...READY_TO_ACTIVATE_KEYS].every((k) => low.has(k))).toBe(true);
    expect([...DESTRUCTIVE_LOW_RISK_KEYS].sort()).toEqual(CATALOG_REPORT.changeAttributes.standardCandidates.filter((x) => x.destructive).map((x) => x.key).sort());
    expect(CHANGE_TEMPLATE_ROWS.filter((r) => r.destructive).map((r) => r.key).sort()).toEqual([...DESTRUCTIVE_LOW_RISK_KEYS].sort());
    expect(CHANGE_TEMPLATE_ROWS.filter((r) => r.readyToActivate).map((r) => r.key).sort()).toEqual([...READY_TO_ACTIVATE_KEYS].sort());
  });

  it('loads 111 templates: the four legacy ones and the 107 candidates, each keyed like its leaf and classified sub › activity', () => {
    expect(all.filter((t) => LEGACY_KEYS.includes(t.key) || CHANGE_TEMPLATE_KEYS.has(t.key))).toHaveLength(LEGACY_KEYS.length + c.standardCandidates);
    expect(loaded).toHaveLength(c.standardCandidates);
    expect(loaded.filter((t) => t.subcategoryId)).toHaveLength(c.standardCandidates);
    const rows = new Map(CHANGE_TEMPLATE_ROWS.map((r) => [r.key, r]));
    for (const t of loaded) {
      const spec = rows.get(t.key)!;
      const leaf = leafByKey.get(t.key)!;
      expect(leaf, t.key).toBeDefined();
      expect(t.subcategoryId, t.key).toBe(leaf.id);
      expect(t.categoryId, t.key).toBe(leaf.parentId);
      const sub = catById.get(t.categoryId!)!;
      expect(sub.key, t.key).toBe(spec.sub);
      expect(sub.metadata.changeSub, t.key).toBe(true);
      expect(leaf.metadata.standardCandidate, t.key).toBe('yes');
      expect(leaf.metadata.risk, t.key).toBe(spec.risk);
      expect(t.name, t.key).toBe(leaf.label);
      expect(t.titleTemplate, t.key).toBe(leaf.label);
      expect(t.description, t.key).toBe(`${rootById.get(sub.parentId!)!.label} › ${sub.label} › ${leaf.label}`);
      expect(t.descriptionTemplate, t.key).toBe(t.description);
      expect(t.changeType, t.key).toBe('standard');
      expect(riskKey.get(t.riskId!), t.key).toBe(spec.risk);
      expect(t.justification, t.key).toBe(CHANGE_TEMPLATE_JUSTIFICATION(spec.risk));
      expect([t.implementationPlan, t.testPlan, t.backoutPlan, t.communicationPlan, t.downtimeExpectedMinutes, t.serviceId], t.key).toEqual([null, null, null, null, null, null]);
      expect(t.customerIds, t.key).toEqual([]);
    }
  });

  it('pre-approval follows the typical risk: the 41 Low-risk candidates skip approval, no Medium-risk one does; the legacy four are untouched', () => {
    expect(loaded.filter((t) => t.skipApproval)).toHaveLength(c.lowRiskCandidates);
    expect(loaded.filter((t) => riskKey.get(t.riskId!) === 'medium' && t.skipApproval)).toEqual([]);
    expect(loaded.filter((t) => riskKey.get(t.riskId!) === 'low' && !t.skipApproval)).toEqual([]);
    const legacy = all.filter((t) => LEGACY_KEYS.includes(t.key));
    expect(legacy).toHaveLength(4);
    expect(legacy.every((t) => t.isActive && t.skipApproval && t.subcategoryId === null && riskKey.get(t.riskId!) === 'low')).toBe(true);
  });

  it('nothing is pre-approved on install: on a fresh default-seeded database every candidate is inactive (Q11, amended)', async () => {
    // Inside one transaction that is rolled back: the candidates are removed and seeded again as a fresh installation would see them.
    const sentinel = new Error('rollback');
    const seen: { key: string; isActive: boolean; skipApproval: boolean; risk: string | undefined }[] = [];
    await withSystem(async (tx) => {
      await tx.delete(schema.changeTemplates).where(inArray(schema.changeTemplates.key, [...CHANGE_TEMPLATE_KEYS]));
      const r = await seedChangeTemplates(tx);
      expect(r).toEqual({ total: c.standardCandidates, inserted: c.standardCandidates, tombstoned: 0 });
      for (const t of await tx.select().from(schema.changeTemplates).where(inArray(schema.changeTemplates.key, [...CHANGE_TEMPLATE_KEYS]))) seen.push({ key: t.key, isActive: t.isActive, skipApproval: t.skipApproval, risk: riskKey.get(t.riskId!) });
      throw sentinel;
    }).catch((e) => {
      if (e !== sentinel) throw e;
    });
    expect(seen).toHaveLength(c.standardCandidates);
    expect(seen.filter((t) => t.isActive)).toEqual([]);
    expect(seen.filter((t) => t.skipApproval)).toHaveLength(c.lowRiskCandidates);
    expect(seen.filter((t) => t.risk === 'medium' && t.skipApproval)).toEqual([]);
    expect(seen.filter((t) => DESTRUCTIVE_LOW_RISK_KEYS.includes(t.key)).map((t) => t.isActive)).toEqual(DESTRUCTIVE_LOW_RISK_KEYS.map(() => false));
    // The rollback left the database as it was.
    expect((await withSystem((tx) => tx.select({ id: schema.changeTemplates.id }).from(schema.changeTemplates))).length).toBe(all.length);
  });

  it('on this database the active candidates are exactly the ready-to-activate set when the demo switched them on, the eight destructive ones stay inactive and every Medium-risk candidate is a proposal', () => {
    const active = loaded.filter((t) => t.isActive).map((t) => t.key).sort();
    if (active.length) expect(active).toEqual([...READY_TO_ACTIVATE_KEYS].sort());
    expect(loaded.filter((t) => DESTRUCTIVE_LOW_RISK_KEYS.includes(t.key)).map((t) => t.isActive)).toEqual(DESTRUCTIVE_LOW_RISK_KEYS.map(() => false));
    expect(loaded.filter((t) => riskKey.get(t.riskId!) === 'medium' && t.isActive)).toEqual([]);
  });

  it('the list projects the leaf: path, candidate badge and risk, proposed = candidate and inactive, system; the proposed filter and the counts agree with the rows', async () => {
    const { items, counts, allInactive } = await adminFn((ctx) => changes.listTemplates(ctx, { all: true }));
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const t of loaded) {
      const v = byId.get(t.id)!;
      expect(v, t.key).toBeDefined();
      expect(v.path, t.key).toBe(t.description);
      expect(v.subcategoryLabel, t.key).toBe(t.name);
      expect(v.candidate, t.key).toBe(true);
      expect(v.candidateRisk, t.key).toBe(riskKey.get(t.riskId!));
      expect(v.proposed, t.key).toBe(!t.isActive);
      expect(v.system, t.key).toBe(true);
    }
    for (const key of LEGACY_KEYS) {
      const v = items.find((i) => i.key === key)!;
      expect(v.candidate).toBe(false);
      expect(v.candidateRisk).toBeNull();
      expect(v.proposed).toBe(false);
      expect(v.system).toBe(false);
      expect(v.path).toMatch(/^.+ › .+$/);
    }
    expect(counts.total).toBe(all.length);
    expect(counts.active).toBe(all.filter((t) => t.isActive).length);
    expect(counts.candidates).toBe(c.standardCandidates);
    expect(counts.candidatesActive).toBe(loaded.filter((t) => t.isActive).length);
    expect(counts.proposed).toBe(loaded.filter((t) => !t.isActive).length);
    expect(allInactive).toBe(counts.candidatesActive === 0);
    const proposed = await adminFn((ctx) => changes.listTemplates(ctx, { proposed: true }));
    expect(proposed.items.map((i) => i.key).sort()).toEqual(loaded.filter((t) => !t.isActive).map((t) => t.key).sort());
    expect(proposed.items.every((i) => i.proposed && !i.isActive && i.candidate)).toBe(true);
    // The default list is the active catalog; a search reaches the activity label too.
    const active = await adminFn((ctx) => changes.listTemplates(ctx));
    expect(active.items.every((i) => i.isActive)).toBe(true);
    expect((await adminFn((ctx) => changes.listTemplates(ctx, { all: true, q: 'delete backup data' }))).items.map((i) => i.key)).toEqual(['chg_0412']);
    expect((await adminFn((ctx) => changes.listTemplates(ctx, { all: true, subcategoryId: loaded[0]!.subcategoryId! }))).items.map((i) => i.id)).toEqual([loaded[0]!.id]);
  });

  it('is idempotent and honours tombstones: a second seed inserts nothing; a deleted candidate stays gone until it is re-created', async () => {
    const count = () => withSystem(async (tx) => (await tx.select({ n: sql<number>`count(*)::int` }).from(schema.changeTemplates))[0].n);
    const before = await count();
    await withSystem((tx) => seedDefaults(tx));
    expect(await count()).toBe(before);
    // A proposal nothing was raised from.
    const victim = loaded.find((t) => t.key === 'chg_0036')!;
    expect(victim.isActive).toBe(false);
    const [{ n: refs }] = await withSystem((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(schema.changeDetails).where(eq(schema.changeDetails.templateId, victim.id)));
    expect(refs).toBe(0);
    const deleted = await adminFn((ctx) => changes.deleteTemplate(ctx, victim.id));
    expect(deleted.tombstoned).toBe(true);
    expect(await withSystem((tx) => isTombstoned(tx, 'change_templates', victim.key))).toBe(true);
    try {
      await withSystem((tx) => seedDefaults(tx));
      expect(await count()).toBe(before - 1);
      expect(await withSystem((tx) => tx.select({ id: schema.changeTemplates.id }).from(schema.changeTemplates).where(eq(schema.changeTemplates.key, victim.key)))).toEqual([]);
    } finally {
      await withSystem((tx) => clearTombstone(tx, 'change_templates', victim.key));
      await withSystem((tx) => seedDefaults(tx));
    }
    expect(await count()).toBe(before);
    const [back] = await withSystem((tx) => tx.select().from(schema.changeTemplates).where(eq(schema.changeTemplates.key, victim.key)));
    expect(back.name).toBe(victim.name);
    expect(back.isActive).toBe(false);
    expect(back.subcategoryId).toBe(victim.subcategoryId);
    // Re-creating a deleted default by hand lifts its tombstone (same key) and the row is the administrator's from then on.
    await adminFn((ctx) => changes.deleteTemplate(ctx, back.id));
    expect(await withSystem((tx) => isTombstoned(tx, 'change_templates', victim.key))).toBe(true);
    try {
      const recreated = await adminFn((ctx) => changes.createTemplate(ctx, { key: victim.key, name: `${victim.name} (ours)`, subcategoryId: victim.subcategoryId, riskId: victim.riskId, skipApproval: false, isActive: false }));
      expect(recreated.categoryId).toBe(victim.categoryId);
      expect(await withSystem((tx) => isTombstoned(tx, 'change_templates', victim.key))).toBe(false);
      await withSystem((tx) => seedDefaults(tx));
      const [kept] = await withSystem((tx) => tx.select().from(schema.changeTemplates).where(eq(schema.changeTemplates.key, victim.key)));
      expect(kept.name).toBe(`${victim.name} (ours)`);
      expect(await count()).toBe(before);
    } finally {
      // Back to the seeded row for the tests that follow (and the next run): drop ours, lift the tombstone its deletion writes, seed again.
      await withSystem((tx) => tx.delete(schema.changeTemplates).where(eq(schema.changeTemplates.key, victim.key)));
      await withSystem((tx) => clearTombstone(tx, 'change_templates', victim.key));
      await withSystem((tx) => seedDefaults(tx));
    }
    const [restored] = await withSystem((tx) => tx.select().from(schema.changeTemplates).where(eq(schema.changeTemplates.key, victim.key)));
    expect(restored.name).toBe(victim.name);
    expect(restored.description).toBe(victim.description);
    expect(await count()).toBe(before);
    // Deleting a template the seed does not know leaves no tombstone.
    const own = await adminFn((ctx) => changes.createTemplate(ctx, { key: 'own_template_c5', name: 'Our own template', skipApproval: false }));
    expect((await adminFn((ctx) => changes.deleteTemplate(ctx, own.id))).tombstoned).toBe(false);
    expect(await withSystem((tx) => isTombstoned(tx, 'change_templates', 'own_template_c5'))).toBe(false);
  });

  it('a loaded candidate keeps its key; everything else is editable and survives a reseed', async () => {
    const t = loaded.find((x) => x.key === 'chg_0050')!;
    await expect(adminFn((ctx) => changes.updateTemplate(ctx, t.id, { key: 'chg_0050_renamed' }))).rejects.toThrow(/key of a loaded default cannot be changed/);
    const edited = await adminFn((ctx) => changes.updateTemplate(ctx, t.id, { key: t.key, name: `${t.name} (edited)`, implementationPlan: 'Remove the rules the owner confirmed as unused.', skipApproval: !t.skipApproval }));
    expect(edited.name).toBe(`${t.name} (edited)`);
    expect(edited.system).toBe(true);
    try {
      await withSystem((tx) => seedDefaults(tx));
      const [after] = await withSystem((tx) => tx.select().from(schema.changeTemplates).where(eq(schema.changeTemplates.id, t.id)));
      expect(after.name).toBe(`${t.name} (edited)`);
      expect(after.implementationPlan).toBe('Remove the rules the owner confirmed as unused.');
      expect(after.skipApproval).toBe(!t.skipApproval);
    } finally {
      await withSystem((tx) => tx.update(schema.changeTemplates).set({ name: t.name, implementationPlan: t.implementationPlan, skipApproval: t.skipApproval, updatedAt: t.updatedAt }).where(eq(schema.changeTemplates.id, t.id)));
    }
  });

  it('activates and deactivates the filtered candidates in one audited call, writing only the rows whose flag changes', async () => {
    // Read afresh: the tombstone test above re-created one candidate under a new id.
    const current = await withSystem((tx) => tx.select().from(schema.changeTemplates).where(inArray(schema.changeTemplates.key, [...CHANGE_TEMPLATE_KEYS])));
    const proposals = current.filter((t) => !t.isActive && riskKey.get(t.riskId!) === 'medium').slice(0, 3);
    expect(proposals).toHaveLength(3);
    const ids = proposals.map((t) => t.id);
    try {
      const on = await adminFn((ctx) => changes.bulkSetTemplatesActive(ctx, { ids, isActive: true }));
      expect(on).toEqual({ updated: 3, isActive: true, ids: expect.arrayContaining(ids) });
      const rows = await withSystem((tx) => tx.select({ id: schema.changeTemplates.id, isActive: schema.changeTemplates.isActive, skipApproval: schema.changeTemplates.skipApproval }).from(schema.changeTemplates).where(inArray(schema.changeTemplates.id, ids)));
      expect(rows.every((r) => r.isActive && !r.skipApproval)).toBe(true);
      // Already active: nothing written, nothing named.
      expect((await adminFn((ctx) => changes.bulkSetTemplatesActive(ctx, { ids, isActive: true }))).updated).toBe(0);
      // Activated Medium-risk candidates are no longer proposals, and still need approval.
      const { items } = await adminFn((ctx) => changes.listTemplates(ctx, { all: true }));
      expect(items.filter((i) => ids.includes(i.id)).every((i) => i.candidate && !i.proposed && i.isActive && !i.skipApproval)).toBe(true);
      const off = await adminFn((ctx) => changes.bulkSetTemplatesActive(ctx, { ids: [...ids, '00000000-0000-0000-0000-000000000000'], isActive: false }));
      expect(off.updated).toBe(3);
      const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action, metadata: schema.auditLog.metadata }).from(schema.auditLog).where(and(inArray(schema.auditLog.action, ['change_template.bulk_activate', 'change_template.bulk_deactivate']), eq(schema.auditLog.entityType, 'change_template'))));
      expect(audits.some((a) => a.action === 'change_template.bulk_activate' && (a.metadata as { count?: number }).count === 3)).toBe(true);
      expect(audits.some((a) => a.action === 'change_template.bulk_deactivate' && (a.metadata as { count?: number; requested?: number }).count === 3 && (a.metadata as { requested?: number }).requested === 4)).toBe(true);
    } finally {
      await withSystem((tx) => tx.update(schema.changeTemplates).set({ isActive: false }).where(inArray(schema.changeTemplates.id, ids)));
    }
  });
});

describe('the fulfilment team and the ticket category on catalog items (commit 6)', () => {
  const S = Math.random().toString(36).slice(2, 8);
  let admin: Principal;
  const asAdmin = <T,>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: `test-catalog-c6-${S}` }, fn);
  const made: string[] = [];
  const teamOf = async (key: string) => (await withSystem((tx) => tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.key, key)).limit(1)))[0]!.id;

  beforeAll(async () => {
    const [adm] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    admin = (await loadPrincipal(adm.id))!;
  });

  afterAll(async () => {
    if (made.length) await withSystem((tx) => tx.delete(schema.catalogItems).where(inArray(schema.catalogItems.id, made)));
  });

  it('every loaded item and the nine workplace items carry a team and a ticket category; the nine workplace items sit on the Service Desk, backfilled once under catalog_items_team_v1 and left alone once edited', async () => {
    const rows = await withSystem((tx) => tx.select({ id: schema.catalogItems.id, key: schema.catalogItems.key, teamId: schema.catalogItems.teamId, ticketCategoryId: schema.catalogItems.ticketCategoryId }).from(schema.catalogItems).where(or(sql`${schema.catalogItems.metadata}->>'system' = 'true'`, inArray(schema.catalogItems.key, WORKPLACE_ITEM_KEYS))));
    expect(rows.filter((r) => !r.teamId).map((r) => r.key)).toEqual([]);
    expect(rows.filter((r) => !r.ticketCategoryId).map((r) => r.key)).toEqual([]);
    const desk = await teamOf('service_desk');
    const nine = rows.filter((r) => WORKPLACE_ITEM_KEYS.includes(r.key));
    expect(nine.length).toBe(9);
    expect(nine.every((r) => r.teamId === desk)).toBe(true);
    expect(await withSystem((tx) => hasStamp(tx, CATALOG_ITEMS_TEAM_STAMP))).toBe(true);
    // An upgraded installation: one workplace item still has no team, an administrator moved another; the stamp is not there yet.
    const noc = await teamOf('noc');
    const [a, b] = nine;
    try {
      await withSystem(async (tx) => {
        await tx.update(schema.catalogItems).set({ teamId: null }).where(eq(schema.catalogItems.id, a!.id));
        await tx.update(schema.catalogItems).set({ teamId: noc }).where(eq(schema.catalogItems.id, b!.id));
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, CATALOG_ITEMS_TEAM_STAMP));
      });
      await withSystem((tx) => applyCatalogItemsTeamUpgrade(tx));
      const after = new Map((await withSystem((tx) => tx.select({ id: schema.catalogItems.id, teamId: schema.catalogItems.teamId }).from(schema.catalogItems).where(inArray(schema.catalogItems.id, [a!.id, b!.id])))).map((r) => [r.id, r.teamId]));
      expect(after.get(a!.id)).toBe(desk);
      expect(after.get(b!.id)).toBe(noc);
      const [stamp] = await withSystem((tx) => tx.select().from(schema.seedStamps).where(eq(schema.seedStamps.name, CATALOG_ITEMS_TEAM_STAMP)));
      expect(stamp!.detail).toEqual({ updated: 1, keys: [a!.key] });
      // Stamped, the backfill never runs again: a team cleared later stays cleared for the administrator to decide.
      await withSystem((tx) => tx.update(schema.catalogItems).set({ teamId: null }).where(eq(schema.catalogItems.id, a!.id)));
      await withSystem((tx) => applyCatalogItemsTeamUpgrade(tx));
      expect((await withSystem((tx) => tx.select({ teamId: schema.catalogItems.teamId }).from(schema.catalogItems).where(eq(schema.catalogItems.id, a!.id))))[0]!.teamId).toBeNull();
    } finally {
      await withSystem((tx) => tx.update(schema.catalogItems).set({ teamId: desk }).where(inArray(schema.catalogItems.id, [a!.id, b!.id])));
    }
  });

  it('30/31. an active item is saved only with a fulfilment team and a ticket category, both named in one refusal; an inactive one may lack both until it is activated; relaxed, the bare active item is saved; the list filters find the gaps', async () => {
    const desk = await teamOf('service_desk');
    const category = categories[0]!;
    const bare = { key: `c6_bare_${S}`, name: `Bare item ${S}`, formSchema: [], portalVisible: false };
    await withSetting('enforcement.catalog_item_team_required', true, () => withSetting('enforcement.catalog_item_category_required', true, async () => {
      const err = (await asAdmin((ctx) => createItem(ctx, bare)).catch((e: unknown) => e)) as ValidationError & { details?: { rule?: string; missing?: string[]; fields?: string[]; rules?: { rule: string }[] } };
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.message).toBe(`Give "Bare item ${S}" a fulfilment team before activating it. Missing: a team, a ticket category`);
      expect(err.details).toMatchObject({ rule: 'enforcement.catalog_item_team_required', missing: ['a team'], fields: ['teamId'] });
      expect(err.details?.rules?.map((r) => r.rule)).toEqual(['enforcement.catalog_item_team_required', 'enforcement.catalog_item_category_required']);
      const parked = await asAdmin((ctx) => createItem(ctx, { ...bare, isActive: false }));
      made.push(parked.id);
      await expect(asAdmin((ctx) => updateItem(ctx, parked.id, { isActive: true }))).rejects.toThrow(/a fulfilment team before activating it/);
      await expect(asAdmin((ctx) => updateItem(ctx, parked.id, { isActive: true, teamId: desk }))).rejects.toThrow(`Give "Bare item ${S}" a ticket category`);
      const live = await asAdmin((ctx) => updateItem(ctx, parked.id, { isActive: true, teamId: desk, ticketCategoryId: category.id }));
      expect(live.isActive).toBe(true);
      await expect(asAdmin((ctx) => updateItem(ctx, parked.id, { teamId: null }))).rejects.toThrow(/a fulfilment team/);
      await expect(asAdmin((ctx) => updateItem(ctx, parked.id, { ticketCategoryId: null }))).rejects.toThrow(/a ticket category/);
      // Deactivating needs nothing and may clear both.
      const back = await asAdmin((ctx) => updateItem(ctx, parked.id, { isActive: false, teamId: null, ticketCategoryId: null }));
      expect([back.teamId, back.ticketCategoryId]).toEqual([null, null]);
      // The doors of Administration → Overview: the inactive gap shows among all items, not among the active ones.
      expect((await asAdmin((ctx) => listItems(ctx, { withoutTeam: true }))).items.map((i) => i.id)).toContain(parked.id);
      expect((await asAdmin((ctx) => listItems(ctx, { withoutCategory: true }))).items.map((i) => i.id)).toContain(parked.id);
      expect((await asAdmin((ctx) => listItems(ctx, { withoutTeam: true, active: true }))).items.map((i) => i.id)).not.toContain(parked.id);
    }));
    const relaxed = await withSetting('enforcement.catalog_item_team_required', false, () => withSetting('enforcement.catalog_item_category_required', false, () => asAdmin((ctx) => createItem(ctx, { ...bare, key: `c6_relaxed_${S}` }))));
    made.push(relaxed.id);
    expect(relaxed.isActive).toBe(true);
    expect([relaxed.teamId, relaxed.ticketCategoryId]).toEqual([null, null]);
  });
});
