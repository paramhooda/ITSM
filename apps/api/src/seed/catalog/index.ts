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
 * insert-if-empty seeds. Commit 3 adds the thirteen teams (`TEAM_SEEDS` in
 * options.ts, seeded by `seedTeams`) and, in `routing.ts`, the 25 → 13 assignment
 * group map and the 38 routing rules seeded once through `seedCatalogDefaults`.
 * Commit 4 loads the 498 request items (`items.ts`, from `data/request-items.json`:
 * sub, team, approval by workflow key, P3, fulfilment class, portal visibility
 * per N16, the generic forms per N17) through the same entry point; the nine
 * platform workplace items of `defaults.ts` stay as they are. Commit 5 loads the
 * 107 standard-change candidates as `change_templates` (`templates.ts`, keyed
 * like their leaves, every one inactive until the CAB activates it: Q11 as
 * amended) through the same entry point; the four legacy templates stay.
 *
 * Normalisation at load (every rule is in `scripts/catalog/rules.mjs` and listed
 * with its rows in `data/report.json` and `docs/CATALOG-DEFAULTS.md`): N1 whitespace,
 * N2 " and " -> " & " in the change master's mains and subs, N3 Reviews & Governance,
 * N4 the Network Security team fold, N5 UK spelling where the files disagree, N6 slug
 * keys with the master id as the leaf and item key, N7 same-named catalogs under two
 * areas kept apart, N8 Other kept and sorted last, N9 Normal -> P3, N10 the fulfilment
 * class, N11 Approval Required -> the customer_approval workflow, N12 the change facet
 * as metadata, N13 change attributes as enums, N14 the request Child as metadata and
 * path, N15 source ids kept, N16 internal items portal-hidden, N17 generic request
 * forms, N18 synonym roots merged. Q10: the Network copies of DNS and DHCP and the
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
import { seedTree, type OptionIds } from './tree';
import { applyLegacyCategoryUpgrade, applyLegacyTemplateUpgrade, applyIntegrationDefaultsUpgrade } from './legacy';
import { CATALOG_REPORT, CLASSIFICATION_ROWS } from './rows';
import { seedAssignmentRules, upgradeAssignmentRuleRoots, ASSIGNMENT_RULE_SPECS } from './routing';
import { seedRequestItems } from './items';
import { seedChangeTemplates } from './templates';

export { CATALOG_REPORT, CLASSIFICATION_ROWS };
export { REQUEST_ITEMS, REQUEST_FORMS, REQUEST_APPROVAL_WORKFLOW_KEY, seedRequestItems, type RequestItemRow, type RequestFormField } from './items';
export { TEAMS_MAP, ASSIGNMENT_RULE_SPECS, COMMERCIAL_FIRST_LEAF_KEYS, seedAssignmentRules, assignmentRulesSeeded, addRootsToSeededRules, upgradeAssignmentRuleRoots, ASSIGNMENT_RULES_STAMP, ASSIGNMENT_RULES_ROOTS_STAMP } from './routing';
export { CHANGE_TEMPLATE_ROWS, CHANGE_TEMPLATE_KEYS, CHANGE_TEMPLATE_JUSTIFICATION, DESTRUCTIVE_LOW_RISK_KEYS, READY_TO_ACTIVATE_KEYS, seedChangeTemplates, type ChangeTemplateRow } from './templates';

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
 * The rows that need workflows, policies, classes and teams: the routing rules
 * (commit 3), the request items (commit 4) and the change templates (commit 5);
 * called after the SLA, approval, change and team seeds.
 */
export async function seedCatalogDefaults(tx: Tx): Promise<void> {
  const rules = await seedAssignmentRules(tx);
  logger.info({ rules: rules.total, seeded: rules.applied }, `catalog defaults: ${ASSIGNMENT_RULE_SPECS.length} assignment rules (${rules.applied ? 'seeded once' : 'already seeded'})`);
  // The root rules name their root (stamp assignment_rules_v2): an installation whose rules predate it gets the root added once; a fresh seed finds nothing to change.
  const roots = await upgradeAssignmentRuleRoots(tx);
  if (roots.applied) logger.info({ updated: roots.updated }, `catalog defaults: root rules name their service area (${roots.updated} rule${roots.updated === 1 ? '' : 's'} updated)`);
  const items = await seedRequestItems(tx);
  logger.info(
    { items: items.total, inserted: items.inserted, tombstoned: items.tombstoned, withoutApproval: items.withoutApproval.length },
    `catalog defaults: ${items.total} request items (${items.inserted} new${items.tombstoned ? `, ${items.tombstoned} deleted by an administrator and left out` : ''})`,
  );
  const templates = await seedChangeTemplates(tx);
  logger.info(
    { templates: templates.total, inserted: templates.inserted, tombstoned: templates.tombstoned },
    `catalog defaults: ${templates.total} standard-change candidate templates (${templates.inserted} new, loaded inactive until the CAB activates them${templates.tombstoned ? `, ${templates.tombstoned} deleted by an administrator and left out` : ''})`,
  );
}
