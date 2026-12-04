/**
 * The opt-in legacy remap (`npm run db:remap-legacy -w apps/api`): a dry run
 * reports counts and changes nothing; `--apply` moves a ticket on a legacy pair
 * onto the mapped catalog and leaf, writes audit rows, and the legacy rows then
 * deactivate because nothing references them any more. A fresh database holds
 * no legacy classification, so the legacy rows are built here. Run with the dev
 * environment sourced: npx vitest run test/remap-legacy.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { LEGACY_SUBCATEGORY_MAP } from '@itsm/shared';
import { withSystem, closeDb, schema } from '../src/db/client';
import { runRemap, formatRemapReport } from '../src/seed/catalog/remap';

const S = Math.random().toString(36).slice(2, 8);
const cleanup: (() => Promise<void>)[] = [];

const optionId = async (type: string, key: string) => {
  const [row] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1));
  if (!row) throw new Error(`option ${type}:${key} missing`);
  return row.id;
};
const option = (id: string) => withSystem(async (tx) => (await tx.select().from(schema.configOptions).where(eq(schema.configOptions.id, id)))[0]!);

afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn();
  await closeDb();
});

describe('db:remap-legacy', () => {
  it('a fresh database has nothing to remap, and the dry run says so', async () => {
    const r = await runRemap({ apply: false });
    expect(r.legacyRows).toBe(0);
    expect(Object.values(r.tables).every((t) => t.referencing === 0 && t.remapped === 0)).toBe(true);
    expect(formatRemapReport(r, false)).toMatch(/dry run \(nothing changed/);
    expect(formatRemapReport(r, false)).toMatch(/Legacy rows found: 0 \(nothing to remap/);
  });

  it('dry run changes nothing; --apply lands a ticket on the mapped leaf, audits it and deactivates the legacy rows', async () => {
    // An installation that predates the trees: the legacy pair storage/disk_failure, a ticket, a service and a scope line on it, plus an unreferenced leaf.
    // (Legacy keys that are not also common words elsewhere in the data, so the settlement's token check cannot be moved by another suite's rows.)
    // The legacy category is a SOC one here so the remap has a domain to re-derive: Managed Hosting › Storage Incident is NOC.
    const legacy = await withSystem(async (tx) => {
      const [cat] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: 'storage', label: 'Storage', domain: 'soc', isSystem: true }).returning();
      const [leaf] = await tx.insert(schema.configOptions).values({ type: 'ticket_subcategory', key: 'disk_failure', label: 'Disk Failure', parentId: cat.id, domain: 'noc', isSystem: true }).returning();
      const [spare] = await tx.insert(schema.configOptions).values({ type: 'ticket_subcategory', key: 'san', label: 'SAN', parentId: cat.id, domain: 'noc', isSystem: true }).returning();
      return { cat, leaf, spare };
    });
    cleanup.push(() =>
      withSystem(async (tx) => {
        await tx.delete(schema.configOptions).where(inArray(schema.configOptions.id, [legacy.leaf.id, legacy.spare.id, legacy.cat.id]));
        await tx.delete(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_service_area'), eq(schema.configOptions.key, 'legacy'), isNull(schema.configOptions.parentId)));
      }),
    );
    const fx = await withSystem(async (tx) => {
      const [cust] = await tx.insert(schema.customers).values({ code: `RM${S.toUpperCase()}`, name: `Remap customer ${S}` }).returning();
      const [status] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_status'), eq(schema.configOptions.key, 'new'))).limit(1);
      const [ticket] = await tx.insert(schema.tickets).values({ number: `INC-REMAP-${S}`, type: 'incident', customerId: cust.id, title: 'Legacy classified', statusId: status!.id, categoryId: legacy.cat.id, subcategoryId: legacy.leaf.id, domain: 'soc' }).returning();
      const [service] = await tx.insert(schema.services).values({ key: `remap_${S}`, name: `Remap service ${S}`, domain: 'noc', defaultTicketCategoryId: legacy.cat.id }).returning();
      // An integration defaulting to an AMC category: the AMC keys map to themselves and must never count as a legacy reference.
      const [integration] = await tx.insert(schema.integrations).values({ integrationType: 'custom', name: `Remap AMC integration ${S}`, rules: { defaultCategoryKey: 'preventive_maintenance' } }).returning();
      const [contract] = await tx.insert(schema.contracts).values({ customerId: cust.id, number: `RM-${S}`, name: `Remap contract ${S}`, status: 'active', startDate: '2026-01-01', endDate: '2026-12-31' }).returning();
      const [scope] = await tx.insert(schema.scopeItems).values({ contractId: contract.id, customerId: cust.id, name: 'Storage incidents', classification: 'in_scope', ticketCategoryId: legacy.cat.id }).returning();
      return { cust: cust.id, ticket: ticket.id, service: service.id, scope: scope.id, integration: integration.id };
    });
    cleanup.push(() =>
      withSystem(async (tx) => {
        await tx.delete(schema.tickets).where(eq(schema.tickets.id, fx.ticket));
        await tx.delete(schema.services).where(eq(schema.services.id, fx.service));
        await tx.delete(schema.integrations).where(eq(schema.integrations.id, fx.integration));
        await tx.delete(schema.customers).where(eq(schema.customers.id, fx.cust));
        await tx.delete(schema.auditLog).where(eq(schema.auditLog.userName, 'db:remap-legacy'));
      }),
    );
    const target = LEGACY_SUBCATEGORY_MAP.disk_failure!;
    const newCat = await optionId('ticket_category', target.category);
    const newLeaf = await optionId('ticket_subcategory', target.subcategory);

    // Dry run: the counts an apply would produce, nothing written.
    const dry = await runRemap({ apply: false });
    expect(dry.legacyRows).toBe(3);
    expect(dry.tables.tickets).toEqual({ referencing: 1, remapped: 1, unresolved: 0 });
    expect(dry.tables.services).toEqual({ referencing: 1, remapped: 1, unresolved: 0 });
    expect(dry.tables.scopeItems).toEqual({ referencing: 1, remapped: 1, unresolved: 0 });
    expect(dry.tables.integrations, 'an AMC-defaulted integration is not a legacy reference').toEqual({ referencing: 0, remapped: 0, unresolved: 0 });
    expect(dry.ticketDomainsChanged).toBe(1);
    expect(dry.unresolvedKeys).toEqual([]);
    expect(dry.settlement.deactivated, JSON.stringify(dry.settlement)).toBe(3);
    const [afterDry] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, subcategoryId: schema.tickets.subcategoryId, domain: schema.tickets.domain }).from(schema.tickets).where(eq(schema.tickets.id, fx.ticket)));
    expect(afterDry).toEqual({ categoryId: legacy.cat.id, subcategoryId: legacy.leaf.id, domain: 'soc' });
    expect((await option(legacy.cat.id)).isActive).toBe(true);
    expect((await option(legacy.spare.id)).isActive).toBe(true);
    expect(await withSystem((tx) => tx.select({ id: schema.auditLog.id }).from(schema.auditLog).where(eq(schema.auditLog.userName, 'db:remap-legacy')))).toEqual([]);
    expect(formatRemapReport(dry, false)).toMatch(/tickets {11}referencing {5}1 {3}would remap {5}1/);

    // Apply: the pair decides the catalog (Managed Hosting › Storage Incident, inc_0194), the service and the scope line take the category map.
    const applied = await runRemap({ apply: true });
    expect(applied.tables.tickets.remapped).toBe(1);
    // The ticket's domain follows the new catalog, as a category change on the ticket does: it leaves the SOC fence with its classification.
    const [after] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, subcategoryId: schema.tickets.subcategoryId, domain: schema.tickets.domain }).from(schema.tickets).where(eq(schema.tickets.id, fx.ticket)));
    expect(after).toEqual({ categoryId: newCat, subcategoryId: newLeaf, domain: (await option(newCat)).domain });
    expect(after!.domain).toBe('noc');
    expect(applied.ticketDomainsChanged).toBe(1);
    expect(formatRemapReport(applied, true)).toMatch(/1 ticket\(s\) changed domain with the category/);
    const [service] = await withSystem((tx) => tx.select({ c: schema.services.defaultTicketCategoryId }).from(schema.services).where(eq(schema.services.id, fx.service)));
    expect(service!.c).toBe(await optionId('ticket_category', 'managed_hosting__storage_incident'));
    const [scope] = await withSystem((tx) => tx.select({ c: schema.scopeItems.ticketCategoryId }).from(schema.scopeItems).where(eq(schema.scopeItems.id, fx.scope)));
    expect(scope!.c).toBe(await optionId('ticket_category', 'managed_hosting__storage_incident'));
    // Audited: one row per changed record plus the summary.
    const audits = await withSystem((tx) => tx.select().from(schema.auditLog).where(eq(schema.auditLog.userName, 'db:remap-legacy')));
    const ticketAudit = audits.find((a) => a.entityType === 'ticket' && a.entityId === fx.ticket)!;
    expect(ticketAudit.action).toBe('ticket.classification_remapped');
    expect(ticketAudit.changes).toEqual({ categoryId: { old: legacy.cat.id, new: newCat }, subcategoryId: { old: legacy.leaf.id, new: newLeaf }, domain: { old: 'soc', new: 'noc' } });
    expect(audits.some((a) => a.entityType === 'integration')).toBe(false);
    const [integrationAfter] = await withSystem((tx) => tx.select({ rules: schema.integrations.rules }).from(schema.integrations).where(eq(schema.integrations.id, fx.integration)));
    expect(integrationAfter!.rules).toEqual({ defaultCategoryKey: 'preventive_maintenance' });
    expect(ticketAudit.source).toBe('cli');
    expect(audits.some((a) => a.entityType === 'service' && a.entityId === fx.service)).toBe(true);
    expect(audits.some((a) => a.entityType === 'scope_item' && a.entityId === fx.scope)).toBe(true);
    expect(audits.filter((a) => a.action === 'catalog.legacy_remapped')).toHaveLength(1);
    // Settled: nothing references the legacy rows any more, so they deactivate; no legacy root was needed.
    expect(applied.settlement, JSON.stringify(applied.settlement)).toMatchObject({ legacyRows: 3, deactivated: 3, referencedCategories: [], legacyRootCreated: false });
    expect((await option(legacy.cat.id)).isActive).toBe(false);
    expect((await option(legacy.leaf.id)).isActive).toBe(false);
    expect((await option(legacy.spare.id)).isActive).toBe(false);
    // A second apply finds nothing left to move and is harmless.
    const again = await runRemap({ apply: true });
    expect(again.tables.tickets.referencing).toBe(0);
    expect(again.settlement.deactivated).toBe(0);
  });

  it('a referenced legacy category gathered under the legacy root leaves the root behind once the remap empties it', async () => {
    // The upgrade's situation: a referenced category already under the `legacy` root; the remap moves the ticket and the root deactivates.
    const built = await withSystem(async (tx) => {
      const [root] = await tx.insert(schema.configOptions).values({ type: 'ticket_service_area', key: 'legacy', label: 'Legacy classification', domain: 'general', sortOrder: 9990, isSystem: true, appliesTo: ['incident', 'problem'], metadata: { source: 'platform' } }).onConflictDoNothing().returning();
      const rootId = root?.id ?? (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_service_area'), eq(schema.configOptions.key, 'legacy'))))[0]!.id;
      await tx.update(schema.configOptions).set({ isActive: true }).where(eq(schema.configOptions.id, rootId));
      const [cat] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: 'policy_violation', label: 'Policy Violation', parentId: rootId, domain: 'soc', isSystem: true }).returning();
      const [cust] = await tx.insert(schema.customers).values({ code: `RL${S.toUpperCase()}`, name: `Remap root customer ${S}` }).returning();
      const [status] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_status'), eq(schema.configOptions.key, 'new'))).limit(1);
      const [ticket] = await tx.insert(schema.tickets).values({ number: `INC-REMAPROOT-${S}`, type: 'incident', customerId: cust.id, title: 'Legacy policy violation', statusId: status!.id, categoryId: cat.id }).returning();
      return { rootId, cat: cat.id, cust: cust.id, ticket: ticket.id, createdRoot: !!root };
    });
    cleanup.push(() =>
      withSystem(async (tx) => {
        await tx.delete(schema.tickets).where(eq(schema.tickets.id, built.ticket));
        await tx.delete(schema.customers).where(eq(schema.customers.id, built.cust));
        await tx.delete(schema.configOptions).where(eq(schema.configOptions.id, built.cat));
        if (built.createdRoot) await tx.delete(schema.configOptions).where(eq(schema.configOptions.id, built.rootId));
      }),
    );
    const r = await runRemap({ apply: true });
    expect(r.tables.tickets, JSON.stringify(r)).toEqual({ referencing: 1, remapped: 1, unresolved: 0 });
    const [after] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, subcategoryId: schema.tickets.subcategoryId }).from(schema.tickets).where(eq(schema.tickets.id, built.ticket)));
    expect(after).toEqual({ categoryId: await optionId('ticket_category', 'security_soc__endpoint_security_incident'), subcategoryId: null });
    expect(r.settlement, JSON.stringify(r.settlement)).toMatchObject({ deactivated: 1, referencedCategories: [], legacyRootDeactivated: true });
    expect((await option(built.cat)).isActive).toBe(false);
    expect((await option(built.rootId)).isActive).toBe(false);
  });
});
