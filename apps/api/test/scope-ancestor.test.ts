/**
 * Contract scope on the classification tree: a scope item that names a
 * classification root covers a ticket on any catalog under it; one that names
 * a catalog does not cover a sibling catalog; an item on the catalog itself is
 * more specific than one on its root. Runs on the default seed:
 * npx vitest run test/scope-ancestor.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { withSystem, closeDb, schema } from '@/db/client';
import { evaluateScope, matchItem } from '@/modules/contracts/scope';
import { classifyScope } from '@/modules/tickets/scope';
import { ancestorIdsOf } from '@/modules/tickets/classification';

const S = Math.random().toString(36).slice(2, 8);
const ids = { customer: '', site: '', service: '', contract: '', root: '', firewall: '', firewallDown: '', switchCat: '', m365: '', rootItem: '', switchItem: '' };

async function optionId(type: string, key: string) {
  const [row] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1));
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}

beforeAll(async () => {
  ids.root = await optionId('ticket_service_area', 'network');
  ids.firewall = await optionId('ticket_category', 'network__firewall_incident');
  ids.firewallDown = await optionId('ticket_subcategory', 'inc_0072');
  ids.switchCat = await optionId('ticket_category', 'network__switch_incident');
  ids.m365 = await optionId('ticket_category', 'microsoft_365__exchange_online_incident');
  await withSystem(async (tx) => {
    const [c] = await tx.insert(schema.customers).values({ code: `SCA${S.toUpperCase()}`, name: `Scope Ancestor ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customer = c!.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: c!.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.site = site!.id;
    const [svc] = await tx.insert(schema.services).values({ key: `svc_sca_${S}`, name: `Managed network ${S}`, domain: 'noc' }).returning();
    ids.service = svc!.id;
    const d = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    const [contract] = await tx.insert(schema.contracts).values({ customerId: c!.id, number: `SCA-${S}`, name: `Network AMC ${S}`, status: 'active', startDate: d(-10), endDate: d(355) }).returning();
    ids.contract = contract!.id;
    await tx.insert(schema.contractServices).values({ contractId: contract!.id, customerId: c!.id, serviceId: svc!.id });
    const rows = await tx
      .insert(schema.scopeItems)
      .values([
        { contractId: contract!.id, customerId: c!.id, name: 'Network incidents in scope', classification: 'in_scope', ticketCategoryId: ids.root },
        { contractId: contract!.id, customerId: c!.id, name: 'Switch incidents excluded', classification: 'out_of_scope', ticketCategoryId: ids.switchCat },
      ])
      .returning();
    ids.rootItem = rows.find((r) => r.ticketCategoryId === ids.root)!.id;
    ids.switchItem = rows.find((r) => r.ticketCategoryId === ids.switchCat)!.id;
  });
});

afterAll(async () => {
  await withSystem(async (tx) => {
    await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customer));
    await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
  });
  await closeDb();
});

describe('scope items on the classification tree', () => {
  it('resolves a category to itself and its root', async () => {
    expect(await withSystem((tx) => ancestorIdsOf(tx, ids.firewall))).toEqual([ids.firewall, ids.root]);
    expect(await withSystem((tx) => ancestorIdsOf(tx, ids.root))).toEqual([ids.root]);
    expect(await withSystem((tx) => ancestorIdsOf(tx, null))).toEqual([]);
    expect(await withSystem((tx) => ancestorIdsOf(tx, '00000000-0000-0000-0000-000000000001'))).toEqual([]);
  });

  it('a scope item on a root covers a ticket on one of its catalogs; one on a catalog does not cover a sibling', async () => {
    const onFirewall = await withSystem((tx) => evaluateScope(tx, { customerId: ids.customer, siteId: ids.site, ticketCategoryId: ids.firewall }));
    expect(onFirewall.status).toBe('in_scope');
    expect(onFirewall.scopeItemId).toBe(ids.rootItem);
    expect(onFirewall.reason).toMatch(/Network incidents in scope/);
    // The switch catalog is under the same root but its own item (more specific, on the catalog itself) excludes it.
    const onSwitch = await withSystem((tx) => evaluateScope(tx, { customerId: ids.customer, siteId: ids.site, ticketCategoryId: ids.switchCat }));
    expect(onSwitch.status).toBe('out_of_scope');
    expect(onSwitch.scopeItemId).toBe(ids.switchItem);
    // A catalog under another root matches neither item: unknown without a service.
    const onM365 = await withSystem((tx) => evaluateScope(tx, { customerId: ids.customer, siteId: ids.site, ticketCategoryId: ids.m365 }));
    expect(onM365.status).toBe('unknown');
    expect(onM365.scopeItemId).toBeNull();
    // The ticket services' entry point resolves the ancestors once and gets the same answer.
    const viaTicket = await withSystem((tx) => classifyScope(tx, { customerId: ids.customer, siteId: ids.site, ticketCategoryId: ids.firewall }));
    expect(viaTicket).toMatchObject({ status: 'in_scope', scopeItemId: ids.rootItem });
  });

  it('matchItem: the catalog itself beats its root; a leaf id never matches a category item', () => {
    const rootItem = { serviceId: null, siteId: null, ticketCategoryId: ids.root, ciTypeKey: null };
    const catItem = { serviceId: null, siteId: null, ticketCategoryId: ids.firewall, ciTypeKey: null };
    const input = { ticketCategoryId: ids.firewall, categoryIds: [ids.firewall, ids.root] };
    expect(matchItem(rootItem, input)).toBe(0.5);
    expect(matchItem(catItem, input)).toBe(1);
    expect(matchItem({ ...catItem, ticketCategoryId: ids.switchCat }, input)).toBe(-1);
    // Without resolved ancestors only the category itself matches (the old equality rule).
    expect(matchItem(rootItem, { ticketCategoryId: ids.firewall })).toBe(-1);
    expect(matchItem(catItem, { ticketCategoryId: ids.firewall })).toBe(1);
    // A null dimension on the item is a wildcard; a service dimension still has to be equal.
    expect(matchItem({ ...rootItem, serviceId: ids.service }, { ...input, serviceId: ids.service })).toBe(1.5);
    expect(matchItem({ ...rootItem, serviceId: ids.service }, { ...input, serviceId: null })).toBe(-1);
  });
});
