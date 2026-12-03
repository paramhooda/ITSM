/**
 * The classification tree through the API: the children/search/:id routes for
 * staff (a portal user gets 403), lookups without the heavy leaf type, the
 * parent chain rules (a leaf needs a category, a category may have no parent,
 * a category's parent must be a root), sibling-only reorder in one statement,
 * and the assistant's `resolveOption` picking a leaf inside its category and
 * refusing an ambiguous label without one. Runs on a database with the default
 * seed (no demo needed): npx vitest run test/config-options-tree.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, inArray } from 'drizzle-orm';
import { HEAVY_OPTION_TYPES } from '@itsm/shared';
import { withSystem, closeDb, schema } from '@/db/client';
import { runAs, type Ctx } from '@/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '@/core/principal';
import { config } from '@/config';
import { hashPassword } from '@/lib/crypto';
import { buildApp } from '@/core/app';
import * as cfg from '@/modules/config/service';
import { resolveOption } from '@/modules/ai/helpers';
import { classificationPath, parentChain } from '@/modules/tickets/classification';
import { CATALOG_REPORT } from '@/seed/catalog';

const S = Math.random().toString(36).slice(2, 8);
const meta = { requestId: `test-tree-${S}` };
let admin: Principal;
const ids = { customer: '', portalUser: '', created: [] as string[] };
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, meta, fn);

type Opt = typeof schema.configOptions.$inferSelect;
const byKey = (type: string, key: string) => withSystem(async (tx) => (await tx.select().from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1))[0] as Opt);

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [a] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1);
    if (!a) throw new Error('admin user missing (seed not applied?)');
    const [c] = await tx.insert(schema.customers).values({ code: `TRE${S.toUpperCase()}`, name: `Tree Customer ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customer = c!.id;
    const [u] = await tx.insert(schema.users).values({ email: `tree.portal.${S}@example.test`, name: 'Tree Portal', userType: 'customer', customerId: c!.id, status: 'active', passwordHash: await hashPassword('Demo@12345') }).returning();
    ids.portalUser = u!.id;
    const [role] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_admin')).limit(1);
    await tx.insert(schema.userRoles).values({ userId: u!.id, roleId: role!.id, customerId: c!.id });
    invalidatePrincipal(a.id);
  });
  // Principals resolve outside the seeding transaction (loadPrincipal reads through the shared pool).
  admin = (await loadPrincipal((await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1)))[0]!.id))!;
});

afterAll(async () => {
  await withSystem(async (tx) => {
    if (ids.created.length) await tx.delete(schema.configOptions).where(inArray(schema.configOptions.id, ids.created));
    await tx.delete(schema.users).where(eq(schema.users.id, ids.portalUser));
    await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customer));
  });
  await closeDb();
});

describe('the parent chain', () => {
  it('is declared leaf → category → root and resolved by classificationPath in one query', async () => {
    expect(parentChain('ticket_subcategory')).toEqual(['ticket_category', 'ticket_service_area']);
    expect(parentChain('ticket_category')).toEqual(['ticket_service_area']);
    expect(parentChain('ticket_service_area')).toEqual([]);
    const leaf = await byKey('ticket_subcategory', 'inc_0001');
    const cat = await byKey('ticket_category', 'microsoft_365__exchange_online_incident');
    const root = await byKey('ticket_service_area', 'microsoft_365');
    const map = await withSystem((tx) => classificationPath(tx, [leaf.id, cat.id, root.id]));
    expect(map.get(leaf.id)).toMatchObject({ rootId: root.id, rootLabel: 'Microsoft 365', pathLabel: 'Microsoft 365 › Exchange Online Incident › Email Login Issue', ancestorIds: [leaf.id, root.id, cat.id] });
    expect(map.get(cat.id)).toMatchObject({ rootId: root.id, pathLabel: 'Microsoft 365 › Exchange Online Incident', ancestorIds: [cat.id, root.id] });
    expect(map.get(root.id)).toMatchObject({ rootId: root.id, pathLabel: 'Microsoft 365', ancestors: [], ancestorIds: [root.id] });
  });

  it('a leaf needs a category, a category may have no parent, a category parent must be a root', async () => {
    const root = await byKey('ticket_service_area', 'network');
    const cat = await byKey('ticket_category', 'network__firewall_incident');
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_subcategory', null))).rejects.toThrow(/requires a parent ticket category/);
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_subcategory', root.id))).rejects.toThrow(/must be a ticket category option/);
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_subcategory', cat.id))).resolves.toBeUndefined();
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_category', null))).resolves.toBeUndefined();
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_category', cat.id))).rejects.toThrow(/must be a ticket service area option/);
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_category', root.id))).resolves.toBeUndefined();
    await expect(asAdmin((ctx) => cfg.assertOptionParent(ctx, 'ticket_service_area', cat.id))).resolves.toBeUndefined();
    // A flat category is created without a parent and shows under the "Uncategorised" group of the picker (children with no parent).
    const flat = await asAdmin((ctx) => cfg.createOption(ctx, { type: 'ticket_category', key: `flat_${S}`, label: `Flat category ${S}`, appliesTo: ['incident'] }));
    ids.created.push(flat.id);
    expect(flat.parentId).toBeNull();
    const orphans = await asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'ticket_category', parentId: null }));
    expect(orphans.map((o) => o.id)).toContain(flat.id);
  });
});

describe('lookups, children, search and one node', () => {
  it('lookups leaves the heavy type out and keeps roots and categories', async () => {
    const l = await asAdmin((ctx) => cfg.lookups(ctx));
    for (const t of HEAVY_OPTION_TYPES) expect(l.options[t]).toBeUndefined();
    expect(l.options.ticket_service_area).toHaveLength(CATALOG_REPORT.counts.totals.roots);
    expect(l.options.ticket_category!.length).toBeGreaterThanOrEqual(CATALOG_REPORT.counts.totals.categories);
  });

  it('children browse the tree per parent and slice by ticket type', async () => {
    const roots = await asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'ticket_service_area', ticketType: 'incident' }));
    const keys = roots.map((r) => r.key);
    expect(keys).toContain('network');
    expect(keys).toContain('end_user_computing');
    expect(keys).not.toContain('server'); // an activity-only main applies to requests and changes
    const changeRoots = await asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'ticket_service_area', ticketType: 'change' }));
    expect(changeRoots.map((r) => r.key)).toContain('server');
    const network = roots.find((r) => r.key === 'network')!;
    const incidentCats = await asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'ticket_category', parentId: network.id, ticketType: 'incident' }));
    expect(incidentCats.map((c) => c.key)).toContain('network__firewall_incident');
    expect(incidentCats.map((c) => c.key)).not.toContain('network__firewall'); // the activity sub applies to requests and changes
    expect(incidentCats.map((c) => c.key)).not.toContain('network__dns_incident'); // the Q10 copy loads inactive
    const withInactive = await asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'ticket_category', parentId: network.id, ticketType: 'incident', includeInactive: true }));
    expect(withInactive.map((c) => c.key)).toContain('network__dns_incident');
    const fw = incidentCats.find((c) => c.key === 'network__firewall_incident')!;
    const leaves = await asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'ticket_subcategory', parentId: fw.id }));
    expect(leaves.length).toBeGreaterThan(2);
    expect(leaves[leaves.length - 1]!.label).toBe('Other'); // sorted last
    await expect(asAdmin((ctx) => cfg.optionChildren(ctx, { type: 'not_a_type' }))).rejects.toThrow(/Unknown option type/);
  });

  it('search returns every level with its path, sliced by ticket type, under a parent when given', async () => {
    const hits = await asAdmin((ctx) => cfg.searchOptions(ctx, { q: 'firewall down', ticketType: 'incident' }));
    expect(hits[0]).toMatchObject({ type: 'ticket_subcategory', label: 'Firewall Down', pathLabel: 'Network › Firewall Incident › Firewall Down' });
    expect(hits[0]!.path.map((p) => p.label)).toEqual(['Network', 'Firewall Incident']);
    const fire = await asAdmin((ctx) => cfg.searchOptions(ctx, { q: 'fire', ticketType: 'incident' }));
    expect(fire.some((h) => h.type === 'ticket_category' && h.key === 'network__firewall_incident')).toBe(true);
    expect(fire.every((h) => !h.appliesTo.length || h.appliesTo.includes('incident'))).toBe(true);
    const asChange = await asAdmin((ctx) => cfg.searchOptions(ctx, { q: 'firewall', ticketType: 'change' }));
    expect(asChange.some((h) => h.key === 'network__firewall')).toBe(true);
    expect(asChange.some((h) => h.key === 'network__firewall_incident')).toBe(false);
    const perf = await asAdmin((ctx) => cfg.searchOptions(ctx, { q: 'Performance Issue', ticketType: 'incident', limit: 100 }));
    expect(perf.length).toBeGreaterThan(20);
    expect(new Set(perf.map((h) => h.pathLabel)).size).toBe(perf.length); // every hit distinguishable by its path
    const backup = await byKey('ticket_category', 'backup_recovery__backup_incident');
    const inBackup = await asAdmin((ctx) => cfg.searchOptions(ctx, { q: 'Performance Issue', parentId: backup.id }));
    expect(inBackup).toHaveLength(1);
    expect(inBackup[0]!.pathLabel).toBe('Backup & Recovery › Backup Incident › Performance Issue');
    expect(await asAdmin((ctx) => cfg.searchOptions(ctx, { q: '   ' }))).toEqual([]);
    await expect(asAdmin((ctx) => cfg.searchOptions(ctx, { q: 'x', ticketType: 'wrong' }))).rejects.toThrow(/Unknown ticket type/);
  });

  it('one node by id carries its path; an unknown id is 404', async () => {
    const leaf = await byKey('ticket_subcategory', 'inc_0001');
    const one = await asAdmin((ctx) => cfg.getOption(ctx, leaf.id));
    expect(one).toMatchObject({ id: leaf.id, key: 'inc_0001', pathLabel: 'Microsoft 365 › Exchange Online Incident › Email Login Issue' });
    await expect(asAdmin((ctx) => cfg.getOption(ctx, '00000000-0000-0000-0000-000000000001'))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('serves the three routes to staff and refuses a portal user with 403, while lookups stays open to the portal', async () => {
    const app = await buildApp();
    try {
      const login = async (email: string, password: string) => {
        const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
        expect(res.statusCode).toBe(200);
        return { authorization: `Bearer ${(res.json() as { accessToken: string }).accessToken}` };
      };
      const staff = await login(config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
      const cust = await login(`tree.portal.${S}@example.test`, 'Demo@12345');
      const leaf = await byKey('ticket_subcategory', 'inc_0001');
      const urls = ['/api/config/options/children?type=ticket_service_area&ticketType=incident', '/api/config/options/search?q=firewall&ticketType=incident', `/api/config/options/${leaf.id}`];
      for (const url of urls) {
        const ok = await app.inject({ method: 'GET', url, headers: staff });
        expect(ok.statusCode, url).toBe(200);
        const no = await app.inject({ method: 'GET', url, headers: cust });
        expect(no.statusCode, url).toBe(403);
      }
      const search = await app.inject({ method: 'GET', url: urls[1]!, headers: staff });
      expect((search.json() as { pathLabel: string }[]).some((h) => h.pathLabel === 'Network › Firewall Incident')).toBe(true);
      const lookups = await app.inject({ method: 'GET', url: '/api/config/lookups', headers: cust });
      expect(lookups.statusCode).toBe(200);
      expect((lookups.json() as { options: Record<string, unknown[]> }).options.ticket_subcategory).toBeUndefined();
      // `children` and `search` are never read as an id.
      const bad = await app.inject({ method: 'GET', url: '/api/config/options/search', headers: staff });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('reorder', () => {
  it('renumbers siblings in one statement and refuses rows of two parents or two types', async () => {
    const fw = await byKey('ticket_category', 'network__firewall_incident');
    const leaves = await withSystem((tx) => tx.select().from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_subcategory'), eq(schema.configOptions.parentId, fw.id))).orderBy(schema.configOptions.sortOrder));
    const before = leaves.map((l) => l.sortOrder);
    const swapped = [leaves[1]!.id, leaves[0]!.id, ...leaves.slice(2).map((l) => l.id)];
    try {
      await asAdmin((ctx) => cfg.reorderOptions(ctx, swapped));
      const after = await withSystem((tx) => tx.select({ id: schema.configOptions.id, sortOrder: schema.configOptions.sortOrder }).from(schema.configOptions).where(inArray(schema.configOptions.id, swapped)));
      const order = new Map(after.map((r) => [r.id, r.sortOrder]));
      expect(swapped.map((id) => order.get(id))).toEqual(swapped.map((_, i) => (i + 1) * 10));
      const other = await byKey('ticket_subcategory', 'inc_0001');
      await expect(asAdmin((ctx) => cfg.reorderOptions(ctx, [leaves[0]!.id, other.id]))).rejects.toThrow(/within one parent/);
      await expect(asAdmin((ctx) => cfg.reorderOptions(ctx, [leaves[0]!.id, fw.id]))).rejects.toThrow(/one option list/);
      await expect(asAdmin((ctx) => cfg.reorderOptions(ctx, [leaves[0]!.id, '00000000-0000-0000-0000-000000000001']))).rejects.toMatchObject({ statusCode: 404 });
    } finally {
      await withSystem(async (tx) => {
        for (let i = 0; i < leaves.length; i++) await tx.update(schema.configOptions).set({ sortOrder: before[i]! }).where(eq(schema.configOptions.id, leaves[i]!.id));
      });
    }
  });
});

describe('resolveOption on the tree', () => {
  it('picks a leaf inside the given category, slices by ticket type and names the paths when a label is ambiguous', async () => {
    const backup = await byKey('ticket_category', 'backup_recovery__backup_incident');
    const inside = await asAdmin((ctx) => resolveOption(ctx, 'ticket_subcategory', 'Performance Issue', { parentId: backup.id }));
    expect(inside?.parentId).toBe(backup.id);
    await expect(asAdmin((ctx) => resolveOption(ctx, 'ticket_subcategory', 'Performance Issue'))).rejects.toThrow(/is ambiguous: .*Backup & Recovery › Backup Incident › Performance Issue.* and \d+ more/);
    await expect(asAdmin((ctx) => resolveOption(ctx, 'ticket_subcategory', 'Other', { ticketType: 'incident' }))).rejects.toThrow(/is ambiguous/);
    // A category by key, by exact label within the type's slice, and the request-side sub of the same root by its type.
    expect((await asAdmin((ctx) => resolveOption(ctx, 'ticket_category', 'network__firewall_incident')))?.key).toBe('network__firewall_incident');
    expect((await asAdmin((ctx) => resolveOption(ctx, 'ticket_category', 'Firewall Incident', { ticketType: 'incident' })))?.key).toBe('network__firewall_incident');
    expect((await asAdmin((ctx) => resolveOption(ctx, 'ticket_category', 'Firewall', { ticketType: 'change' })))?.key).toBe('network__firewall');
    // A miss lists at most 20 keys and says how many more there are.
    await expect(asAdmin((ctx) => resolveOption(ctx, 'ticket_category', 'zzz-nothing', { ticketType: 'incident' }))).rejects.toThrow(/Unknown ticket category "zzz-nothing"\. Valid values: (\S+, ){19}\S+ and \d+ more/);
    // Other option types keep the plain behaviour.
    expect((await asAdmin((ctx) => resolveOption(ctx, 'ticket_priority', 'p3')))?.key).toBe('p3');
  });
});
