import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { schema, withSystem, closeDb } from '../src/db/client';
import { runAs, buildCtx, type Ctx } from '../src/core/context';
import { loadPrincipal, type Principal } from '../src/core/principal';
import * as config from '../src/modules/config/service';
import * as iam from '../src/modules/iam/service';
import { listItems } from '../src/modules/catalog/service';
import { listTickets } from '../src/modules/tickets/list';
import { listPrograms } from '../src/modules/pm/service';
import { listCustomers } from '../src/modules/customers/service';
import { withSetting } from './_settings';

/**
 * DB-backed test for the admin "needs attention" feed behind GET /admin/attention.
 * Requires the dev environment (DATABASE_URL etc.) with migrations + seed.
 */
const hasDb = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.startsWith('x');

describe.skipIf(!hasDb)('admin attention feed (database)', () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let admin: Principal;
  const outboxIds: string[] = [];
  const keyIds: string[] = [];
  const as = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `test-${suffix}`, source: 'api' }, fn);

  beforeAll(async () => {
    await withSystem(async (tx) => {
      const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
      if (!adminUser) throw new Error('admin user missing (seed not applied?)');
      const p = await loadPrincipal(adminUser.id);
      if (!p) throw new Error('could not load admin principal');
      admin = p;
      const [failed] = await tx.insert(schema.notificationOutbox).values({ channel: 'email', event: `test.${suffix}`, recipient: `nobody-${suffix}@example.invalid`, subject: 'attention test', body: 'x', status: 'failed', attempts: 3, lastError: 'smtp refused' }).returning({ id: schema.notificationOutbox.id });
      outboxIds.push(failed.id);
      const keys = await tx
        .insert(schema.apiKeys)
        .values([
          { name: `expiring-${suffix}`, keyPrefix: `tk_${suffix}a`, keyHash: `hash-${suffix}-a`, permissions: ['tickets:read'], expiresAt: new Date(Date.now() + 3 * 86_400_000) },
          { name: `expired-${suffix}`, keyPrefix: `tk_${suffix}b`, keyHash: `hash-${suffix}-b`, permissions: ['tickets:read'], expiresAt: new Date(Date.now() - 86_400_000) },
          { name: `far-${suffix}`, keyPrefix: `tk_${suffix}c`, keyHash: `hash-${suffix}-c`, permissions: ['tickets:read'], expiresAt: new Date(Date.now() + 90 * 86_400_000) },
          { name: `revoked-${suffix}`, keyPrefix: `tk_${suffix}d`, keyHash: `hash-${suffix}-d`, permissions: ['tickets:read'], expiresAt: new Date(Date.now() - 86_400_000), revokedAt: new Date() },
        ])
        .returning({ id: schema.apiKeys.id });
      keyIds.push(...keys.map((k) => k.id));
    });
  });

  afterAll(async () => {
    await withSystem(async (tx) => {
      if (outboxIds.length) await tx.delete(schema.notificationOutbox).where(inArray(schema.notificationOutbox.id, outboxIds));
      if (keyIds.length) await tx.delete(schema.apiKeys).where(inArray(schema.apiKeys.id, keyIds));
    });
    await closeDb();
  });

  it('returns only actionable items, each with key, label, count, tone and a link', async () => {
    const res = await as((ctx) => config.attention(ctx));
    expect(Array.isArray(res.items)).toBe(true);
    const keys = res.items.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const item of res.items) {
      expect(item).toMatchObject({ key: expect.any(String), label: expect.any(String), count: expect.any(Number), to: expect.stringMatching(/^\//) });
      expect(['bad', 'warn', 'info']).toContain(item.tone);
      expect(item.count).toBeGreaterThan(0);
    }
  });

  it('counts failed deliveries from the last 24 hours and keys expired or expiring within 14 days', async () => {
    const res = await as((ctx) => config.attention(ctx));
    const outbox = res.items.find((i) => i.key === 'outbox_failed');
    expect(outbox).toMatchObject({ tone: 'bad', to: expect.stringContaining('/admin/outbox') });
    expect(outbox!.count).toBeGreaterThanOrEqual(1);
    const keys = res.items.find((i) => i.key === 'api_keys_expiring');
    expect(keys).toMatchObject({ tone: 'warn', to: '/admin/api-keys' });
    // the far-future and the revoked key do not count; the expiring + expired ones do
    expect(keys!.count).toBeGreaterThanOrEqual(2);

    await withSystem((tx) => tx.delete(schema.notificationOutbox).where(inArray(schema.notificationOutbox.id, outboxIds)));
    outboxIds.length = 0;
    const after = await as((ctx) => config.attention(ctx));
    const outboxAfter = after.items.find((i) => i.key === 'outbox_failed');
    expect(outboxAfter?.count ?? 0).toBe(outbox!.count - 1);
  });

  it('shows no unused-SLA-policy item while the installation has no contract, so the shipped defaults are not a problem on day one', async () => {
    // Everything in this transaction is rolled back by the sentinel: the contracts (and what cascades from them) come back.
    const contractCount = () => withSystem(async (tx) => Number((await tx.select({ n: sql<number>`count(*)::int` }).from(schema.contracts))[0]?.n ?? 0));
    const before = await contractCount();
    const sentinel = new Error('rollback');
    await withSystem(async (tx) => {
      await tx.delete(schema.contracts);
      const [left] = await tx.select({ id: schema.contracts.id }).from(schema.contracts).limit(1);
      expect(left).toBeUndefined();
      const res = await config.attention(buildCtx(admin, tx, { requestId: `test-${suffix}-nc`, source: 'api' }));
      expect(res.items.find((i) => i.key === 'sla_policies_unused')).toBeUndefined();
      expect(await config.unusedSlaPolicyCount(tx)).toBe(0);
      throw sentinel;
    }).catch((err) => {
      if (err !== sentinel) throw err;
    });
    expect(await contractCount()).toBe(before);
  });

  it('once a contract exists, counts an active non-default policy nothing uses and stops counting it when a catalog item takes it', async () => {
    const [existing] = await withSystem((tx) => tx.select({ id: schema.contracts.id }).from(schema.contracts).limit(1));
    if (!existing) return; // a database without contracts is the previous case
    const before = await withSystem((tx) => config.unusedSlaPolicyCount(tx));
    const [policy] = await withSystem((tx) => tx.insert(schema.slaPolicies).values({ name: `Unused policy ${suffix}`, isDefault: false, isActive: true }).returning({ id: schema.slaPolicies.id }));
    let itemId: string | null = null;
    try {
      expect(await withSystem((tx) => config.unusedSlaPolicyCount(tx))).toBe(before + 1);
      const res = await as((ctx) => config.attention(ctx));
      expect(res.items.find((i) => i.key === 'sla_policies_unused')).toMatchObject({ count: before + 1, tone: 'info', to: '/admin/sla' });
      const [item] = await withSystem((tx) => tx.insert(schema.catalogItems).values({ key: `attention_item_${suffix}`, name: `Attention item ${suffix}`, formSchema: [], slaPolicyId: policy!.id, portalVisible: false }).returning({ id: schema.catalogItems.id }));
      itemId = item!.id;
      expect(await withSystem((tx) => config.unusedSlaPolicyCount(tx))).toBe(before);
    } finally {
      await withSystem(async (tx) => {
        if (itemId) await tx.delete(schema.catalogItems).where(eq(schema.catalogItems.id, itemId));
        await tx.delete(schema.slaPolicies).where(eq(schema.slaPolicies.id, policy!.id));
      });
    }
  });

  it('commit 6: the configuration completeness counters are doors: a team without a manager and a catalog item without a team appear with their links and their list filters find them; relaxed, the counter is silent', async () => {
    const [team] = await withSystem((tx) => tx.insert(schema.teams).values({ key: `attn_team_${suffix}`, name: `Attention team ${suffix}`, teamType: 'general' }).returning({ id: schema.teams.id }));
    const [item] = await withSystem((tx) => tx.insert(schema.catalogItems).values({ key: `attn_noteam_${suffix}`, name: `Attention item ${suffix}`, formSchema: [], portalVisible: false, isActive: false }).returning({ id: schema.catalogItems.id }));
    const doors = ['catalog_items_without_team', 'catalog_items_without_category', 'services_without_team', 'cis_without_owner', 'cis_discovered_unowned', 'users_without_role', 'staff_without_team', 'teams_without_manager', 'assignment_rules_without_team', 'sla_policies_without_targets', 'programs_without_site_or_checklist', 'escalation_rules_without_action', 'articles_published_uncategorised', 'alert_tickets_without_classification'];
    try {
      await withSetting('enforcement.team_manager_required', true, () => withSetting('enforcement.catalog_item_team_required', true, async () => {
        const res = await as((ctx) => config.attention(ctx));
        const teams = res.items.find((i) => i.key === 'teams_without_manager');
        expect(teams).toMatchObject({ tone: 'warn', to: '/admin/teams?withoutManager=true' });
        expect(teams!.count).toBeGreaterThanOrEqual(1);
        expect((await as((ctx) => iam.listTeams(ctx, { withoutManager: true }))).map((t) => t.id)).toContain(team!.id);
        const items = res.items.find((i) => i.key === 'catalog_items_without_team');
        expect(items).toMatchObject({ tone: 'warn', to: '/admin/catalog?withoutTeam=true&inactive=true' });
        expect(items!.count).toBeGreaterThanOrEqual(1);
        expect((await as((ctx) => listItems(ctx, { withoutTeam: true }))).items.map((i) => i.id)).toContain(item!.id);
        // Every configuration counter that shows opens a filtered list.
        for (const key of doors) {
          const shown = res.items.find((i) => i.key === key);
          if (shown) expect(shown.to, key).toMatch(/^\/[a-z/-]+\?[a-zA-Z]+=/);
        }
        const counts = await as((ctx) => config.configurationCounts(ctx));
        expect(counts.teamsWithoutManager).toBe(teams!.count);
        expect(counts.catalogItemsWithoutTeam).toBe(items!.count);
      }));
      const relaxed = await withSetting('enforcement.team_manager_required', false, () => as((ctx) => config.attention(ctx)));
      expect(relaxed.items.find((i) => i.key === 'teams_without_manager')).toBeUndefined();
    } finally {
      await withSystem(async (tx) => {
        await tx.delete(schema.catalogItems).where(eq(schema.catalogItems.id, item!.id));
        await tx.delete(schema.teams).where(eq(schema.teams.id, team!.id));
      });
    }
  });

  it('commit 7: the onboarding counters are doors: the demo\'s customer still being set up is counted behind ?onboarding=incomplete, and every onboarding counter that shows reproduces on its list', async () => {
    const params = (to: string) => Object.fromEntries(new URL(to, 'http://x').searchParams);
    const res = await as((ctx) => config.attention(ctx));
    const onboarding = res.items.find((i) => i.key === 'customers_onboarding');
    expect(onboarding).toMatchObject({ tone: 'info', to: '/customers/accounts?onboarding=incomplete' });
    expect(onboarding!.count).toBeGreaterThanOrEqual(1);
    const counts = await as((ctx) => config.onboardingCounts(ctx));
    expect(counts.customersOnboarding).toBe(onboarding!.count);
    for (const key of ['customers_onboarding', 'customers_without_contract'] as const) {
      const row = res.items.find((i) => i.key === key);
      if (!row) continue;
      const { page: _p, ...filters } = params(row.to);
      expect((await as((ctx) => listCustomers(ctx, { page: 1, pageSize: 1, ...filters } as never))).total, key).toBe(row.count);
    }
    for (const key of ['tickets_on_onboarding_customers', 'tickets_without_contract', 'alert_tickets_without_contract'] as const) {
      const row = res.items.find((i) => i.key === key);
      if (!row) continue;
      expect(row.to, key).toMatch(/^\/tickets\?statusCategory=new,open,pending&/);
      expect((await as((ctx) => listTickets(ctx, { page: 1, pageSize: 1, ...params(row.to) } as never))).total, key).toBe(row.count);
    }
    // Relaxed to `none`, the contract counters are silent (the customers still being set up are counted regardless: no rule, a fact).
    const relaxed = await withSetting('enforcement.customer_contract_before_tickets', 'none', () => as((ctx) => config.attention(ctx)));
    expect(relaxed.items.map((i) => i.key)).not.toContain('tickets_without_contract');
    expect(relaxed.items.map((i) => i.key)).not.toContain('customers_without_contract');
    expect(relaxed.items.find((i) => i.key === 'customers_onboarding')?.count).toBe(onboarding!.count);
  });

  it('commit 6: the alert and programme counters reproduce on their doors: SOC alerts stay behind the SOC fence, and an inactive programme is counted by neither', async () => {
    const rollback = new Error('rollback');
    // A viewer of the Overview without soc:read (the list applies the SOC fence; the count must too).
    const fenced = { ...admin, globalPermissions: new Set([...admin.globalPermissions].filter((p) => p !== 'soc:read')) } as Principal;
    const params = (to: string) => Object.fromEntries(new URL(to, 'http://x').searchParams);
    for (const viewer of [admin, fenced]) {
      await runAs(viewer, { requestId: `test-${suffix}`, source: 'api' }, async (ctx) => {
        // One open SIEM alert loses its classification, one programme is incomplete and inactive, one incomplete and active.
        await ctx.tx.execute(sql`update tickets set category_id = null where id = (select t.id from tickets t join config_options s on s.id = t.source_id and s.key = 'siem' join config_options st on st.id = t.status_id and st.status_category in ('new', 'open', 'pending') where t.domain = 'soc' limit 1)`);
        await ctx.tx.execute(sql`update pm_programs set checklist = '[]'::jsonb, is_active = false where id = (select id from pm_programs order by name limit 1)`);
        await ctx.tx.execute(sql`update pm_programs set checklist = '[]'::jsonb, is_active = true where id = (select id from pm_programs order by name offset 1 limit 1)`);
        const res = await config.attention(ctx);
        const alerts = res.items.find((i) => i.key === 'alert_tickets_without_classification');
        const alertTotal = (await listTickets(ctx, { page: 1, pageSize: 5, ...params(alerts?.to ?? '/tickets?statusCategory=new,open,pending&unclassified=true&sourceId=') } as never)).total;
        expect(alerts?.count ?? 0).toBe(alertTotal);
        if (viewer === admin) expect(alertTotal).toBeGreaterThanOrEqual(1);
        const programs = res.items.find((i) => i.key === 'programs_without_site_or_checklist');
        expect(programs?.to).toBe('/maintenance?tab=programs&isActive=true&incomplete=true');
        const programTotal = (await listPrograms(ctx, { page: 1, pageSize: 5, isActive: true, incomplete: true } as never)).total;
        expect(programs!.count).toBe(programTotal);
        expect((await listPrograms(ctx, { page: 1, pageSize: 5, incomplete: true } as never)).total).toBeGreaterThan(programTotal);
        throw rollback;
      }).catch((e: unknown) => { if (e !== rollback) throw e; });
    }
  });
});
