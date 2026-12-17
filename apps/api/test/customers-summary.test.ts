/**
 * GET /customers/summary (DB-backed). Run with the dev environment sourced:
 *   npx vitest run test/customers-summary.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { withSystem, schema, closeDb } from '@/db/client';
import { runAs } from '@/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '@/core/principal';
import { config } from '@/config';
import * as customers from '@/modules/customers/service';
import * as contracts from '@/modules/contracts/service';
import { createTicket } from '@/modules/tickets/service';
import * as services from '@/modules/services/service';
import { addDays, todayStr } from '@/modules/contracts/common';
import { relaxCreationRules, relaxConfigRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore runs inside the describe's own afterAll, before it closes the pool.
let restoreCreationRules: () => Promise<void> = async () => undefined;
let restoreConfigRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
  // The bare service the active contracts cover (the contract rules ask for covered services and an SLA policy; the service rule for a team).
  restoreConfigRules = await relaxConfigRules();
});

const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
let admin: Principal;
const ids = { alpha: '', beta: '', gamma: '', delta: '', service: '', policy: '' };
const createdTickets: string[] = [];
const as = <T>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: 'test', source: 'api' }, fn);
const today = todayStr();

describe('customers summary', () => {
  beforeAll(async () => {
    const [user] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    expect(user, 'admin user must exist (run the seed)').toBeTruthy();
    invalidatePrincipal(user.id);
    admin = (await loadPrincipal(user.id))!;
    const [policy] = await withSystem((tx) => tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.key, 'gold_24x7')).limit(1));
    expect(policy, 'the gold_24x7 policy must be seeded').toBeTruthy();
    ids.policy = policy.id;
    await as(async (ctx) => {
      // Live customers (the summary tests the list filters, not the onboarding flow): `onboarding: 'skip'` stamps them.
      const alpha = await customers.createCustomer(ctx, { name: `Summary Alpha ${suffix}`, onboarding: 'skip' });
      const beta = await customers.createCustomer(ctx, { name: `Summary Beta ${suffix}`, isActive: false, onboarding: 'skip' });
      // One still being set up and one prospect: the summary counts them under their own keys.
      const gamma = await customers.createCustomer(ctx, { name: `Summary Gamma ${suffix}` });
      const [prospect] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'customer_status'), eq(schema.configOptions.key, 'prospect'))).limit(1));
      const delta = await customers.createCustomer(ctx, { name: `Summary Delta ${suffix}`, statusId: prospect!.id });
      ids.alpha = alpha.id;
      ids.beta = beta.id;
      ids.gamma = gamma.id;
      ids.delta = delta.id;
      ids.service = (await services.createService(ctx, { name: `Summary service ${suffix}` })).id;
      // Complete contracts: a covered service and a 24x7 policy, what a contract needs before it covers (contract_services_required, contract_sla_required).
      const covered = { slaPolicyId: ids.policy, services: [{ serviceId: ids.service }] };
      await contracts.createContract(ctx, { customerId: alpha.id, name: 'Short AMC', status: 'active', startDate: addDays(today, -10), endDate: addDays(today, 30), ...covered });
      await contracts.createContract(ctx, { customerId: alpha.id, name: 'Long AMC', status: 'active', startDate: addDays(today, -10), endDate: addDays(today, 300), ...covered });
      const t = await createTicket(ctx, { type: 'incident', customerId: alpha.id, title: `Summary incident ${suffix}` });
      createdTickets.push(t.id);
    });
  });

  afterAll(async () => {
    await withSystem(async (tx) => {
      if (createdTickets.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, createdTickets));
      const customerIds = [ids.alpha, ids.beta, ids.gamma, ids.delta].filter(Boolean);
      if (customerIds.length) await tx.delete(schema.customers).where(inArray(schema.customers.id, customerIds));
      if (ids.service) await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
    });
    await restoreConfigRules();
    await restoreCreationRules();
    await closeDb();
  });

  it('matches the list totals for the default (active only) filter', async () => {
    const s = await as((ctx) => customers.customerSummary(ctx, {}));
    const list = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 1 }));
    expect(s.total).toBe(list.total);
    expect(s.total).toBeGreaterThanOrEqual(1);
    expect(s.active).toBe(s.total);
    expect(s.inactive).toBe(0);
    expect(Array.isArray(s.byType)).toBe(true);
    expect(Array.isArray(s.byStatus)).toBe(true);
    expect(s.byType.reduce((n, b) => n + b.count, 0)).toBe(s.total);
    expect(s.byStatus.reduce((n, b) => n + b.count, 0)).toBe(s.total);
    for (const k of ['openTickets', 'breachedTickets', 'contractsExpiring60'] as const) expect(typeof s[k]).toBe('number');
  });

  it('counts inactive customers with isActive=all', async () => {
    const s = await as((ctx) => customers.customerSummary(ctx, { isActive: 'all' }));
    const list = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 1, isActive: 'all' }));
    expect(s.total).toBe(list.total);
    expect(s.total).toBe(s.active + s.inactive);
    expect(s.inactive).toBeGreaterThanOrEqual(1);
    const inactiveOnly = await as((ctx) => customers.customerSummary(ctx, { isActive: 'false' }));
    expect(inactiveOnly.active).toBe(0);
    expect(inactiveOnly.total).toBe(inactiveOnly.inactive);
  });

  it('q narrows the total and aggregates the matching customers\' tickets and contracts', async () => {
    const s = await as((ctx) => customers.customerSummary(ctx, { q: `Summary Alpha ${suffix}` }));
    expect(s.total).toBe(1);
    expect(s.active).toBe(1);
    expect(s.inactive).toBe(0);
    expect(s.openTickets).toBe(1);
    expect(s.breachedTickets).toBe(0);
    expect(s.contractsExpiring60).toBe(1);
    expect(s.byType).toHaveLength(1);
    expect(s.byType[0]).toMatchObject({ count: 1 });
    expect(typeof s.byType[0]?.label).toBe('string');
    expect(s.byStatus).toHaveLength(1);

    const both = await as((ctx) => customers.customerSummary(ctx, { q: suffix, isActive: 'all' }));
    expect(both.total).toBe(4);
    expect(both.active).toBe(3);
    expect(both.inactive).toBe(1);
    const none = await as((ctx) => customers.customerSummary(ctx, { q: `no-such-customer-${suffix}` }));
    expect(none).toMatchObject({ total: 0, active: 0, inactive: 0, onboarding: 0, prospect: 0, byType: [], byStatus: [], openTickets: 0, breachedTickets: 0, contractsExpiring60: 0 });
  });

  it('counts the customers still being set up and the prospects under their own keys, and the onboarding filter reproduces each count on the list', async () => {
    const s = await as((ctx) => customers.customerSummary(ctx, { q: suffix, isActive: 'all' }));
    expect(s.onboarding).toBe(1);
    expect(s.prospect).toBe(1);
    const incomplete = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 50, q: suffix, isActive: 'all', onboarding: 'incomplete' }));
    expect(incomplete.total).toBe(s.onboarding);
    expect(incomplete.items.map((c) => c.id)).toEqual([ids.gamma]);
    expect(incomplete.items[0]).toMatchObject({ live: false, statusKey: 'onboarding', onboardingCompletedAt: null });
    expect((incomplete.items[0] as unknown as { setupPct: number }).setupPct).toBeLessThan(100);
    const prospects = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 50, q: suffix, isActive: 'all', onboarding: 'prospect' }));
    expect(prospects.total).toBe(s.prospect);
    expect(prospects.items.map((c) => c.id)).toEqual([ids.delta]);
    expect(prospects.items[0]).toMatchObject({ live: false, statusKey: 'prospect' });
    const complete = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 50, q: suffix, isActive: 'all', onboarding: 'complete' }));
    expect(complete.total).toBe(s.total - s.onboarding - s.prospect);
    expect((complete.items as unknown as { live: boolean; setupPct: number; onboardingCompletedAt: Date | null }[]).every((c) => c.live && c.setupPct === 100 && c.onboardingCompletedAt)).toBe(true);
    // The ticket picker's `live=true` hides the customer being set up and the prospect; the default picker lists everyone active.
    const picker = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 50, q: suffix, fields: 'min', live: 'true' }));
    expect(picker.items.map((c) => c.id)).toEqual([ids.alpha]);
    const everyone = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 50, q: suffix, fields: 'min' }));
    expect(everyone.items.map((c) => c.id).sort()).toEqual([ids.alpha, ids.gamma, ids.delta].sort());
    expect(everyone.items.find((c) => c.id === ids.gamma)).toMatchObject({ live: false, statusKey: 'onboarding' });
  });
});
