import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { tombstonedKeys } from './tombstones';
import { CATALOG_REPORT, CLASSIFICATION_ROWS } from './rows';

/**
 * The standard-change candidates of the change activity master (catalog
 * defaults batch, commit 5; plan section 3.3, Q11 as amended by the owner).
 *
 * The 701 change activities are classification (leaves of `ticket_subcategory`
 * with the master's attributes in `metadata`, loaded in commit 1). Only the 107
 * rows the master marks `Standard Model Candidate = Yes - Candidate` become
 * `change_templates`, one per activity under the same key (`chg_0412`), so a
 * change raised from the template is classified root › sub › activity and
 * the template page can read the candidate badge from the leaf.
 *
 * Nothing is pre-approved on an installation whose CAB has approved nothing:
 * every candidate loads with `is_active = false`. The 41 Low-risk ones ("Low if
 * approved model conditions are met") carry `skip_approval = true`, ready to
 * switch on; the 66 Medium-risk ones carry `skip_approval = false` and stay
 * proposals that need approval even once activated. Eight Low-risk candidates
 * are destructive (delete backup data, delete snapshots, upgrade the backup
 * software: `report.flags.destructiveLowRisk`) and the demo leaves them inactive
 * too; the other 33 (`report.flags.readyToActivate`) are the ones the demo
 * activates so its CAB queue and standard-change catalog have content.
 *
 * Per template: `key` = the leaf key, `name` and `title_template` = the
 * activity, `description` and `description_template` = `Main › Sub › Activity`,
 * `change_type` standard, `category_id` = the sub, `subcategory_id` = the leaf,
 * `risk_id` = `change_risk` by Typical Risk, the plans empty (the master has
 * none; administrators fill them), `justification` names the source and the
 * risk. Rows are inserted if missing by key and never updated; a template the
 * administrator deleted stays deleted through its tombstone. The four platform
 * templates of `defaults.ts` (`fw_patch`, `server_patching`, `switch_port_change`,
 * `cert_renewal`) stay on their table-empty guard as administrator-editable rows
 * without the system lock, the pattern of the nine Workplace request items.
 */

export interface ChangeTemplateRow {
  key: string;
  name: string;
  /** The activity sub's `ticket_category` key. */
  sub: string;
  /** `Main › Sub › Activity`. */
  path: string;
  risk: 'low' | 'medium';
  sourceId: string;
  /** One of the eight destructive Low-risk candidates (Q11): stays inactive in the demo too. */
  destructive: boolean;
  /** Low-risk and not destructive: pre-approved once the CAB activates it; the demo activates these. */
  readyToActivate: boolean;
}

// Roots and subs of both tree files: the mains the change master shares with the incident master (Network, Server, ...) are rows of incident-tree.json.
const rootLabel = new Map(CLASSIFICATION_ROWS.roots.map((r) => [r.key, r.label]));
const subs = new Map(CLASSIFICATION_ROWS.categories.map((c) => [c.key, c]));

/** The eight destructive Low-risk candidate keys (`report.flags.destructiveLowRisk`). */
export const DESTRUCTIVE_LOW_RISK_KEYS: readonly string[] = CATALOG_REPORT.flags.destructiveLowRisk;
/** The 33 non-destructive Low-risk candidate keys the demo activates (`report.flags.readyToActivate`). */
export const READY_TO_ACTIVATE_KEYS: readonly string[] = CATALOG_REPORT.flags.readyToActivate;

function fail(msg: string): never {
  throw new Error(`catalog defaults (change templates): ${msg}`);
}

function buildRows(): ChangeTemplateRow[] {
  const destructive = new Set(DESTRUCTIVE_LOW_RISK_KEYS);
  const ready = new Set(READY_TO_ACTIVATE_KEYS);
  const rows: ChangeTemplateRow[] = [];
  for (const leaf of CLASSIFICATION_ROWS.leaves) {
    const m = leaf.metadata;
    if (m.standardCandidate !== 'yes') continue;
    const risk = m.risk;
    if (risk !== 'low' && risk !== 'medium') fail(`${leaf.key} is a standard candidate with risk "${String(risk)}" (expected low or medium)`);
    const sub = subs.get(leaf.parent ?? '') ?? fail(`${leaf.key} names sub ${leaf.parent}, which the tree files do not define`);
    const root = rootLabel.get(sub.parent ?? '') ?? fail(`${sub.key} names root ${sub.parent}, which the tree files do not define`);
    rows.push({
      key: leaf.key,
      name: leaf.label,
      sub: sub.key,
      path: `${root} › ${sub.label} › ${leaf.label}`,
      risk,
      sourceId: String(m.sourceId),
      destructive: destructive.has(leaf.key),
      readyToActivate: ready.has(leaf.key),
    });
  }
  const c = CATALOG_REPORT.counts.change;
  if (rows.length !== c.standardCandidates) fail(`${rows.length} candidates in change-activities.json, ${c.standardCandidates} in report.json`);
  for (const key of [...destructive, ...ready]) if (!rows.some((r) => r.key === key && r.risk === 'low')) fail(`${key} is flagged in report.json but is not a Low-risk candidate`);
  return rows;
}

/** The 107 standard-change candidates of the master, in source order. */
export const CHANGE_TEMPLATE_ROWS: readonly ChangeTemplateRow[] = buildRows();
/** The keys the seed knows: the template page locks their key and a delete tombstones them. */
export const CHANGE_TEMPLATE_KEYS: ReadonlySet<string> = new Set(CHANGE_TEMPLATE_ROWS.map((r) => r.key));

export const CHANGE_TEMPLATE_JUSTIFICATION = (risk: 'low' | 'medium') => `Standard change model candidate from the change activity master (${risk} risk).`;

const CHUNK = 100;

export interface ChangeTemplatesResult {
  total: number;
  inserted: number;
  /** Keys an administrator deleted (tombstoned): skipped. */
  tombstoned: number;
}

/**
 * Inserts the candidate templates that are missing by key (and not tombstoned),
 * in chunks of 100 per statement, every one inactive. Nothing existing is
 * touched. A sub, a leaf or a risk option missing from the database is a
 * generator or seed-order error and throws.
 */
export async function seedChangeTemplates(tx: Tx): Promise<ChangeTemplatesResult> {
  const rows = CHANGE_TEMPLATE_ROWS;
  const tombstones = await tombstonedKeys(tx, 'change_templates');
  const existing = new Set((await tx.select({ key: schema.changeTemplates.key }).from(schema.changeTemplates)).map((r) => r.key));
  const pending = rows.filter((r) => !existing.has(r.key) && !tombstones.has(r.key));
  const result: ChangeTemplatesResult = { total: rows.length, inserted: 0, tombstoned: rows.filter((r) => tombstones.has(r.key)).length };
  if (!pending.length) return result;

  const o = schema.configOptions;
  const keyed = async (type: string, keys: string[]) => new Map((await tx.select({ id: o.id, key: o.key }).from(o).where(and(eq(o.type, type), inArray(o.key, keys)))).map((r) => [r.key, r.id]));
  const subIds = await keyed('ticket_category', [...new Set(pending.map((r) => r.sub))]);
  const leafIds = await keyed('ticket_subcategory', pending.map((r) => r.key));
  const riskIds = await keyed('change_risk', ['low', 'medium']);

  for (let i = 0; i < pending.length; i += CHUNK) {
    const values = pending.slice(i, i + CHUNK).map((r) => ({
      key: r.key,
      name: r.name,
      description: r.path,
      changeType: 'standard',
      categoryId: subIds.get(r.sub) ?? fail(`${r.key} names sub ${r.sub}, which is not loaded`),
      subcategoryId: leafIds.get(r.key) ?? fail(`${r.key} has no classification leaf loaded`),
      serviceId: null,
      riskId: riskIds.get(r.risk) ?? fail(`the change_risk option ${r.risk} is not seeded`),
      titleTemplate: r.name,
      descriptionTemplate: r.path,
      justification: CHANGE_TEMPLATE_JUSTIFICATION(r.risk),
      implementationPlan: null,
      testPlan: null,
      backoutPlan: null,
      communicationPlan: null,
      downtimeExpectedMinutes: null,
      // Low-risk candidates are pre-approved once the CAB activates them; Medium-risk ones need approval even then.
      skipApproval: r.risk === 'low',
      customerIds: [] as string[],
      // Q11 (amended): nothing is pre-approved on an installation whose CAB has approved nothing.
      isActive: false,
    }));
    const done = await tx.insert(schema.changeTemplates).values(values).onConflictDoNothing().returning({ id: schema.changeTemplates.id });
    result.inserted += done.length;
  }
  return result;
}
