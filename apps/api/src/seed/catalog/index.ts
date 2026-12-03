/**
 * System defaults from the owner's catalog masters.
 *
 * Sources (copies under `apps/api/scripts/catalog/masters/`, SHA-256 in each
 * data file's `_source` block):
 *   incident_catalog.xlsx         Service Area -> Catalog -> Incident Type        (766 rows)
 *   service_request_catalog.xlsx  Main -> Sub -> Child -> Activity, approval, class, group (498 rows)
 *   change_activity_master.xlsx   Main -> Sub -> Activity with change attributes  (701 rows; uploaded as the "problem activity master")
 *
 * What this module loads (commit 1 of the catalog defaults batch): the three
 * classification trees as option lists, one mechanism for all of them:
 *   ticket_service_area  25 roots      14 incident areas + 19 activity mains, 5 identical names and 4 synonyms merged (N18), + the platform root amc_field
 *   ticket_category      242 rows      80 incident catalogs + 153 activity subs shared by requests and changes, + 8 AMC categories and the Workplace sub (options.ts)
 *   ticket_subcategory   1,470 rows    766 incident types + 701 change activities, + 3 AMC leaves (options.ts)
 * Commit 2 adds the four request fulfilment classes (`fulfilment_class` in
 * options.ts) and, in `sla.ts`, the three calendars, the four SLA policies and the
 * three approval workflows by key, called from `seedDefaults` in place of the old
 * insert-if-empty seeds. Later commits load the 13 teams and the routing rules,
 * the 498 request items and the standard-change templates through
 * `seedCatalogDefaults`.
 *
 * Normalisation at load (every rule is in `scripts/catalog/rules.mjs` and listed
 * with its rows in `data/report.json` and `docs/CATALOG-DEFAULTS.md`): N1 whitespace,
 * N2 " and " -> " & " in the change master's mains and subs, N3 Reviews & Governance,
 * N5 UK spelling where the files disagree, N6 slug keys with the master id as the leaf
 * key, N7 same-named catalogs under two areas kept apart, N8 Other kept and sorted
 * last, N12 the change facet as metadata, N13 change attributes as enums, N15 source
 * ids kept, N18 synonym roots merged. Q10: the Network copies of DNS and DHCP and the
 * End User Computing copy of Endpoint Security load inactive, one active node per concept.
 *
 * Seeding semantics (plan section 4): every row is inserted if missing by (type, key)
 * and never updated; one-off changes are stamped upgrades in `seed_stamps`; legacy
 * content is an upgrade target, never a fresh insert, so a fresh database holds
 * nothing inactive except the Q10 copies. The data files are generated together by
 * `scripts/catalog/generate-defaults.mjs`, so a reference missing from them throws.
 *
 * Order in `seedDefaults`: `seedClassificationDefaults` runs before `seedOptions`
 * so the platform rows of options.ts (the Workplace sub under End User Computing)
 * can resolve their parent in the trees; `applyClassificationUpgrades` runs after
 * `seedOptions` and `applyOptionUpgrades` because the stamps need the platform
 * rows (amc_field, Workplace) to exist.
 */
import type { Tx } from '@/db/client';
import { logger } from '@/core/logger';
import { seedTree, type TreeRow, type OptionIds } from './tree';
import { applyLegacyCategoryUpgrade, applyLegacyTemplateUpgrade, applyIntegrationDefaultsUpgrade } from './legacy';
import incidentTreeJson from './data/incident-tree.json';
import activityTreeJson from './data/activity-tree.json';
import changeActivitiesJson from './data/change-activities.json';
import reportJson from './data/report.json';

interface TreeFile {
  roots?: TreeRow[];
  categories?: TreeRow[];
  leaves?: TreeRow[];
}

const incidentTree = incidentTreeJson as unknown as TreeFile;
const activityTree = activityTreeJson as unknown as TreeFile;
const changeActivities = changeActivitiesJson as unknown as TreeFile;

/** The generator's report (`data/report.json`): counts, normalisations, inactive rows, platform rows. Tests and the seed log read it, never a typed-in number. */
export const CATALOG_REPORT = reportJson as unknown as {
  counts: {
    options: { roots: number; categories: number; leaves: number };
    platform: { roots: number; categories: number; leaves: number };
    totals: { roots: number; categories: number; leaves: number };
    incident: { areas: number; catalogs: number; types: number; other: number; inactiveCatalogs: number; inactiveTypes: number };
    activity: { mains: number; subs: number; shared: number; requestOnly: number; changeOnly: number; changeActivities: number };
  };
  roots: { key: string; label: string; domain: string; appliesTo: string[]; source: string; sourceNames: string[] }[];
  loadedInactive: { key: string; label: string; root: string; activeCopy: string; leaves: string[] }[];
  otherLeaves: string[];
  platformAdded: { type: string; key: string; parent?: string }[];
};

/** The rows the three data files define, in load order: roots, categories, leaves. */
export const CLASSIFICATION_ROWS = {
  roots: [...(incidentTree.roots ?? []), ...(activityTree.roots ?? [])],
  categories: [...(incidentTree.categories ?? []), ...(activityTree.categories ?? [])],
  leaves: [...(incidentTree.leaves ?? []), ...(changeActivities.leaves ?? [])],
};

export interface ClassificationCounts {
  roots: { inserted: number; total: number };
  categories: { inserted: number; total: number };
  leaves: { inserted: number; total: number };
}

/**
 * Loads the three trees: insert-if-missing by (type, key), parents resolved level
 * by level, `isSystem: true`, the Q10 copies inactive. Runs on every start before
 * the platform option lists; the second and later starts insert nothing.
 */
export async function seedClassificationDefaults(tx: Tx): Promise<ClassificationCounts> {
  const ids: OptionIds = new Map();
  const roots = await seedTree(tx, 'ticket_service_area', CLASSIFICATION_ROWS.roots, null, ids);
  const categories = await seedTree(tx, 'ticket_category', CLASSIFICATION_ROWS.categories, 'ticket_service_area', ids);
  const leaves = await seedTree(tx, 'ticket_subcategory', CLASSIFICATION_ROWS.leaves, 'ticket_category', ids);
  const total = roots.total + categories.total + leaves.total;
  const inserted = roots.inserted + categories.inserted + leaves.inserted;
  logger.info(
    { roots: roots.total, categories: categories.total, leaves: leaves.total, inserted },
    `catalog defaults: ${total} classification options (${inserted} new): ${roots.total} roots, ${categories.total} categories, ${leaves.total} leaves from the masters`,
  );
  return { roots, categories, leaves };
}

/**
 * The stamped upgrades for an installation that predates the trees (`legacy.ts`),
 * in an order that lets the usage count see the re-pointed templates and
 * integrations first. Needs the platform rows of options.ts, so it runs after
 * `seedOptions`.
 */
export async function applyClassificationUpgrades(tx: Tx) {
  await applyLegacyTemplateUpgrade(tx);
  await applyIntegrationDefaultsUpgrade(tx);
  await applyLegacyCategoryUpgrade(tx);
}

/**
 * Hook for the rows that need workflows, policies, classes and teams (request
 * items, change templates, routing rules): filled by the commits that follow;
 * called after the SLA, approval, change and team seeds.
 */
export async function seedCatalogDefaults(_tx: Tx): Promise<void> {
  // Commit 4 (request items), commit 5 (change templates) and commit 3 (routing rules) load here.
}
