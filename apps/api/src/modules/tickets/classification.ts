import { sql } from 'drizzle-orm';
import { OPTION_PARENT_TYPES, type OptionType } from '@itsm/shared';
import type { Tx } from '@/db/client';

/**
 * The classification tree is three chained option types (`ticket_service_area`
 * → `ticket_category` → `ticket_subcategory`) linked through `parent_id`; a
 * ticket stores the category and the leaf, and the root is a roll-up reached
 * through the parent chain. This is the one place that walks the chain, so the
 * list, the detail, the portal, the dashboards, the reports and contract scope
 * all print the same "Root › Category › Leaf" and agree on which root a
 * category belongs to. A parentless category (an administrator may create one)
 * is its own root in every roll-up and reads without a prefix.
 */

export const PATH_SEPARATOR = ' › ';

export interface PathNode {
  id: string;
  key: string;
  label: string;
  type: string;
  isActive: boolean;
}

export interface ClassificationNode extends PathNode {
  parentId: string | null;
  domain: string;
  appliesTo: string[];
  metadata: Record<string, unknown>;
  /** Ancestors first: [root, category] for a leaf, [root] for a category, [] for a root. */
  ancestors: PathNode[];
  /** The root of the chain (the node itself for a root or a parentless category). */
  rootId: string;
  rootLabel: string;
  /** "Root › Category › Leaf" (as deep as the node goes). */
  pathLabel: string;
  /** The ids a scope item or a filter on this node's category may name: the node and its ancestors. */
  ancestorIds: string[];
}

/** The option types that form the classification chain, leaf first. */
export const CLASSIFICATION_TYPES = ['ticket_service_area', 'ticket_category', 'ticket_subcategory'] as const;
export type ClassificationType = (typeof CLASSIFICATION_TYPES)[number];
export const isClassificationType = (type: string): type is ClassificationType => (CLASSIFICATION_TYPES as readonly string[]).includes(type);

/** The chain of parent types above `type` (`ticket_subcategory` → ['ticket_category', 'ticket_service_area']). */
export function parentChain(type: string): string[] {
  const out: string[] = [];
  let t: string | undefined = OPTION_PARENT_TYPES[type as OptionType];
  while (t && !out.includes(t)) {
    out.push(t);
    t = OPTION_PARENT_TYPES[t as OptionType];
  }
  return out;
}

type Raw = { id: string; type: string; key: string; label: string; parentId: string | null; domain: string; appliesTo: string[]; metadata: unknown; isActive: boolean; p1Id: string | null; p1Type: string | null; p1Key: string | null; p1Label: string | null; p1Active: boolean | null; p1Parent: string | null; p2Id: string | null; p2Type: string | null; p2Key: string | null; p2Label: string | null; p2Active: boolean | null };

const node = (id: string | null, type: string | null, key: string | null, label: string | null, isActive: boolean | null): PathNode | null => (id && type && key && label ? { id, type, key, label, isActive: !!isActive } : null);

export const joinPath = (labels: (string | null | undefined)[]) => labels.filter((l): l is string => !!l).join(PATH_SEPARATOR);

/**
 * Resolves option ids (categories, leaves or roots, mixed) to their node with
 * the parent chain, in one query with two self-joins on `config_options`. Ids
 * that do not exist are left out of the map.
 */
export async function classificationPath(tx: Tx, ids: (string | null | undefined)[]): Promise<Map<string, ClassificationNode>> {
  const clean = [...new Set(ids.filter((x): x is string => !!x))];
  const out = new Map<string, ClassificationNode>();
  if (!clean.length) return out;
  const res = await tx.execute(sql`
    SELECT o.id, o.type, o.key, o.label, o.parent_id AS "parentId", o.domain, o.applies_to AS "appliesTo", o.metadata, o.is_active AS "isActive",
           p1.id AS "p1Id", p1.type AS "p1Type", p1.key AS "p1Key", p1.label AS "p1Label", p1.is_active AS "p1Active", p1.parent_id AS "p1Parent",
           p2.id AS "p2Id", p2.type AS "p2Type", p2.key AS "p2Key", p2.label AS "p2Label", p2.is_active AS "p2Active"
    FROM config_options o
    LEFT JOIN config_options p1 ON p1.id = o.parent_id
    LEFT JOIN config_options p2 ON p2.id = p1.parent_id
    WHERE o.id IN (${sql.join(clean.map((id) => sql`${id}::uuid`), sql`, `)})`);
  for (const r of res.rows as Raw[]) {
    const p1 = node(r.p1Id, r.p1Type, r.p1Key, r.p1Label, r.p1Active);
    const p2 = node(r.p2Id, r.p2Type, r.p2Key, r.p2Label, r.p2Active);
    const ancestors = [p2, p1].filter((x): x is PathNode => !!x);
    const root = ancestors[0] ?? null;
    out.set(r.id, {
      id: r.id,
      type: r.type,
      key: r.key,
      label: r.label,
      isActive: r.isActive,
      parentId: r.parentId,
      domain: r.domain,
      appliesTo: r.appliesTo ?? [],
      metadata: (r.metadata as Record<string, unknown>) ?? {},
      ancestors,
      rootId: root?.id ?? r.id,
      rootLabel: root?.label ?? r.label,
      pathLabel: joinPath([...ancestors.map((a) => a.label), r.label]),
      ancestorIds: [r.id, ...ancestors.map((a) => a.id)],
    });
  }
  return out;
}

/** One node with its path, or null when the id is unknown. */
export async function classificationNode(tx: Tx, id: string | null | undefined): Promise<ClassificationNode | null> {
  if (!id) return null;
  return (await classificationPath(tx, [id])).get(id) ?? null;
}

/**
 * The ids a scope item or an assignment condition may name to cover a ticket
 * classified under `categoryId`: the category itself and its ancestors (two
 * hops at most). Empty when the category is unknown or null.
 */
export async function ancestorIdsOf(tx: Tx, categoryId: string | null | undefined): Promise<string[]> {
  const n = await classificationNode(tx, categoryId);
  return n ? n.ancestorIds : [];
}

/**
 * The labels a ticket row prints for its classification, from the category and
 * the leaf: `rootId`, `rootLabel`, `pathLabel` ("Root › Category › Leaf") and
 * the category's own label. Used by the detail and portal projections; the
 * list joins the root itself.
 */
export async function ticketPathLabels(tx: Tx, rows: { categoryId: string | null; subcategoryId: string | null }[]) {
  const map = await classificationPath(tx, rows.flatMap((r) => [r.categoryId, r.subcategoryId]));
  return rows.map((r) => {
    const cat = r.categoryId ? map.get(r.categoryId) ?? null : null;
    const leaf = r.subcategoryId ? map.get(r.subcategoryId) ?? null : null;
    const pathLabel = cat ? joinPath([cat.pathLabel, leaf && leaf.parentId === cat.id ? leaf.label : leaf?.label ?? null]) : leaf?.pathLabel ?? null;
    return { rootId: cat?.rootId ?? leaf?.rootId ?? null, rootLabel: cat?.rootLabel ?? leaf?.rootLabel ?? null, categoryPathLabel: cat?.pathLabel ?? null, pathLabel: pathLabel || null };
  });
}

/**
 * The `ticket_category` ids a `categoryId` filter means: the id itself when it
 * is a category or a leaf, and every category under it when it names a root,
 * so a filter chip or a saved view may store a root id like any category id.
 * Returned as SQL so `buildWhere` can stay synchronous.
 */
export const categoryIdsUnder = (id: string) => sql`(SELECT id FROM config_options WHERE parent_id = ${id}::uuid AND type = 'ticket_category')`;

/** The classification root ids (`ticket_service_area`), as SQL: a ticket whose `category_id` is one of them is classified to its area only (the requester knew the area, not the catalog). */
export const AREA_ROOT_IDS = sql`(SELECT id FROM config_options WHERE type = 'ticket_service_area')`;

/** The `ticket_subcategory` ids flagged `metadata.other` (the per-catalog `Other` leaves), as SQL for list predicates. */
export const OTHER_LEAF_IDS = sql`(SELECT id FROM config_options WHERE type = 'ticket_subcategory' AND metadata @> '{"other": true}'::jsonb)`;
