import { eq, inArray, or } from 'drizzle-orm';
import { LEGACY_CATEGORY_MAP, LEGACY_SUBCATEGORY_MAP } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema, withSystem } from '@/db/client';
import { writeAudit, type AuditActor } from '@/core/audit';
import { legacyRows, rewriteIntegrationRules, settleLegacyRows, type LegacySettlement } from './legacy';

/**
 * The opt-in remap of historical classification (`npm run db:remap-legacy -w apps/api`):
 * every reference to a legacy category or subcategory (`packages/shared/src/legacy.ts`)
 * still held by tickets, services, scope items, catalog items, change templates and
 * integration rules is moved onto the new tree through the two legacy maps, one audit
 * row per changed record, then the legacy rows are settled (`settleLegacyRows`) so the
 * ones nothing references any more deactivate and the `legacy` root follows them.
 *
 * A legacy pair decides the catalog by its subcategory (`network/switch` is Network ›
 * Switch Incident); a legacy category alone takes the category map and loses a legacy
 * leaf it cannot translate. The eight AMC categories and their leaves map to themselves
 * and are never touched. Dry run is the default: the counts are computed inside a
 * transaction that is rolled back; `--apply` commits. Nothing is deleted either way.
 */

export interface RemapTableCount {
  /** Rows that referenced a legacy node. */
  referencing: number;
  /** Rows moved onto the new tree. */
  remapped: number;
  /** Rows left as they were because the legacy key has no target in the maps or the target is not seeded. */
  unresolved: number;
}

export interface RemapResult {
  /** Legacy rows found (the AMC set excluded): 0 on a fresh database. */
  legacyRows: number;
  tables: { tickets: RemapTableCount; services: RemapTableCount; scopeItems: RemapTableCount; catalogItems: RemapTableCount; changeTemplates: RemapTableCount; integrations: RemapTableCount };
  /** Legacy keys whose target is missing from the maps or from the tree, listed once each as `type:key`. */
  unresolvedKeys: string[];
  /** Remapped tickets whose `domain` changed with the category (the SOC fence and the domain filter follow the new catalog, as a category change on the ticket does). */
  ticketDomainsChanged: number;
  settlement: LegacySettlement;
}

export const REMAP_ACTOR: AuditActor = { userId: null, userName: 'db:remap-legacy', source: 'cli' };

const emptyCount = (): RemapTableCount => ({ referencing: 0, remapped: 0, unresolved: 0 });

type Pair = { categoryId: string | null; subcategoryId: string | null };

/**
 * Runs the remap inside `tx` and returns the counts. The caller decides whether
 * the transaction commits (`runRemap`); the function itself always writes.
 */
export async function remapLegacy(tx: Tx, actor: AuditActor = REMAP_ACTOR): Promise<RemapResult> {
  const result: RemapResult = {
    legacyRows: 0,
    tables: { tickets: emptyCount(), services: emptyCount(), scopeItems: emptyCount(), catalogItems: emptyCount(), changeTemplates: emptyCount(), integrations: emptyCount() },
    unresolvedKeys: [],
    ticketDomainsChanged: 0,
    settlement: { legacyRows: 0, deactivated: 0, referencedCategories: [], legacyRootCreated: false, legacyRootDeactivated: false },
  };
  const legacy = await legacyRows(tx, false);
  result.legacyRows = legacy.length;
  const legacyIds = legacy.map((r) => r.id);
  const legacyById = new Map(legacy.map((r) => [r.id, r]));
  const unresolved = new Set<string>();

  // The targets: option ids for every key the maps name (one query).
  const targetKeys = new Set<string>();
  for (const t of Object.values(LEGACY_CATEGORY_MAP)) targetKeys.add(`ticket_category:${t.category}`);
  for (const t of Object.values(LEGACY_SUBCATEGORY_MAP)) {
    targetKeys.add(`ticket_category:${t.category}`);
    targetKeys.add(`ticket_subcategory:${t.subcategory}`);
  }
  const targetRows = legacy.length
    ? await tx
        .select({ id: schema.configOptions.id, type: schema.configOptions.type, key: schema.configOptions.key, parentId: schema.configOptions.parentId, domain: schema.configOptions.domain })
        .from(schema.configOptions)
        .where(or(eq(schema.configOptions.type, 'ticket_category'), eq(schema.configOptions.type, 'ticket_subcategory')))
    : [];
  const targetId = new Map<string, string>();
  const parentOf = new Map<string, string | null>();
  const domainOf = new Map<string, string>();
  for (const r of targetRows) {
    if (targetKeys.has(`${r.type}:${r.key}`)) targetId.set(`${r.type}:${r.key}`, r.id);
    parentOf.set(r.id, r.parentId);
    domainOf.set(r.id, r.domain);
  }

  /** The new pair for a (category, subcategory) that references a legacy node, or null when nothing can move. */
  const translate = (cur: Pair): Pair | null => {
    const sub = cur.subcategoryId ? legacyById.get(cur.subcategoryId) : undefined;
    const cat = cur.categoryId ? legacyById.get(cur.categoryId) : undefined;
    if (sub) {
      const t = LEGACY_SUBCATEGORY_MAP[sub.key];
      const catId = t ? targetId.get(`ticket_category:${t.category}`) : undefined;
      const subId = t ? targetId.get(`ticket_subcategory:${t.subcategory}`) : undefined;
      if (catId && subId) return { categoryId: catId, subcategoryId: subId };
      unresolved.add(`ticket_subcategory:${sub.key}`);
      // The leaf cannot be translated: the category alone may still move, and the legacy leaf is dropped with it.
      if (cat) {
        const c = LEGACY_CATEGORY_MAP[cat.key];
        const newCat = c ? targetId.get(`ticket_category:${c.category}`) : undefined;
        if (newCat) return { categoryId: newCat, subcategoryId: null };
        unresolved.add(`ticket_category:${cat.key}`);
      }
      return null;
    }
    if (cat) {
      const c = LEGACY_CATEGORY_MAP[cat.key];
      const newCat = c ? targetId.get(`ticket_category:${c.category}`) : undefined;
      if (!newCat) {
        unresolved.add(`ticket_category:${cat.key}`);
        return null;
      }
      // A leaf that is not legacy stays only if it belongs to the new category.
      const keepLeaf = cur.subcategoryId && parentOf.get(cur.subcategoryId) === newCat ? cur.subcategoryId : null;
      return { categoryId: newCat, subcategoryId: keepLeaf };
    }
    return null;
  };

  const changesOf = (before: Pair, after: Pair) => {
    const changes: Record<string, { old: unknown; new: unknown }> = {};
    if (before.categoryId !== after.categoryId) changes.categoryId = { old: before.categoryId, new: after.categoryId };
    if (before.subcategoryId !== after.subcategoryId) changes.subcategoryId = { old: before.subcategoryId, new: after.subcategoryId };
    return changes;
  };
  const meta = { command: 'db:remap-legacy' };

  if (legacyIds.length) {
    // Tickets: the pair, and the domain the new category carries (the same rule a category change on the ticket applies:
    // a legacy `soc` ticket landing on a NOC catalog leaves the SOC fence with its classification, not after it).
    const tickets = await tx
      .select({ id: schema.tickets.id, number: schema.tickets.number, customerId: schema.tickets.customerId, categoryId: schema.tickets.categoryId, subcategoryId: schema.tickets.subcategoryId, domain: schema.tickets.domain })
      .from(schema.tickets)
      .where(or(inArray(schema.tickets.categoryId, legacyIds), inArray(schema.tickets.subcategoryId, legacyIds)));
    for (const t of tickets) {
      result.tables.tickets.referencing += 1;
      const next = translate(t);
      if (!next) {
        result.tables.tickets.unresolved += 1;
        continue;
      }
      const domain = (next.categoryId && domainOf.get(next.categoryId)) || t.domain;
      const changes = changesOf(t, next);
      if (domain !== t.domain) {
        changes.domain = { old: t.domain, new: domain };
        result.ticketDomainsChanged += 1;
      }
      await tx.update(schema.tickets).set({ categoryId: next.categoryId, subcategoryId: next.subcategoryId, domain, updatedAt: new Date() }).where(eq(schema.tickets.id, t.id));
      await writeAudit(tx, actor, { entityType: 'ticket', entityId: t.id, entityLabel: t.number, customerId: t.customerId, action: 'ticket.classification_remapped', changes, metadata: meta });
      result.tables.tickets.remapped += 1;
    }

    // Services: the default ticket category.
    const services = await tx.select({ id: schema.services.id, name: schema.services.name, categoryId: schema.services.defaultTicketCategoryId }).from(schema.services).where(inArray(schema.services.defaultTicketCategoryId, legacyIds));
    for (const s of services) {
      result.tables.services.referencing += 1;
      const next = translate({ categoryId: s.categoryId, subcategoryId: null });
      if (!next) {
        result.tables.services.unresolved += 1;
        continue;
      }
      await tx.update(schema.services).set({ defaultTicketCategoryId: next.categoryId, updatedAt: new Date() }).where(eq(schema.services.id, s.id));
      await writeAudit(tx, actor, { entityType: 'service', entityId: s.id, entityLabel: s.name, action: 'service.classification_remapped', changes: { defaultTicketCategoryId: { old: s.categoryId, new: next.categoryId } }, metadata: meta });
      result.tables.services.remapped += 1;
    }

    // Scope items: the category a scope line names.
    const scope = await tx.select({ id: schema.scopeItems.id, customerId: schema.scopeItems.customerId, categoryId: schema.scopeItems.ticketCategoryId }).from(schema.scopeItems).where(inArray(schema.scopeItems.ticketCategoryId, legacyIds));
    for (const s of scope) {
      result.tables.scopeItems.referencing += 1;
      const next = translate({ categoryId: s.categoryId, subcategoryId: null });
      if (!next) {
        result.tables.scopeItems.unresolved += 1;
        continue;
      }
      await tx.update(schema.scopeItems).set({ ticketCategoryId: next.categoryId }).where(eq(schema.scopeItems.id, s.id));
      await writeAudit(tx, actor, { entityType: 'scope_item', entityId: s.id, customerId: s.customerId, action: 'scope_item.classification_remapped', changes: { ticketCategoryId: { old: s.categoryId, new: next.categoryId } }, metadata: meta });
      result.tables.scopeItems.remapped += 1;
    }

    // Catalog items: the category a request item classifies under.
    const items = await tx.select({ id: schema.catalogItems.id, name: schema.catalogItems.name, categoryId: schema.catalogItems.ticketCategoryId }).from(schema.catalogItems).where(inArray(schema.catalogItems.ticketCategoryId, legacyIds));
    for (const i of items) {
      result.tables.catalogItems.referencing += 1;
      const next = translate({ categoryId: i.categoryId, subcategoryId: null });
      if (!next) {
        result.tables.catalogItems.unresolved += 1;
        continue;
      }
      await tx.update(schema.catalogItems).set({ ticketCategoryId: next.categoryId, updatedAt: new Date() }).where(eq(schema.catalogItems.id, i.id));
      await writeAudit(tx, actor, { entityType: 'catalog_item', entityId: i.id, entityLabel: i.name, action: 'catalog_item.classification_remapped', changes: { ticketCategoryId: { old: i.categoryId, new: next.categoryId } }, metadata: meta });
      result.tables.catalogItems.remapped += 1;
    }

    // Change templates: the pair.
    const templates = await tx
      .select({ id: schema.changeTemplates.id, name: schema.changeTemplates.name, categoryId: schema.changeTemplates.categoryId, subcategoryId: schema.changeTemplates.subcategoryId })
      .from(schema.changeTemplates)
      .where(or(inArray(schema.changeTemplates.categoryId, legacyIds), inArray(schema.changeTemplates.subcategoryId, legacyIds)));
    for (const t of templates) {
      result.tables.changeTemplates.referencing += 1;
      const next = translate(t);
      if (!next) {
        result.tables.changeTemplates.unresolved += 1;
        continue;
      }
      await tx.update(schema.changeTemplates).set({ categoryId: next.categoryId, subcategoryId: next.subcategoryId, updatedAt: new Date() }).where(eq(schema.changeTemplates.id, t.id));
      await writeAudit(tx, actor, { entityType: 'change_template', entityId: t.id, entityLabel: t.name, action: 'change_template.classification_remapped', changes: changesOf(t, next), metadata: meta });
      result.tables.changeTemplates.remapped += 1;
    }
  }

  // Integration rules: keys and ids inside the stored rules (the same rewrite the upgrade stamp runs once).
  const integrations = await rewriteIntegrationRules(tx);
  result.tables.integrations = { referencing: integrations.length, remapped: integrations.length, unresolved: 0 };
  for (const name of integrations) await writeAudit(tx, actor, { entityType: 'integration', entityLabel: name, action: 'integration.classification_remapped', metadata: meta });

  result.unresolvedKeys = [...unresolved].sort();
  // The usage computation again: whatever nothing references any more deactivates; the `legacy` root follows.
  result.settlement = await settleLegacyRows(tx);
  const remapped = Object.values(result.tables).reduce((n, t) => n + t.remapped, 0);
  await writeAudit(tx, actor, { entityType: 'catalog', entityLabel: 'legacy classification remap', action: 'catalog.legacy_remapped', metadata: { ...meta, remapped, tables: result.tables, ticketDomainsChanged: result.ticketDomainsChanged, unresolvedKeys: result.unresolvedKeys, settlement: result.settlement } });
  return result;
}

class DryRun extends Error {
  constructor(readonly result: RemapResult) {
    super('dry run');
  }
}

/**
 * The command body: the remap in one system transaction, committed with
 * `apply`, rolled back otherwise so a dry run changes nothing and still
 * reports the counts an apply would produce.
 */
export async function runRemap(opts: { apply: boolean; actor?: AuditActor }): Promise<RemapResult> {
  try {
    return await withSystem(async (tx) => {
      const result = await remapLegacy(tx, opts.actor);
      if (!opts.apply) throw new DryRun(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRun) return err.result;
    throw err;
  }
}

/** The report the command prints: one line per table, the unresolved keys and the settlement. */
export function formatRemapReport(result: RemapResult, apply: boolean): string {
  const lines: string[] = [];
  lines.push(apply ? 'Legacy classification remap: applied.' : 'Legacy classification remap: dry run (nothing changed; pass --apply to commit).');
  lines.push(`Legacy rows found: ${result.legacyRows}${result.legacyRows ? '' : ' (nothing to remap: a fresh database holds no legacy classification)'}`);
  const names: Record<keyof RemapResult['tables'], string> = { tickets: 'tickets', services: 'services', scopeItems: 'scope items', catalogItems: 'catalog items', changeTemplates: 'change templates', integrations: 'integrations' };
  for (const [key, label] of Object.entries(names) as [keyof RemapResult['tables'], string][]) {
    const c = result.tables[key];
    lines.push(`  ${label.padEnd(17)} referencing ${String(c.referencing).padStart(5)}   ${apply ? 'remapped' : 'would remap'} ${String(c.remapped).padStart(5)}   unresolved ${String(c.unresolved).padStart(5)}`);
  }
  if (result.ticketDomainsChanged) lines.push(`  ${result.ticketDomainsChanged} ticket(s) ${apply ? 'changed' : 'would change'} domain with the category (the SOC fence and the domain filter follow the new catalog).`);
  if (result.unresolvedKeys.length) lines.push(`Unresolved legacy keys (no target in the maps or target not seeded): ${result.unresolvedKeys.join(', ')}`);
  const s = result.settlement;
  lines.push(`Settlement: ${s.deactivated} legacy row(s) ${apply ? 'deactivated' : 'would deactivate'}; ${s.referencedCategories.length} categor${s.referencedCategories.length === 1 ? 'y' : 'ies'} still referenced${s.referencedCategories.length ? ` (${s.referencedCategories.join(', ')})` : ''}${s.legacyRootDeactivated ? `; the Legacy classification root ${apply ? 'deactivated' : 'would deactivate'}` : ''}.`);
  return lines.join('\n');
}
