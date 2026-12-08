import type { Tx } from '@/db/client';
import type { Ctx } from '@/core/context';
import { ValidationError } from '@/core/errors';
import { optionsOfType, type OptionRow } from '@/modules/tickets/common';
import { classificationPath, joinPath } from '@/modules/tickets/classification';
import { customerScope } from '@/modules/contracts/scope';
import { loadIssueFormSettings, type IssueFormSettings } from './issue-form';

/**
 * The classification a customer may choose from on the portal issue form: every
 * customer-safe incident root (the masters' fourteen areas, never `legacy`,
 * `amc_field`, an inactive row or a root whose categories all apply to requests)
 * with its active incident categories, printed in the customer's words.
 *
 * The organisation's scope decides **order and annotation, never membership**:
 * `evaluateScope` treats a ticket on a covered service with no matching item as
 * in scope, and most contracts name no classification at all, so a membership
 * slice would hide what a customer is entitled to report. Each node carries
 * `covered: true | false | null`: `false` when an `out_of_scope` item of a
 * covering contract names it or an ancestor (the item's name is the note),
 * `true` when an `in_scope` item does, `null` ("by coverage") otherwise; the most
 * specific item wins and an exclusion beats an inclusion at a tie, as the scope
 * engine decides. Covered roots come first, then the masters' order.
 */

/** Platform roots a customer never sees: the historical gathering root and the field module's own root. */
export const PORTAL_EXCLUDED_ROOT_KEYS = ['legacy', 'amc_field'];

export type Covered = boolean | null;

export interface PortalClassificationNode {
  id: string;
  key: string;
  /** The master's label (what the staff see). */
  label: string;
  /** The customer's words: `metadata.customerLabel` when set, else the label without a trailing " Incident". */
  customerLabel: string;
  covered: Covered;
  /** The scope item that covers or excludes the node (its name), null when coverage decides. */
  note: string | null;
}

export interface PortalClassificationRoot extends PortalClassificationNode {
  domain: string;
  categories: PortalClassificationNode[];
}

export interface PortalClassification {
  /** `scope` when a scope item of a covering contract names a classification (the staff preview says so); `all` otherwise. The list is the same either way. */
  source: 'scope' | 'all';
  roots: PortalClassificationRoot[];
}

/** The customer's word for a classification node: the seeded or edited override, else the label with the " Incident" suffix removed. */
export function customerLabelOf(o: { label: string; metadata: unknown }): string {
  const m = (o.metadata as { customerLabel?: unknown } | null)?.customerLabel;
  if (typeof m === 'string' && m.trim()) return m.trim();
  return o.label.replace(/\s+Incident$/i, '').trim() || o.label;
}

const appliesTo = (o: Pick<OptionRow, 'appliesTo'>, type: string) => !o.appliesTo.length || o.appliesTo.includes(type);

type ScopeItemLite = { ticketCategoryId: string | null; classification: string; name: string };
export type PortalCoverage = Awaited<ReturnType<typeof customerScope>>;

const itemsOf = (coverage: PortalCoverage): ScopeItemLite[] => coverage.flatMap((c) => c.groups.flatMap((g) => g.items)).filter((i): i is typeof i & { ticketCategoryId: string } => !!i.ticketCategoryId && i.classification !== 'unknown');

/** The best scope item for a node: one on the node itself beats one on its ancestor; at a tie an exclusion wins (as `evaluateScope`). */
function annotate(items: ScopeItemLite[], nodeId: string, ancestorIds: string[]): { covered: Covered; note: string | null } {
  let best: { item: ScopeItemLite; specificity: number } | null = null;
  for (const item of items) {
    const specificity = item.ticketCategoryId === nodeId ? 1 : item.ticketCategoryId && ancestorIds.includes(item.ticketCategoryId) ? 0.5 : -1;
    if (specificity < 0) continue;
    if (!best || specificity > best.specificity || (specificity === best.specificity && item.classification === 'out_of_scope' && best.item.classification !== 'out_of_scope')) best = { item, specificity };
  }
  if (!best) return { covered: null, note: null };
  return { covered: best.item.classification !== 'out_of_scope', note: best.item.name };
}

export interface PortalClassificationOptions {
  type?: 'incident';
  /** The form's settings and the organisation's coverage, when the caller already loaded them (create and preview do). */
  settings?: IssueFormSettings;
  coverage?: PortalCoverage;
}

/** The ordered, annotated list of §3.2: the input of the form's two selects and the fence `assertPortalCategory` checks a chosen id against. */
export async function portalClassification(ctx: Ctx, customerId: string, opts: PortalClassificationOptions = {}): Promise<PortalClassification> {
  const type = opts.type ?? 'incident';
  const settings = opts.settings ?? (await loadIssueFormSettings(ctx.tx));
  const coverage = opts.coverage ?? (await customerScope(ctx, customerId));
  const items = itemsOf(coverage);
  const [rootRows, categoryRows] = [await optionsOfType(ctx.tx, 'ticket_service_area'), await optionsOfType(ctx.tx, 'ticket_category')];
  const roots = rootRows.filter((r) => r.isActive && !PORTAL_EXCLUDED_ROOT_KEYS.includes(r.key) && appliesTo(r, type));
  const rootIds = new Set(roots.map((r) => r.id));
  const categories = categoryRows.filter((c) => c.isActive && c.parentId && rootIds.has(c.parentId) && appliesTo(c, type));

  const out: PortalClassificationRoot[] = [];
  for (const r of roots) {
    const rootCover = annotate(items, r.id, [r.id]);
    if (!settings.showOutOfScope && rootCover.covered === false) continue;
    const cats = categories
      .filter((c) => c.parentId === r.id)
      .map((c) => {
        const cover = annotate(items, c.id, [c.id, r.id]);
        return { id: c.id, key: c.key, label: c.label, customerLabel: customerLabelOf(c), covered: cover.covered, note: cover.note };
      })
      .filter((c) => settings.showOutOfScope || c.covered !== false);
    // A root is listed only when a customer can go on to a category under it: a root shared with the request mains whose categories all apply to requests is dropped.
    if (!cats.length) continue;
    out.push({ id: r.id, key: r.key, label: r.label, customerLabel: customerLabelOf(r), domain: r.domain, covered: rootCover.covered, note: rootCover.note, categories: cats });
  }
  // Covered areas first (the contract's tick), then the masters' order; the rows already come sorted by sortOrder and label.
  const rank = (c: Covered) => (c === true ? 0 : 1);
  out.sort((a, b) => rank(a.covered) - rank(b.covered));
  return { source: items.length ? 'scope' : 'all', roots: out };
}

export interface PortalCategoryChoice {
  id: string;
  isRoot: boolean;
  rootId: string;
  domain: string;
  label: string;
  customerLabel: string;
  covered: Covered;
  note: string | null;
}

/**
 * The fence on a chosen `categoryId`: it must be a root or a category of the list
 * the organisation is served (active, applying to incidents, customer-safe, not
 * hidden by `show_out_of_scope`); anything else, a leaf and a foreign id included,
 * is refused with 422.
 */
export async function assertPortalCategory(ctx: Ctx, customerId: string, categoryId: string, opts: PortalClassificationOptions = {}): Promise<PortalCategoryChoice> {
  const list = await portalClassification(ctx, customerId, opts);
  for (const r of list.roots) {
    if (r.id === categoryId) return { id: r.id, isRoot: true, rootId: r.id, domain: r.domain, label: r.label, customerLabel: r.customerLabel, covered: r.covered, note: r.note };
    const c = r.categories.find((x) => x.id === categoryId);
    if (c) return { id: c.id, isRoot: false, rootId: r.id, domain: r.domain, label: c.label, customerLabel: c.customerLabel, covered: c.covered, note: c.note };
  }
  throw new ValidationError('Choose what the issue is about from the list', { field: 'categoryId' });
}

/**
 * The path a customer reads for a ticket's classification, in the customer's words:
 * "Area › Category › Type" (the area alone for a ticket classified to its area only;
 * the type as the masters name it, a symptom). One query for a page of rows, so the
 * list, the ticket page and the confirmation print the same words as the form.
 */
export async function customerPathLabels(tx: Tx, rows: { categoryId: string | null; subcategoryId: string | null }[]): Promise<(string | null)[]> {
  const map = await classificationPath(tx, rows.flatMap((r) => [r.categoryId, r.subcategoryId]));
  const ids = new Set<string>();
  for (const n of map.values()) {
    ids.add(n.id);
    for (const a of n.ancestors) ids.add(a.id);
  }
  // The ancestors' metadata (the override) is not on the path rows; one more query over the handful of ids involved.
  const rowsById = new Map<string, { label: string; metadata: unknown }>();
  for (const n of map.values()) rowsById.set(n.id, { label: n.label, metadata: n.metadata });
  const missing = [...ids].filter((id) => !rowsById.has(id));
  if (missing.length) for (const [id, n] of await classificationPath(tx, missing)) rowsById.set(id, { label: n.label, metadata: n.metadata });
  const word = (id: string, fallback: string) => {
    const r = rowsById.get(id);
    return r ? customerLabelOf(r) : fallback;
  };
  return rows.map((r) => {
    const cat = r.categoryId ? map.get(r.categoryId) ?? null : null;
    const leaf = r.subcategoryId ? map.get(r.subcategoryId) ?? null : null;
    if (!cat && !leaf) return null;
    const node = cat ?? leaf!;
    const parts = [...node.ancestors.map((a) => word(a.id, a.label)), cat ? word(cat.id, cat.label) : leaf!.label];
    if (cat && leaf && leaf.parentId === cat.id) parts.push(leaf.label);
    return joinPath(parts) || null;
  });
}
