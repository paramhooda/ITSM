import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { logger } from '@/core/logger';
import { tombstonedKeys } from './tombstones';
import requestItemsJson from './data/request-items.json';

/**
 * The service request catalog from the request master (catalog defaults batch,
 * commit 4; plan section 3.2). The generator writes one row per activity into
 * `data/request-items.json`; this module inserts each as a `catalog_items` row
 * if missing by key and never updates it afterwards, so an administrator's edit
 * (a form, a team, an approval, the portal flag, the class) survives every start,
 * and a deleted item stays deleted through its tombstone.
 *
 * Per item: `key` = the master id (`n_0001`, `m3_0333`), `name` = the activity,
 * `description` = the `Main › Sub › Child` path (N14), `ticket_category_id` = the
 * activity sub of the shared tree, `team_id` from the assignment group through
 * `teams-map.json` (N4), `approval_workflow_id` = the workflow keyed
 * `customer_approval` where the master says Approval Required (N11; a missing
 * or inactive workflow loads the item without approval and is logged, never a
 * failed start), `default_priority_id` = P3 (N9), `fulfilment_class_id` = F1 to
 * F4 (N10), `portal_visible` false on the internal items (N16), `form_schema`
 * the generic form of the item's kind (N17) or empty (the portal and the staff
 * form then ask the required *Details* field), `metadata` with `system: true`
 * and the provenance (`sourceId`, `child`, `assignmentGroup`, `fulfilmentClass`,
 * the rule flags). `category_id` (the service catalog grouping) stays null.
 *
 * A sub, a team, the priority or a class missing from the database is a
 * generator or seed-order error and throws (the data files are generated
 * together and the teams and classes are seeded earlier in `seedDefaults`).
 */

export interface RequestFormField {
  key: string;
  label: string;
  type: string;
  required: boolean;
  options?: string[];
  helpText?: string;
}

export interface RequestItemRow {
  key: string;
  name: string;
  description: string;
  /** The activity sub's `ticket_category` key. */
  sub: string;
  /** The team key its assignment group folds onto. */
  team: string;
  approval: boolean;
  /** The `fulfilment_class` option key. */
  class: string;
  portalVisible: boolean;
  formKind: string | null;
  sortOrder: number;
  metadata: Record<string, unknown>;
}

interface RequestItemsFile {
  _source: Record<string, unknown>;
  rules: string[];
  forms: Record<string, RequestFormField[]>;
  items: RequestItemRow[];
}

const file = requestItemsJson as unknown as RequestItemsFile;

/** The 498 request items of the master, in source order. */
export const REQUEST_ITEMS: readonly RequestItemRow[] = file.items;
/** The N17 form kinds and their fields, as the generator wrote them. */
export const REQUEST_FORMS: Readonly<Record<string, RequestFormField[]>> = file.forms;
/** The workflow the master's "Approval Required = Yes" maps onto, by key. */
export const REQUEST_APPROVAL_WORKFLOW_KEY = 'customer_approval';

const CHUNK = 100;

export interface RequestItemsResult {
  total: number;
  inserted: number;
  /** Keys an administrator deleted (tombstoned): skipped. */
  tombstoned: number;
  /** Items the master marks for approval that loaded without one because the workflow is missing or inactive (keys). */
  withoutApproval: string[];
}

function fail(msg: string): never {
  throw new Error(`catalog defaults (request items): ${msg}`);
}

async function keyedIds(tx: Tx, type: string, keys: string[]): Promise<Map<string, string>> {
  if (!keys.length) return new Map();
  const rows = await tx.select({ id: schema.configOptions.id, key: schema.configOptions.key }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), inArray(schema.configOptions.key, keys)));
  return new Map(rows.map((r) => [r.key, r.id]));
}

/**
 * Inserts the request items that are missing by key (and not tombstoned), in
 * chunks of 100 per statement. Nothing existing is touched. Returns the counts
 * for the seed log.
 */
export async function seedRequestItems(tx: Tx): Promise<RequestItemsResult> {
  const rows = REQUEST_ITEMS;
  const tombstones = await tombstonedKeys(tx, 'catalog_items');
  const existing = new Set((await tx.select({ key: schema.catalogItems.key }).from(schema.catalogItems)).map((r) => r.key));
  const pending = rows.filter((r) => !existing.has(r.key) && !tombstones.has(r.key));
  const tombstoned = rows.filter((r) => tombstones.has(r.key)).length;
  const result: RequestItemsResult = { total: rows.length, inserted: 0, tombstoned, withoutApproval: [] };
  if (!pending.length) return result;

  const subs = await keyedIds(tx, 'ticket_category', [...new Set(pending.map((r) => r.sub))]);
  const classes = await keyedIds(tx, 'fulfilment_class', [...new Set(pending.map((r) => r.class))]);
  const [p3] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_priority'), eq(schema.configOptions.key, 'p3'))).limit(1);
  if (!p3) fail('the priority p3 is not seeded');
  const teamRows = await tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams).where(inArray(schema.teams.key, [...new Set(pending.map((r) => r.team))]));
  const teams = new Map(teamRows.map((t) => [t.key, t.id]));
  const [workflow] = await tx.select({ id: schema.approvalWorkflows.id, isActive: schema.approvalWorkflows.isActive }).from(schema.approvalWorkflows).where(eq(schema.approvalWorkflows.key, REQUEST_APPROVAL_WORKFLOW_KEY)).limit(1);
  const approvalId = workflow?.isActive ? workflow.id : null;

  for (let i = 0; i < pending.length; i += CHUNK) {
    const chunk = pending.slice(i, i + CHUNK);
    const values = chunk.map((r) => {
      const ticketCategoryId = subs.get(r.sub) ?? fail(`${r.key} names sub ${r.sub}, which is not loaded`);
      const teamId = teams.get(r.team) ?? fail(`${r.key} names team ${r.team}, which is not seeded`);
      const fulfilmentClassId = classes.get(r.class) ?? fail(`${r.key} names fulfilment class ${r.class}, which is not seeded`);
      if (r.formKind && !REQUEST_FORMS[r.formKind]) fail(`${r.key} names form kind ${r.formKind}, which request-items.json does not define`);
      if (r.approval && !approvalId) result.withoutApproval.push(r.key);
      return {
        key: r.key,
        name: r.name,
        description: r.description,
        categoryId: null,
        icon: null,
        formSchema: (r.formKind ? REQUEST_FORMS[r.formKind] : []) as unknown as Record<string, unknown>[],
        slaPolicyId: null,
        teamId,
        approvalWorkflowId: r.approval ? approvalId : null,
        ticketCategoryId,
        defaultPriorityId: p3.id,
        serviceId: null,
        fulfilmentClassId,
        fulfilmentInstructions: null,
        customerIds: [] as string[],
        portalVisible: r.portalVisible,
        isActive: true,
        sortOrder: r.sortOrder,
        metadata: { ...r.metadata, system: true },
      };
    });
    const done = await tx.insert(schema.catalogItems).values(values).onConflictDoNothing().returning({ id: schema.catalogItems.id });
    result.inserted += done.length;
  }
  if (result.withoutApproval.length) {
    logger.warn({ workflow: REQUEST_APPROVAL_WORKFLOW_KEY, items: result.withoutApproval.length, keys: result.withoutApproval.slice(0, 20) }, `catalog defaults: the approval workflow ${REQUEST_APPROVAL_WORKFLOW_KEY} is ${workflow ? 'inactive' : 'missing'}; ${result.withoutApproval.length} request items loaded without approval (set the workflow per item on the Catalog page)`);
  }
  return result;
}
