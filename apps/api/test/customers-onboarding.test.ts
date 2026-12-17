/**
 * Guided customer onboarding (commit 7): the checklist, go-live, the two ways to create a customer, the deferred
 * welcome and the account manager's doors. Run with the dev environment sourced:
 *   npx vitest run test/customers-onboarding.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { enforcementDefaults, enforcementRelaxedOf, type Enforcement } from '@itsm/shared';
import { withSystem, schema, closeDb } from '@/db/client';
import { runAs } from '@/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '@/core/principal';
import { config } from '@/config';
import { buildApp } from '@/core/app';
import { hashPassword, verifyPassword } from '@/lib/crypto';
import { ValidationError } from '@/core/errors';
import * as customers from '@/modules/customers/service';
import * as contracts from '@/modules/contracts/service';
import * as adminConfig from '@/modules/config/service';
import { createTicket, updateTicket } from '@/modules/tickets/service';
import { listTickets } from '@/modules/tickets/list';
import { scopePreview } from '@/modules/tickets/scope';
import * as portal from '@/modules/portal/service';
import type { CreateTicketInput } from '@/modules/tickets/schemas';
import { createUser, WELCOME_PENDING } from '@/modules/iam/service';
import { onboardingOf, loadOnboarding, completeOnboarding, startOnboarding, assertCustomerLive, type OnboardingInput } from '@/modules/customers/onboarding';
import { addDays, todayStr } from '@/modules/contracts/common';
import { relaxConfigRules, withSetting } from './_settings';

const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
const today = todayStr();
let admin: Principal;
let restoreConfigRules: () => Promise<void> = async () => undefined;
const ids = { desk: '', policy24x7: '', policy9x5: '', customerUserRole: '', customerApproverRole: '', accountManagerRole: '', service: '', amUser: '', status: {} as Record<string, string> };
const createdCustomers: string[] = [];
const createdUsers: string[] = [];
const as = <T>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: `onboarding-${suffix}`, source: 'api' }, fn);
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as ValidationError;
  }
  throw new Error('expected a refusal');
};
const outboxCount = (email: string) => withSystem(async (tx) => (await tx.select({ n: sql<number>`count(*)::int` }).from(schema.notificationOutbox).where(and(eq(schema.notificationOutbox.event, 'user.welcome'), eq(schema.notificationOutbox.recipient, email))))[0]!.n);
const userRow = (id: string) => withSystem(async (tx) => (await tx.select({ preferences: schema.users.preferences, passwordChangedAt: schema.users.passwordChangedAt }).from(schema.users).where(eq(schema.users.id, id)))[0]!);
const customerRow = (id: string) => withSystem(async (tx) => (await tx.select({ onboardingCompletedAt: schema.customers.onboardingCompletedAt, statusId: schema.customers.statusId, isActive: schema.customers.isActive }).from(schema.customers).where(eq(schema.customers.id, id)))[0]!);

/** A customer begun on the product path, then completed but for the named gaps. */
async function startedCustomer(name: string, opts: { gaps?: ('accountManager' | 'team' | 'site' | 'primaryContact' | 'contract')[]; statusId?: string; portalUsers?: number; drafts?: number } = {}) {
  const gaps = new Set(opts.gaps ?? []);
  const customer = await as((ctx) => customers.createCustomer(ctx, { name, accountManagerId: gaps.has('accountManager') ? undefined : admin.id, statusId: opts.statusId, onboarding: 'start' }));
  createdCustomers.push(customer.id);
  await withSystem(async (tx) => {
    if (!gaps.has('team')) await tx.insert(schema.customerTeams).values({ customerId: customer.id, teamId: ids.desk }).onConflictDoNothing();
    if (!gaps.has('site')) await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true });
    if (!gaps.has('primaryContact')) await tx.insert(schema.contacts).values({ customerId: customer.id, name: `Primary ${name}`, email: `primary.${customer.id.slice(0, 8)}@example.test`, isPrimary: true });
  });
  const covered = { slaPolicyId: ids.policy24x7, services: [{ serviceId: ids.service }] };
  if (!gaps.has('contract')) await as((ctx) => contracts.createContract(ctx, { customerId: customer.id, name: 'Managed services', status: 'active', startDate: addDays(today, -1), endDate: addDays(today, 364), ...covered }));
  const drafts = [];
  for (let i = 0; i < (opts.drafts ?? 0); i++) drafts.push(await as((ctx) => contracts.createContract(ctx, { customerId: customer.id, name: `Proposal ${i + 1}`, status: 'draft', startDate: addDays(today, 7), endDate: addDays(today, 371), ...covered })));
  const users = [];
  for (let i = 0; i < (opts.portalUsers ?? 0); i++) {
    const r = await as((ctx) => createUser(ctx, { email: `portal.${i}.${customer.id.slice(0, 8)}@example.test`, name: `Portal ${i}`, userType: 'customer', customerId: customer.id, roleIds: [{ roleId: ids.customerUserRole, customerId: customer.id }, ...(i === 0 ? [{ roleId: ids.customerApproverRole, customerId: customer.id }] : [])] }));
    users.push(r);
  }
  return { customer, drafts, users };
}

describe('customer onboarding', () => {
  beforeAll(async () => {
    restoreConfigRules = await relaxConfigRules();
    const [user] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1));
    expect(user, 'admin user must exist (run the seed)').toBeTruthy();
    invalidatePrincipal(user.id);
    admin = (await loadPrincipal(user.id))!;
    await withSystem(async (tx) => {
      const role = async (key: string) => (await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, key)).limit(1))[0]!.id;
      const policy = async (key: string) => (await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.key, key)).limit(1))[0]!.id;
      ids.desk = (await tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.key, 'service_desk')).limit(1))[0]!.id;
      ids.policy24x7 = await policy('gold_24x7');
      ids.policy9x5 = await policy('standard_9x5');
      ids.customerUserRole = await role('customer_user');
      ids.customerApproverRole = await role('customer_approver');
      ids.accountManagerRole = await role('account_manager');
      for (const o of await tx.select({ key: schema.configOptions.key, id: schema.configOptions.id }).from(schema.configOptions).where(eq(schema.configOptions.type, 'customer_status'))) ids.status[o.key] = o.id;
      const [svc] = await tx.insert(schema.services).values({ key: `onb_svc_${suffix}`, name: `Onboarding service ${suffix}`, domain: 'general' }).returning();
      ids.service = svc!.id;
      // An account manager (customers:manage, contracts:manage, no tenant:all, no admin:users) with a password for the HTTP cases.
      const [am] = await tx.insert(schema.users).values({ email: `am.${suffix}@example.test`, name: 'Onboarding AM', userType: 'msp', status: 'active', passwordHash: await hashPassword('Demo@12345'), passwordChangedAt: new Date() }).returning();
      await tx.insert(schema.userRoles).values({ userId: am!.id, roleId: ids.accountManagerRole });
      ids.amUser = am!.id;
    });
    expect(ids.status.onboarding && ids.status.prospect && ids.status.active && ids.status.suspended, 'the customer statuses must be seeded').toBeTruthy();
  });

  afterAll(async () => {
    await withSystem(async (tx) => {
      if (createdCustomers.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.customerId, createdCustomers));
      if (createdCustomers.length) await tx.delete(schema.customers).where(inArray(schema.customers.id, createdCustomers));
      if (createdUsers.length) await tx.delete(schema.users).where(inArray(schema.users.id, createdUsers));
      if (ids.amUser) await tx.delete(schema.users).where(eq(schema.users.id, ids.amUser));
      if (ids.service) await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
    });
    await restoreConfigRules();
    await closeDb();
  });

  // ---------------------------------------------------------------- the pure checklist
  describe('onboardingOf', () => {
    const base = (): OnboardingInput => ({
      customer: { id: 'c1', name: 'Acme', statusKey: 'onboarding', isActive: true, onboardingCompletedAt: null, accountManagerId: 'u1', legalName: 'Acme Ltd', address: { city: 'Pune' }, skipped: false },
      sites: [{ isActive: true, isPrimary: true }],
      contacts: [{ isActive: true, isPrimary: true, escalationLevel: 1, userId: 'pu1' }, { isActive: true, isPrimary: false, escalationLevel: 2, userId: null }],
      users: [{ status: 'active', canApprove: true }],
      teams: [{ id: 't1' }],
      contracts: [{ id: 'k1', number: 'CTR-1', name: 'MS', status: 'active', startDate: '2026-01-01', endDate: '2099-01-01', slaPolicyId: 'p1', supportHoursCalendarId: null, policyNeedsHours: false, services: [{ slaPolicyId: null, supportHoursCalendarId: null, policyNeedsHours: null }], scopeCount: 1, entitlementCount: 1, hasAgreement: true, matrixRows: 1 }],
      enforcement: enforcementDefaults(),
      today: '2026-06-01',
    });
    const itemOf = (state: ReturnType<typeof onboardingOf>, key: string) => state.items.find((i) => i.key === key)!;

    it('a complete customer: every item done, nothing missing, pct 100, next step 6, the sole covering contract and no activatable draft', () => {
      const s = onboardingOf(base());
      expect(s.status).toBe('onboarding');
      expect(s.live).toBe(false);
      expect(s.missingRequired).toEqual([]);
      expect(s.missingRecommended).toEqual([]);
      expect(s.pct).toBe(100);
      expect(s.nextStep).toBe(6);
      expect(s.activatable).toBeNull();
      expect(s.contracts.covering.map((c) => c.id)).toEqual(['k1']);
      for (const i of s.items) expect(i.to).toBe(`/customers/c1/setup?step=${i.step}`);
    });

    it('each required item reads its rule and its gap: account manager (41), team (58), site (42), primary contact (43), approver (46, only with portal users), contract (61) and the contract rules (47, 48, 60)', () => {
      const am = onboardingOf({ ...base(), customer: { ...base().customer, accountManagerId: null } });
      expect(itemOf(am, 'account_manager')).toMatchObject({ required: true, done: false, rule: 'enforcement.customer_account_manager_required', step: 1 });
      expect(am.missingRequired).toEqual(['Account manager']);
      expect(am.nextStep).toBe(1);
      const team = onboardingOf({ ...base(), teams: [] });
      expect(itemOf(team, 'teams')).toMatchObject({ required: true, done: false, rule: 'enforcement.customer_team_required', count: 0 });
      const site = onboardingOf({ ...base(), sites: [{ isActive: false, isPrimary: true }] });
      expect(itemOf(site, 'site')).toMatchObject({ required: true, done: false, rule: 'enforcement.customer_site_required', count: 0, step: 2 });
      expect(site.nextStep).toBe(2);
      const contact = onboardingOf({ ...base(), contacts: [{ isActive: true, isPrimary: false, escalationLevel: null, userId: null }] });
      expect(itemOf(contact, 'primary_contact')).toMatchObject({ required: true, done: false, rule: 'enforcement.customer_contact_required' });
      expect(itemOf(contact, 'escalation_contacts').done).toBe(false);
      // The approver: required only once there are portal users; a portal-less customer reads it as recommended with a detail.
      const noUsers = onboardingOf({ ...base(), users: [] });
      expect(itemOf(noUsers, 'approver')).toMatchObject({ required: false, done: false, detail: 'No portal users yet; approvals fall back to the staff workflow' });
      expect(itemOf(noUsers, 'portal_user').done).toBe(false);
      expect(noUsers.missingRequired).toEqual([]);
      const noApprover = onboardingOf({ ...base(), users: [{ status: 'active', canApprove: false }, { status: 'disabled', canApprove: true }] });
      expect(itemOf(noApprover, 'approver')).toMatchObject({ required: true, done: false, rule: 'enforcement.customer_approver_required', count: 0, step: 3 });
      expect(noApprover.nextStep).toBe(3);
      // No contract: the contract item alone (there is no target to read the SLA, hours and services of).
      const bare = onboardingOf({ ...base(), contracts: [] });
      expect(itemOf(bare, 'contract')).toMatchObject({ required: true, done: false, rule: 'enforcement.customer_contract_required', count: 0, step: 4 });
      expect(bare.items.some((i) => i.key === 'contract_sla')).toBe(false);
      expect(bare.nextStep).toBe(4);
      // A draft: the sole draft is activatable; the contract rules read the draft.
      const draftIn = base();
      draftIn.contracts = [{ ...draftIn.contracts[0]!, status: 'draft', slaPolicyId: null, services: [], supportHoursCalendarId: null, policyNeedsHours: true }];
      const draft = onboardingOf(draftIn);
      expect(draft.activatable).toEqual({ id: 'k1', number: 'CTR-1', name: 'MS' });
      expect(itemOf(draft, 'contract')).toMatchObject({ done: false, detail: 'Draft CTR-1 ready to activate' });
      expect(itemOf(draft, 'contract_sla')).toMatchObject({ required: true, done: false, rule: 'enforcement.contract_sla_required', step: 4 });
      expect(itemOf(draft, 'contract_hours')).toMatchObject({ required: true, done: false, rule: 'enforcement.contract_support_hours_required' });
      expect(itemOf(draft, 'contract_services')).toMatchObject({ required: true, done: false, rule: 'enforcement.contract_services_required', step: 5 });
      // The SLA policy on every covered service satisfies 48; hours on the service satisfy 60 for a policy that needs them.
      const perService = base();
      perService.contracts = [{ ...perService.contracts[0]!, slaPolicyId: null, policyNeedsHours: false, services: [{ slaPolicyId: 'p2', supportHoursCalendarId: 'cal', policyNeedsHours: true }] }];
      const ps = onboardingOf(perService);
      expect(itemOf(ps, 'contract_sla').done).toBe(true);
      expect(itemOf(ps, 'contract_hours').done).toBe(true);
      // Two drafts: nothing activatable, the detail asks to name one.
      const two = base();
      two.contracts = [{ ...two.contracts[0]!, status: 'draft' }, { ...two.contracts[0]!, id: 'k2', number: 'CTR-2', status: 'draft' }];
      const t = onboardingOf(two);
      expect(t.activatable).toBeNull();
      expect(itemOf(t, 'contract').detail).toBe('2 drafts: name the one to activate');
      // A covering contract that starts later: done, with the start date in the detail.
      const later = base();
      later.contracts = [{ ...later.contracts[0]!, startDate: '2026-07-01' }];
      expect(itemOf(onboardingOf(later), 'contract')).toMatchObject({ done: true, detail: 'CTR-1 starts on 2026-07-01' });
    });

    it('a relaxed rule turns its item into a recommendation: it no longer blocks, counts against pct or sets the next step', () => {
      const enforcement: Enforcement = { ...enforcementDefaults(), 'enforcement.customer_contract_required': enforcementRelaxedOf('enforcement.customer_contract_required'), 'enforcement.customer_team_required': false };
      const s = onboardingOf({ ...base(), enforcement, teams: [], contracts: [] });
      expect(itemOf(s, 'contract').required).toBe(false);
      expect(itemOf(s, 'teams').required).toBe(false);
      expect(s.missingRequired).toEqual([]);
      expect(s.missingRecommended).toEqual(expect.arrayContaining(['Serving team', 'Active contract']));
      expect(s.pct).toBe(100);
      expect(s.nextStep).toBe(6);
      // pct counts the required items alone.
      const half = onboardingOf({ ...base(), enforcement, teams: [], contracts: [], sites: [], customer: { ...base().customer, accountManagerId: null } });
      expect(half.pct).toBe(Math.round((2 / 4) * 100));
    });

    it('a prospect is never live and reads as prospect; a stamped customer reads complete, or skipped when the stamp came from a skip', () => {
      const prospect = onboardingOf({ ...base(), customer: { ...base().customer, statusKey: 'prospect' } });
      expect(prospect.status).toBe('prospect');
      expect(prospect.live).toBe(false);
      const stampedProspect = onboardingOf({ ...base(), customer: { ...base().customer, statusKey: 'prospect', onboardingCompletedAt: new Date('2026-05-01T00:00:00Z') } });
      expect(stampedProspect.live).toBe(false);
      const complete = onboardingOf({ ...base(), customer: { ...base().customer, statusKey: 'active', onboardingCompletedAt: new Date('2026-05-01T00:00:00Z') } });
      expect(complete).toMatchObject({ status: 'complete', live: true, completedAt: '2026-05-01T00:00:00.000Z', pct: 100 });
      const skipped = onboardingOf({ ...base(), contracts: [], customer: { ...base().customer, statusKey: 'active', onboardingCompletedAt: new Date('2026-05-01T00:00:00Z'), skipped: true } });
      expect(skipped.status).toBe('skipped');
      expect(skipped.live).toBe(true);
      // Live: the missing items still read as missing (the record's strip), pct is 100 all the same.
      expect(skipped.missingRequired).toEqual(['Active contract']);
      expect(skipped.pct).toBe(100);
    });
  });

  // ---------------------------------------------------------------- creating a customer
  describe('createCustomer', () => {
    it("starts the guided setup by default: status Onboarding, no stamp, not live; 'skip' creates it live with the default status, stamped and audited", async () => {
      const started = await as((ctx) => customers.createCustomer(ctx, { name: `Onboarding start ${suffix}` }));
      createdCustomers.push(started.id);
      expect(started.onboardingCompletedAt).toBeNull();
      expect(started.statusKey).toBe('onboarding');
      expect(started.live).toBe(false);
      const skipped = await as((ctx) => customers.createCustomer(ctx, { name: `Onboarding skip ${suffix}`, onboarding: 'skip' }));
      createdCustomers.push(skipped.id);
      expect(skipped.onboardingCompletedAt).not.toBeNull();
      expect(skipped.statusKey).toBe('active');
      expect(skipped.live).toBe(true);
      const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action, metadata: schema.auditLog.metadata }).from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'customer'), eq(schema.auditLog.entityId, skipped.id))));
      expect(audits.map((a) => a.action).sort()).toEqual(['create', 'onboarding.skip']);
      expect(audits.find((a) => a.action === 'create')!.metadata).toMatchObject({ onboarding: 'skip' });
      const state = await as((ctx) => loadOnboarding(ctx, skipped.id));
      expect(state.status).toBe('skipped');
    });

    it("under 'start' a statusId other than Prospect is refused (the status is the setup's); Prospect is accepted; 'skip' keeps whatever status is given", async () => {
      const r = await refusal(as((ctx) => customers.createCustomer(ctx, { name: `Onboarding bad status ${suffix}`, statusId: ids.status.active })));
      expect(r).toBeInstanceOf(ValidationError);
      expect(r.details).toMatchObject({ rule: 'onboarding', fields: ['statusId'] });
      const prospect = await as((ctx) => customers.createCustomer(ctx, { name: `Onboarding prospect ${suffix}`, statusId: ids.status.prospect }));
      createdCustomers.push(prospect.id);
      expect(prospect.statusKey).toBe('prospect');
      expect(prospect.live).toBe(false);
      expect((await as((ctx) => loadOnboarding(ctx, prospect.id))).status).toBe('prospect');
      const suspended = await as((ctx) => customers.createCustomer(ctx, { name: `Onboarding skip suspended ${suffix}`, statusId: ids.status.suspended, onboarding: 'skip' }));
      createdCustomers.push(suspended.id);
      expect(suspended.statusKey).toBe('suspended');
      expect(suspended.onboardingCompletedAt).not.toBeNull();
    });

    it('a customer inserted directly (an import, an old script) is live: the column defaults to now, so every existing customer is grandfathered', async () => {
      const [row] = await withSystem((tx) => tx.insert(schema.customers).values({ code: `GRANDF${suffix}`.toUpperCase().slice(0, 32), name: `Grandfathered ${suffix}` }).returning());
      createdCustomers.push(row!.id);
      expect(row!.onboardingCompletedAt).not.toBeNull();
      const got = await as((ctx) => customers.getCustomer(ctx, row!.id));
      expect(got.live).toBe(true);
      expect(assertCustomerLive({ id: row!.id, name: row!.name, isActive: true, onboardingCompletedAt: row!.onboardingCompletedAt, statusKey: null }, enforcementDefaults(), { door: 'portal' })).toEqual({ live: true, flag: false });
    });

    it('an account manager (customers:manage, no tenant:all) creates a customer over HTTP: the grant is written in the same transaction, the response body is the readable customer and the next request lists it', async () => {
      const app = await buildApp();
      try {
        const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `am.${suffix}@example.test`, password: 'Demo@12345' } });
        expect(login.statusCode).toBe(200);
        const headers = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };
        const res = await app.inject({ method: 'POST', url: '/api/customers', headers, payload: { name: `AM created ${suffix}`, accountManagerId: ids.amUser } });
        expect(res.statusCode, res.body).toBe(200);
        const body = res.json() as { id: string; name: string; statusKey: string; live: boolean; onboardingCompletedAt: string | null };
        createdCustomers.push(body.id);
        expect(body).toMatchObject({ name: `AM created ${suffix}`, statusKey: 'onboarding', live: false, onboardingCompletedAt: null });
        const grant = await withSystem((tx) => tx.select().from(schema.userCustomerAccess).where(and(eq(schema.userCustomerAccess.userId, ids.amUser), eq(schema.userCustomerAccess.customerId, body.id))));
        expect(grant).toHaveLength(1);
        const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action, metadata: schema.auditLog.metadata }).from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'customer'), eq(schema.auditLog.entityId, body.id))));
        expect(audits.find((a) => a.action === 'access.grant')?.metadata).toMatchObject({ userId: ids.amUser, reason: 'creator' });
        const got = await app.inject({ method: 'GET', url: `/api/customers/${body.id}`, headers });
        expect(got.statusCode).toBe(200);
        const onboarding = await app.inject({ method: 'GET', url: `/api/customers/${body.id}/onboarding`, headers });
        expect(onboarding.statusCode).toBe(200);
        expect((onboarding.json() as { status: string; nextStep: number }).status).toBe('onboarding');
        const list = await app.inject({ method: 'GET', url: `/api/customers?onboarding=incomplete&q=${encodeURIComponent(`AM created ${suffix}`)}`, headers });
        expect((list.json() as { items: { id: string; setupPct: number }[] }).items.map((c) => c.id)).toEqual([body.id]);
        // The customers:manage door to the portal users: the account manager has no admin:users and POST /iam/users would refuse them.
        const viaIam = await app.inject({ method: 'POST', url: '/api/iam/users', headers, payload: { email: `denied.${suffix}@example.test`, name: 'Denied', userType: 'customer', customerId: body.id } });
        expect(viaIam.statusCode).toBe(403);
        const user = await app.inject({ method: 'POST', url: `/api/customers/${body.id}/users`, headers, payload: { email: `portal.am.${suffix}@example.test`, name: `AM portal user ${suffix}`, canApprove: true } });
        expect(user.statusCode, user.body).toBe(200);
        const u = user.json() as { id: string; canApprove: boolean; welcomeDeferred: boolean; temporaryPassword?: string };
        expect(u.canApprove).toBe(true);
        // The customer is not live: the welcome waits, no password is shown.
        expect(u.welcomeDeferred).toBe(true);
        expect(u.temporaryPassword).toBeUndefined();
        expect(await outboxCount(`portal.am.${suffix}@example.test`)).toBe(0);
        expect(((await userRow(u.id)).preferences as Record<string, unknown>)[WELCOME_PENDING]).toBe(true);
      } finally {
        await app.close();
      }
    });
  });

  // ---------------------------------------------------------------- the welcome
  describe('the welcome mail', () => {
    it('is sent at once for a live customer and deferred while the customer is being set up, from the IAM door and from the customer door alike; the user is created with the flag and no password is returned', async () => {
      const live = await as((ctx) => customers.createCustomer(ctx, { name: `Welcome live ${suffix}`, onboarding: 'skip' }));
      createdCustomers.push(live.id);
      const liveEmail = `welcome.live.${suffix}@example.test`;
      const sent = await as((ctx) => createUser(ctx, { email: liveEmail, name: 'Live portal user', userType: 'customer', customerId: live.id, roleIds: [{ roleId: ids.customerUserRole, customerId: live.id }] }));
      expect(sent.welcomeDeferred).toBe(false);
      expect(sent.temporaryPassword).toMatch(/^Tmp-/);
      expect(await outboxCount(liveEmail)).toBe(1);
      expect(((await userRow(sent.user.id)).preferences as Record<string, unknown>)[WELCOME_PENDING]).toBeUndefined();

      const { customer } = await startedCustomer(`Welcome deferred ${suffix}`);
      const iamEmail = `welcome.iam.${suffix}@example.test`;
      const deferred = await as((ctx) => createUser(ctx, { email: iamEmail, name: 'Deferred portal user', userType: 'customer', customerId: customer.id, roleIds: [{ roleId: ids.customerUserRole, customerId: customer.id }] }));
      expect(deferred.welcomeDeferred).toBe(true);
      expect(deferred.temporaryPassword).toBeUndefined();
      expect(await outboxCount(iamEmail)).toBe(0);
      expect(((await userRow(deferred.user.id)).preferences as Record<string, unknown>)[WELCOME_PENDING]).toBe(true);
      const doorEmail = `welcome.door.${suffix}@example.test`;
      const viaCustomer = await as((ctx) => customers.createCustomerUser(ctx, customer.id, { email: doorEmail, name: 'Door portal user', canApprove: true }));
      expect(viaCustomer.welcomeDeferred).toBe(true);
      expect(viaCustomer.canApprove).toBe(true);
      expect(await outboxCount(doorEmail)).toBe(0);
      const audit = await withSystem((tx) => tx.select({ metadata: schema.auditLog.metadata }).from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'user'), eq(schema.auditLog.entityId, viaCustomer.id), eq(schema.auditLog.action, 'create'))));
      expect(audit[0]!.metadata).toMatchObject({ welcome: 'deferred' });
      // sendWelcome: false is honoured on both doors: no mail, no flag (an administrator who hands the password over in person).
      const silent = await as((ctx) => createUser(ctx, { email: `welcome.silent.${suffix}@example.test`, name: 'Silent', userType: 'customer', customerId: customer.id, roleIds: [{ roleId: ids.customerUserRole, customerId: customer.id }], sendWelcome: false }));
      expect(silent.welcomeDeferred).toBe(false);
      expect(((await userRow(silent.user.id)).preferences as Record<string, unknown>)[WELCOME_PENDING]).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------- go-live
  describe('completeOnboarding', () => {
    it('refuses with the first missing item\'s rule and the whole missing list; the strip and the checklist agree', async () => {
      const { customer } = await startedCustomer(`Go-live refused ${suffix}`, { gaps: ['team', 'site', 'contract'], portalUsers: 2 });
      const before = await as((ctx) => loadOnboarding(ctx, customer.id));
      expect(before.missingRequired).toEqual(['Serving team', 'Active site', 'Active contract']);
      expect(before.pct).toBe(Math.round((3 / 6) * 100));
      const r = await refusal(as((ctx) => completeOnboarding(ctx, customer.id)));
      expect(r).toBeInstanceOf(ValidationError);
      expect(r.statusCode).toBe(422);
      expect(r.message).toBe(`${customer.name} needs at least one team serving it. Missing: Serving team, Active site, Active contract`);
      expect(r.details).toMatchObject({ rule: 'enforcement.customer_team_required', missing: ['a team'], fields: ['teams'], items: ['teams', 'site', 'contract'], allMissing: ['Serving team', 'Active site', 'Active contract'] });
      expect((r.details as { rules: { rule: string }[] }).rules.map((x) => x.rule)).toEqual(['enforcement.customer_team_required', 'enforcement.customer_site_required', 'enforcement.customer_contract_required']);
      expect((await customerRow(customer.id)).onboardingCompletedAt).toBeNull();
      // Nobody was welcomed by a refused go-live.
      expect(await outboxCount(`portal.0.${customer.id.slice(0, 8)}@example.test`)).toBe(0);
    });

    it('activates the sole draft when nothing covers, stamps, moves Onboarding to Active, welcomes every pending portal user once and audits', async () => {
      const { customer, drafts, users } = await startedCustomer(`Go-live sole draft ${suffix}`, { gaps: ['contract'], drafts: 1, portalUsers: 2 });
      for (const u of users) expect(u.welcomeDeferred).toBe(true);
      const before = await as((ctx) => loadOnboarding(ctx, customer.id));
      expect(before.activatable?.id).toBe(drafts[0]!.id);
      // The contract item is missing but the activation will fix it: go-live is allowed through.
      expect(before.missingRequired).toEqual(['Active contract']);
      const result = await as((ctx) => completeOnboarding(ctx, customer.id));
      expect(result).toMatchObject({ activated: { contractId: drafts[0]!.id }, welcomed: 2, skipped: false, statusMovedTo: 'active' });
      const row = await customerRow(customer.id);
      expect(row.onboardingCompletedAt).not.toBeNull();
      expect(row.statusId).toBe(ids.status.active);
      const [contract] = await withSystem((tx) => tx.select({ status: schema.contracts.status }).from(schema.contracts).where(eq(schema.contracts.id, drafts[0]!.id)));
      expect(contract!.status).toBe('active');
      for (const u of users) {
        const email = u.user.email;
        expect(await outboxCount(email)).toBe(1);
        const after = await userRow(u.user.id);
        expect((after.preferences as Record<string, unknown>)[WELCOME_PENDING]).toBeUndefined();
        expect(after.passwordChangedAt).toBeNull();
      }
      const after = await as((ctx) => loadOnboarding(ctx, customer.id));
      expect(after).toMatchObject({ status: 'complete', live: true, pct: 100, missingRequired: [] });
      const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action, metadata: schema.auditLog.metadata }).from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'customer'), eq(schema.auditLog.entityId, customer.id), eq(schema.auditLog.action, 'onboarding.complete'))));
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toMatchObject({ welcomed: 2, statusMovedTo: 'active', activated: { contractId: drafts[0]!.id } });
      // Already live: a second go-live is refused, and sends nothing again.
      const again = await refusal(as((ctx) => completeOnboarding(ctx, customer.id)));
      expect(again.message).toBe(`${customer.name} is already live`);
      for (const u of users) expect(await outboxCount(u.user.email)).toBe(1);
    });

    it('activates the named draft among several; refuses to choose between a covering contract and a draft unless the body names one; the activation rules (47, 48, 60) still apply to the named draft', async () => {
      const several = await startedCustomer(`Go-live two drafts ${suffix}`, { gaps: ['contract'], drafts: 2 });
      const unnamed = await refusal(as((ctx) => completeOnboarding(ctx, several.customer.id)));
      expect(unnamed.message).toBe(`${several.customer.name} has 2 draft contracts; name the contract to activate (or the live one to keep)`);
      expect((unnamed.details as { choices: { drafts: unknown[] } }).choices.drafts).toHaveLength(2);
      const stranger = await refusal(as((ctx) => completeOnboarding(ctx, several.customer.id, { contractId: '00000000-0000-0000-0000-000000000000' })));
      expect(stranger.message).toBe('Name a draft or a live contract of this customer');
      const named = await as((ctx) => completeOnboarding(ctx, several.customer.id, { contractId: several.drafts[1]!.id }));
      expect(named.activated?.contractId).toBe(several.drafts[1]!.id);
      const statuses = await withSystem((tx) => tx.select({ id: schema.contracts.id, status: schema.contracts.status }).from(schema.contracts).where(eq(schema.contracts.customerId, several.customer.id)));
      expect(statuses.find((s) => s.id === several.drafts[0]!.id)!.status).toBe('draft');
      expect(statuses.find((s) => s.id === several.drafts[1]!.id)!.status).toBe('active');

      // A covering contract beside a draft: go-live will not guess; naming the live one keeps the draft a draft.
      const beside = await startedCustomer(`Go-live covering and draft ${suffix}`, { drafts: 1 });
      const r = await refusal(as((ctx) => completeOnboarding(ctx, beside.customer.id)));
      expect(r.message).toBe(`${beside.customer.name} has a draft contract beside a live one; name the contract to activate (or the live one to keep)`);
      const covering = (r.details as { choices: { covering: { id: string }[] } }).choices.covering[0]!;
      const kept = await as((ctx) => completeOnboarding(ctx, beside.customer.id, { contractId: covering.id }));
      expect(kept.activated).toBeNull();
      expect((await customerRow(beside.customer.id)).onboardingCompletedAt).not.toBeNull();
      const [draftStill] = await withSystem((tx) => tx.select({ status: schema.contracts.status }).from(schema.contracts).where(eq(schema.contracts.id, beside.drafts[0]!.id)));
      expect(draftStill!.status).toBe('draft');

      // A named draft that lacks its services is refused by the activation rule, and the customer stays not live.
      const lacking = await startedCustomer(`Go-live lacking draft ${suffix}`, { gaps: ['contract'] });
      const bareDraft = await as((ctx) => contracts.createContract(ctx, { customerId: lacking.customer.id, name: 'Bare proposal', status: 'draft', startDate: today, endDate: addDays(today, 364), slaPolicyId: ids.policy24x7 }));
      const refused = await refusal(as((ctx) => completeOnboarding(ctx, lacking.customer.id, { contractId: bareDraft.id })));
      expect(refused.details).toMatchObject({ rule: 'enforcement.contract_services_required' });
      expect((await customerRow(lacking.customer.id)).onboardingCompletedAt).toBeNull();
      const [bareStill] = await withSystem((tx) => tx.select({ status: schema.contracts.status }).from(schema.contracts).where(eq(schema.contracts.id, bareDraft.id)));
      expect(bareStill!.status).toBe('draft');
    });

    it('moves a Prospect to Active on go-live, keeps a status an administrator set by hand (Suspended), and skip stamps without the checks and is audited', async () => {
      const prospect = await startedCustomer(`Go-live prospect ${suffix}`, { statusId: ids.status.prospect });
      expect((await as((ctx) => loadOnboarding(ctx, prospect.customer.id))).status).toBe('prospect');
      const r = await as((ctx) => completeOnboarding(ctx, prospect.customer.id));
      expect(r.statusMovedTo).toBe('active');
      expect((await customerRow(prospect.customer.id)).statusId).toBe(ids.status.active);

      const suspended = await startedCustomer(`Go-live suspended ${suffix}`);
      await withSystem((tx) => tx.update(schema.customers).set({ statusId: ids.status.suspended }).where(eq(schema.customers.id, suspended.customer.id)));
      const kept = await as((ctx) => completeOnboarding(ctx, suspended.customer.id));
      expect(kept.statusMovedTo).toBeNull();
      expect((await customerRow(suspended.customer.id)).statusId).toBe(ids.status.suspended);

      const bare = await startedCustomer(`Go-live skipped ${suffix}`, { gaps: ['team', 'site', 'primaryContact', 'contract', 'accountManager'], portalUsers: 1 });
      const skipped = await as((ctx) => completeOnboarding(ctx, bare.customer.id, { skip: true }));
      expect(skipped).toMatchObject({ activated: null, skipped: true, welcomed: 1, statusMovedTo: 'active' });
      expect(await outboxCount(bare.users[0]!.user.email)).toBe(1);
      const state = await as((ctx) => loadOnboarding(ctx, bare.customer.id));
      expect(state.status).toBe('skipped');
      expect(state.live).toBe(true);
      expect(state.missingRequired.length).toBeGreaterThan(0);
      const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action }).from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'customer'), eq(schema.auditLog.entityId, bare.customer.id), eq(schema.auditLog.action, 'onboarding.skip'))));
      expect(audits).toHaveLength(1);
    });

    it('the list and the summary read the state: setupPct on the rows, the onboarding filter, the counts', async () => {
      const { customer } = await startedCustomer(`List state ${suffix}`, { gaps: ['contract', 'site'] });
      const rows = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 5, q: `List state ${suffix}`, onboarding: 'incomplete' }));
      expect(rows.items.map((c) => c.id)).toEqual([customer.id]);
      const row = rows.items[0]! as unknown as { setupPct: number; live: boolean; statusKey: string };
      expect(row.live).toBe(false);
      expect(row.statusKey).toBe('onboarding');
      expect(row.setupPct).toBe(Math.round((3 / 5) * 100));
      const complete = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 5, q: `List state ${suffix}`, onboarding: 'complete' }));
      expect(complete.items).toHaveLength(0);
      const summary = await as((ctx) => customers.customerSummary(ctx, { q: `List state ${suffix}` }));
      expect(summary).toMatchObject({ total: 1, onboarding: 1, prospect: 0 });
    });
  });

  // ---------------------------------------------------------------- the shared guard
  describe('assertCustomerLive', () => {
    const enf = enforcementDefaults();
    const notLive = { id: 'c', name: 'Acme', isActive: true, onboardingCompletedAt: null, statusKey: 'onboarding' };
    it("portal (the default): the portal door is refused, the staff door is flagged; 'all' refuses staff too unless exempt; 'none' flags nothing; a deactivated customer is refused on every door", () => {
      expect(() => assertCustomerLive(notLive, enf, { door: 'portal' })).toThrow("Your organisation's portal is not live yet");
      expect(assertCustomerLive(notLive, enf, { door: 'staff' })).toEqual({ live: false, flag: true });
      const all: Enforcement = { ...enf, 'enforcement.customer_live_before_tickets': 'all' };
      const r = (() => {
        try {
          assertCustomerLive(notLive, all, { door: 'staff' });
        } catch (e) {
          return e as ValidationError;
        }
        return null;
      })();
      expect(r).toBeInstanceOf(ValidationError);
      expect(r!.message).toBe('Acme is still being set up; finish its setup (or relax the rule) to raise tickets');
      expect(r!.details).toMatchObject({ rule: 'enforcement.customer_live_before_tickets', missing: ['a completed setup'], fields: ['onboardingCompletedAt'] });
      expect(assertCustomerLive(notLive, all, { door: 'staff', exempt: true })).toEqual({ live: false, flag: true });
      const none: Enforcement = { ...enf, 'enforcement.customer_live_before_tickets': 'none' };
      expect(assertCustomerLive(notLive, none, { door: 'portal' })).toEqual({ live: false, flag: false });
      expect(() => assertCustomerLive({ ...notLive, isActive: false }, none, { door: 'staff' })).toThrow('Acme is deactivated; reactivate it to raise a ticket');
      expect(() => assertCustomerLive({ ...notLive, isActive: false, onboardingCompletedAt: new Date() }, none, { door: 'portal' })).toThrow("Your organisation's portal is not available");
      // A prospect is not live even when stamped.
      expect(() => assertCustomerLive({ ...notLive, onboardingCompletedAt: new Date(), statusKey: 'prospect' }, enf, { door: 'portal' })).toThrow('not live yet');
    });
  });

  // ---------------------------------------------------------------- the ticket and portal guards (part 2)

  describe('the ticket and portal guards', () => {
    const cls = { category: '', leaf: '', impact: '', urgency: '' };
    const g = { onboarding: '', prospect: '', noContract: '', futureContract: '', inactive: '' };
    const sites: Record<string, string> = {};
    const contacts: Record<string, string> = {};
    let portalUser: Principal;
    let onboardingUserId = '';
    const params = (to: string) => Object.fromEntries(new URL(to, 'http://x').searchParams);
    const optionId = async (type: string, key: string) => withSystem(async (tx) => (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1))[0]!.id);
    /** A complete incident (every creation rule met) for one of the fixture customers. */
    const incident = (customerId: string, title: string, extra: Partial<CreateTicketInput> = {}): CreateTicketInput => ({ type: 'incident', customerId, siteId: sites[customerId], title: `${title} ${suffix}`, description: 'The core switch stopped forwarding traffic at 09:12; the site is offline.', categoryId: cls.category, subcategoryId: cls.leaf, impactId: cls.impact, urgencyId: cls.urgency, requesterContactId: contacts[customerId], ...extra });
    const flagsOf = (id: string) => withSystem(async (tx) => ((await tx.select({ customFields: schema.tickets.customFields }).from(schema.tickets).where(eq(schema.tickets.id, id)))[0]!.customFields ?? {}) as Record<string, unknown>);
    const asIntegration = <T>(fn: Parameters<typeof runAs<T>>[2]) => runAs(admin, { requestId: `onboarding-int-${suffix}`, source: 'integration' }, fn);
    const asPortal = <T>(fn: Parameters<typeof runAs<T>>[2]) => runAs(portalUser, { requestId: `onboarding-portal-${suffix}`, source: 'ui' }, fn);

    beforeAll(async () => {
      cls.category = await optionId('ticket_category', 'network__firewall_incident');
      cls.leaf = await optionId('ticket_subcategory', 'inc_0072');
      cls.impact = await optionId('ticket_impact', 'high');
      cls.urgency = await optionId('ticket_urgency', 'high');
      const remember = async (id: string) => {
        const [site] = await withSystem((tx) => tx.select({ id: schema.sites.id }).from(schema.sites).where(eq(schema.sites.customerId, id)).limit(1));
        const [contact] = await withSystem((tx) => tx.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.customerId, id)).limit(1));
        sites[id] = site!.id;
        contacts[id] = contact!.id;
      };
      // Still being set up (a site, a contact, a team, no contract) with one portal user whose welcome waits.
      const onboarding = await startedCustomer(`Guard onboarding ${suffix}`, { gaps: ['contract'], portalUsers: 1 });
      g.onboarding = onboarding.customer.id;
      onboardingUserId = onboarding.users[0]!.user.id;
      createdUsers.push(onboardingUserId);
      invalidatePrincipal(onboardingUserId);
      portalUser = (await loadPrincipal(onboardingUserId))!;
      expect(portalUser.userType).toBe('customer');
      // A prospect with the same rows.
      g.prospect = (await startedCustomer(`Guard prospect ${suffix}`, { gaps: ['contract'], statusId: ids.status.prospect })).customer.id;
      // Live (skipped) with no contract at all, live with a contract that starts next week, and a deactivated one.
      for (const [key, name] of [['noContract', 'Guard no contract'], ['futureContract', 'Guard future contract'], ['inactive', 'Guard inactive']] as const) {
        const c = await as((ctx) => customers.createCustomer(ctx, { name: `${name} ${suffix}`, accountManagerId: admin.id, onboarding: 'skip' }));
        createdCustomers.push(c.id);
        await withSystem(async (tx) => {
          await tx.insert(schema.sites).values({ customerId: c.id, code: 'HQ', name: 'HQ', isPrimary: true });
          await tx.insert(schema.contacts).values({ customerId: c.id, name: `Caller ${name}`, isPrimary: true });
        });
        g[key] = c.id;
      }
      await as((ctx) => contracts.createContract(ctx, { customerId: g.futureContract, name: 'Starts next week', status: 'active', startDate: addDays(today, 7), endDate: addDays(today, 371), slaPolicyId: ids.policy24x7, services: [{ serviceId: ids.service }] }));
      await withSystem((tx) => tx.update(schema.customers).set({ isActive: false }).where(eq(schema.customers.id, g.inactive)));
      for (const id of Object.values(g)) await remember(id);
    });

    it('a deactivated customer takes no ticket on any path: staff, the assistant or a script are told to reactivate it; its portal is not available on any call, reads included', async () => {
      const staff = await refusal(as((ctx) => createTicket(ctx, incident(g.inactive, 'Inactive staff'))));
      expect(staff.message).toBe(`Guard inactive ${suffix} is deactivated; reactivate it to raise a ticket`);
      expect(staff.details).toMatchObject({ rule: 'customer_inactive', customerId: g.inactive });
      // Relaxing the onboarding rule changes nothing: the inactive refusal is fixed.
      await withSetting('enforcement.customer_live_before_tickets', 'none', async () => {
        await expect(as((ctx) => createTicket(ctx, incident(g.inactive, 'Inactive relaxed')))).rejects.toThrow('is deactivated');
        await expect(asIntegration((ctx) => createTicket(ctx, incident(g.inactive, 'Inactive integration')))).rejects.toThrow('is deactivated');
      });
      // The portal of a deactivated organisation: every call, a read as much as a mutation.
      await withSystem((tx) => tx.update(schema.customers).set({ isActive: false }).where(eq(schema.customers.id, g.onboarding)));
      try {
        await expect(asPortal((ctx) => portal.me(ctx))).rejects.toThrow("Your organisation's portal is not available; contact your provider");
        await expect(asPortal((ctx) => portal.createPortalTicket(ctx, { type: 'incident', title: `Inactive portal ${suffix}`, description: 'The printer on the second floor smokes', categoryId: null, impactId: cls.impact, urgencyId: cls.urgency }))).rejects.toThrow('not available');
      } finally {
        await withSystem((tx) => tx.update(schema.customers).set({ isActive: true }).where(eq(schema.customers.id, g.onboarding)));
      }
    });

    it("under the default (portal): the organisation's portal refuses mutations and answers reads, me() says it is not live, staff tickets are created with the Onboarding flag, listed by the filter and counted on Administration → Overview behind the door", async () => {
      const me = await asPortal((ctx) => portal.me(ctx));
      expect(me.onboarding).toEqual({ live: false, status: 'onboarding', mutationsRefused: true });
      expect((await asPortal((ctx) => portal.listPortalTickets(ctx, { page: 1, pageSize: 5 } as never))).total).toBe(0);
      const refused = await refusal(asPortal((ctx) => portal.createPortalTicket(ctx, { type: 'incident', title: `Portal not live ${suffix}`, description: 'The printer on the second floor smokes', categoryId: null, impactId: cls.impact, urgencyId: cls.urgency })));
      expect(refused.message).toBe("Your organisation's portal is not live yet");
      expect(refused.details).toMatchObject({ rule: 'enforcement.customer_live_before_tickets', missing: ['a completed setup'], fields: ['onboardingCompletedAt'], customerId: g.onboarding });
      await expect(asPortal((ctx) => portal.portalTicketPreview(ctx, { title: 'x', description: null, categoryId: null, impactId: null, urgencyId: null } as never))).rejects.toThrow('not live yet');
      // Staff may log the onboarding work: flagged, filterable, counted; a prospect the same.
      const t = await as((ctx) => createTicket(ctx, incident(g.onboarding, 'Onboarding staff')));
      const p = await as((ctx) => createTicket(ctx, incident(g.prospect, 'Prospect staff')));
      expect(await flagsOf(t.id)).toMatchObject({ onboarding: true, noCoveringContract: true });
      expect(await flagsOf(p.id)).toMatchObject({ onboarding: true });
      const listed = await as((ctx) => listTickets(ctx, { page: 1, pageSize: 50, onboarding: true } as never));
      expect(listed.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([t.id, p.id]));
      const attention = await as((ctx) => adminConfig.attention(ctx));
      const row = attention.items.find((i) => i.key === 'tickets_on_onboarding_customers');
      expect(row).toMatchObject({ tone: 'info', to: '/tickets?statusCategory=new,open,pending&onboarding=true' });
      expect(row!.count).toBe((await as((ctx) => listTickets(ctx, { page: 1, pageSize: 1, ...params(row!.to) } as never))).total);
      const onboardingRow = attention.items.find((i) => i.key === 'customers_onboarding');
      expect(onboardingRow).toMatchObject({ to: '/customers/accounts?onboarding=incomplete' });
      expect(onboardingRow!.count).toBe((await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 1, onboarding: 'incomplete' } as never))).total);
      // The scope preview explains the state before Create.
      const preview = await as((ctx) => scopePreview(ctx, { customerId: g.onboarding, siteId: sites[g.onboarding], type: 'incident' }));
      expect(preview.customerLive).toBe(false);
      expect(preview.customerStatusKey).toBe('onboarding');
      expect(preview.guards.live).toEqual({ value: 'portal', outcome: 'flag' });
      expect(preview.guards.contract).toMatchObject({ value: 'warn', outcome: 'flag', startsOn: null });
      expect(preview.explanations).toEqual([`Guard onboarding ${suffix} is still being set up; the ticket will carry the Onboarding chip and be counted until the customer goes live`, `Guard onboarding ${suffix} has no covering contract; the ticket will carry the No covering contract chip and be counted`]);
    });

    it("under 'all': staff are refused with the rule, integrations and preventive maintenance are exempt (created flagged), the ticket picker hides onboarding customers and prospects behind live=true; under 'none' nothing is flagged and the portal accepts", async () => {
      await withSetting('enforcement.customer_live_before_tickets', 'all', async () => {
        for (const [id, name] of [[g.onboarding, `Guard onboarding ${suffix}`], [g.prospect, `Guard prospect ${suffix}`]]) {
          const r = await refusal(as((ctx) => createTicket(ctx, incident(id!, 'All refused'))));
          expect(r.message).toBe(`${name} is still being set up; finish its setup (or relax the rule) to raise tickets`);
          expect(r.details).toMatchObject({ rule: 'enforcement.customer_live_before_tickets', missing: ['a completed setup'], fields: ['onboardingCompletedAt'] });
        }
        const alert = await asIntegration((ctx) => createTicket(ctx, incident(g.onboarding, 'All integration', { priorityId: null })));
        expect(await flagsOf(alert.id)).toMatchObject({ onboarding: true });
        const pm = await as((ctx) => createTicket(ctx, { ...incident(g.onboarding, 'All PM'), type: 'request', raisedBy: 'pm' }));
        expect(await flagsOf(pm.id)).toMatchObject({ onboarding: true });
        // The picker: `fields=min&live=true` hides both; the default call (every other form) keeps them.
        const picker = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 500, fields: 'min', live: 'true' } as never));
        expect(picker.items.map((c: { id: string }) => c.id)).not.toEqual(expect.arrayContaining([g.onboarding]));
        expect(picker.items.map((c: { id: string }) => c.id)).not.toContain(g.prospect);
        expect(picker.items.map((c: { id: string }) => c.id)).toContain(g.noContract);
        const every = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 500, fields: 'min' } as never));
        const rows = every.items as { id: string; live: boolean; statusKey: string | null; onboardingCompletedAt: Date | null }[];
        expect(rows.find((c) => c.id === g.onboarding)).toMatchObject({ live: false, statusKey: 'onboarding', onboardingCompletedAt: null });
        expect(rows.find((c) => c.id === g.prospect)).toMatchObject({ live: false, statusKey: 'prospect' });
        expect(rows.find((c) => c.id === g.noContract)).toMatchObject({ live: true });
        const preview = await as((ctx) => scopePreview(ctx, { customerId: g.onboarding, type: 'incident' }));
        expect(preview.guards.live).toEqual({ value: 'all', outcome: 'refuse' });
        expect(preview.explanations[0]).toBe(`Guard onboarding ${suffix} is still being set up; finish its setup (or relax the rule) to raise tickets`);
      });
      await withSetting('enforcement.customer_live_before_tickets', 'none', async () => {
        const t = await as((ctx) => createTicket(ctx, incident(g.onboarding, 'None staff')));
        expect((await flagsOf(t.id)).onboarding).toBeUndefined();
        expect((await asPortal((ctx) => portal.me(ctx))).onboarding).toEqual({ live: false, status: 'onboarding', mutationsRefused: false });
        const viaPortal = await asPortal((ctx) => portal.createPortalTicket(ctx, { type: 'incident', title: `Portal under none ${suffix}`, description: 'The printer on the second floor smokes', categoryId: null, areaOther: true, impactId: cls.impact, urgencyId: cls.urgency }));
        expect(viaPortal.id).toBeTruthy();
        expect((await as((ctx) => adminConfig.attention(ctx))).items.find((i) => i.key === 'tickets_on_onboarding_customers')).toBeUndefined();
      });
    });

    it("no covering contract: 'warn' (the default) creates the incident with the No covering contract flag, listed and counted apart from alert tickets; 'refuse' answers 422, naming the start date when the only live contract has not started; problems, integrations and maintenance are exempt", async () => {
      const t = await as((ctx) => createTicket(ctx, incident(g.noContract, 'Warn staff')));
      expect(await flagsOf(t.id)).toEqual({ noCoveringContract: true });
      const alert = await asIntegration((ctx) => createTicket(ctx, incident(g.noContract, 'Warn alert', { priorityId: null })));
      expect(await flagsOf(alert.id)).toEqual({ noCoveringContract: true });
      const problem = await as((ctx) => createTicket(ctx, { ...incident(g.noContract, 'Warn problem'), type: 'problem' }));
      expect((await flagsOf(problem.id)).noCoveringContract).toBeUndefined();
      const listed = await as((ctx) => listTickets(ctx, { page: 1, pageSize: 50, noCoveringContract: true } as never));
      expect(listed.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([t.id, alert.id]));
      expect(listed.items.map((i: { id: string }) => i.id)).not.toContain(problem.id);
      const attention = await as((ctx) => adminConfig.attention(ctx));
      const staffRow = attention.items.find((i) => i.key === 'tickets_without_contract');
      const alertRow = attention.items.find((i) => i.key === 'alert_tickets_without_contract');
      expect(staffRow?.to).toMatch(/^\/tickets\?statusCategory=new,open,pending&noCoveringContract=true&sourceId=/);
      expect(alertRow?.to).toMatch(/^\/tickets\?statusCategory=new,open,pending&noCoveringContract=true&sourceId=/);
      const staffDoor = await as((ctx) => listTickets(ctx, { page: 1, pageSize: 100, ...params(staffRow!.to) } as never));
      const alertDoor = await as((ctx) => listTickets(ctx, { page: 1, pageSize: 100, ...params(alertRow!.to) } as never));
      expect(staffRow!.count).toBe(staffDoor.total);
      expect(alertRow!.count).toBe(alertDoor.total);
      expect(staffDoor.items.map((i: { id: string }) => i.id)).toContain(t.id);
      expect(staffDoor.items.map((i: { id: string }) => i.id)).not.toContain(alert.id);
      expect(alertDoor.items.map((i: { id: string }) => i.id)).toContain(alert.id);
      const customersRow = attention.items.find((i) => i.key === 'customers_without_contract');
      expect(customersRow).toMatchObject({ tone: 'warn', to: '/customers/accounts?contract=none&onboarding=complete' });
      const customersDoor = await as((ctx) => customers.listCustomers(ctx, { page: 1, pageSize: 500, contract: 'none', onboarding: 'complete' } as never));
      expect(customersRow!.count).toBe(customersDoor.total);
      expect(customersDoor.items.map((c: { id: string }) => c.id)).toContain(g.noContract);
      expect(customersDoor.items.map((c: { id: string }) => c.id)).not.toContain(g.futureContract);
      expect(customersDoor.items.map((c: { id: string }) => c.id)).not.toContain(g.onboarding);

      await withSetting('enforcement.customer_contract_before_tickets', 'refuse', async () => {
        const plain = await refusal(as((ctx) => createTicket(ctx, incident(g.noContract, 'Refuse staff'))));
        expect(plain.message).toBe(`Guard no contract ${suffix} has no active contract; create one or relax the rule to raise tickets`);
        expect(plain.details).toMatchObject({ rule: 'enforcement.customer_contract_before_tickets', missing: ['an active contract'], fields: ['contract'] });
        const future = await refusal(as((ctx) => createTicket(ctx, incident(g.futureContract, 'Refuse future'))));
        expect(future.message).toBe(`Guard future contract ${suffix} has no active contract; its contract starts on ${addDays(today, 7)}`);
        expect(future.details).toMatchObject({ rule: 'enforcement.customer_contract_before_tickets', contractStartsOn: addDays(today, 7), customerId: g.futureContract });
        const exempt = await asIntegration((ctx) => createTicket(ctx, incident(g.noContract, 'Refuse alert', { priorityId: null })));
        expect(await flagsOf(exempt.id)).toEqual({ noCoveringContract: true });
        const pm = await as((ctx) => createTicket(ctx, { ...incident(g.noContract, 'Refuse PM'), type: 'request', raisedBy: 'pm' }));
        expect(await flagsOf(pm.id)).toEqual({ noCoveringContract: true });
        const change = await as((ctx) => createTicket(ctx, { ...incident(g.noContract, 'Refuse change'), type: 'change' }));
        expect((await flagsOf(change.id)).noCoveringContract).toBeUndefined();
        const preview = await as((ctx) => scopePreview(ctx, { customerId: g.futureContract, type: 'incident' }));
        expect(preview.customerLive).toBe(true);
        expect(preview.contractStartsOn).toBe(addDays(today, 7));
        expect(preview.guards.contract).toEqual({ value: 'refuse', outcome: 'refuse', startsOn: addDays(today, 7) });
        expect(preview.explanations).toEqual([`Guard future contract ${suffix} has no active contract; its contract starts on ${addDays(today, 7)}`]);
        expect((await as((ctx) => scopePreview(ctx, { customerId: g.futureContract, type: 'change' }))).explanations).toEqual([]);
      });
      await withSetting('enforcement.customer_contract_before_tickets', 'none', async () => {
        const t2 = await as((ctx) => createTicket(ctx, incident(g.noContract, 'None staff contract')));
        expect(await flagsOf(t2.id)).toEqual({});
        const items = (await as((ctx) => adminConfig.attention(ctx))).items.map((i) => i.key);
        expect(items).not.toContain('tickets_without_contract');
        expect(items).not.toContain('customers_without_contract');
      });
    });

    it('the contract rule reads the customer: a live customer with a contract in force is never flagged, whatever the service or site; the preview agrees', async () => {
      const { customer } = await startedCustomer(`Guard covered ${suffix}`);
      await as((ctx) => completeOnboarding(ctx, customer.id));
      const [site] = await withSystem((tx) => tx.select({ id: schema.sites.id }).from(schema.sites).where(eq(schema.sites.customerId, customer.id)).limit(1));
      const [contact] = await withSystem((tx) => tx.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.customerId, customer.id)).limit(1));
      sites[customer.id] = site!.id;
      contacts[customer.id] = contact!.id;
      // No service named, so the contract's service list does not cover the ticket: scope is chargeability, not the rule.
      const t = await as((ctx) => createTicket(ctx, incident(customer.id, 'Covered customer, uncovered service')));
      expect((await flagsOf(t.id)).noCoveringContract).toBeUndefined();
      const preview = await as((ctx) => scopePreview(ctx, { customerId: customer.id, siteId: site!.id, type: 'incident' }));
      expect(preview.guards.contract.outcome).toBe('ok');
      expect(preview.explanations).toEqual([]);
      await withSetting('enforcement.customer_contract_before_tickets', 'refuse', async () => {
        const ok = await as((ctx) => createTicket(ctx, incident(customer.id, 'Covered under refuse')));
        expect((await flagsOf(ok.id)).noCoveringContract).toBeUndefined();
      });
    });

    it('the two flags are the server\'s: a caller cannot add them on create nor erase them with a customFields patch, and the counter keeps the ticket', async () => {
      const t = await as((ctx) => createTicket(ctx, incident(g.noContract, 'Faked flags', { customFields: { onboarding: true, ref: 'A-1' } })));
      expect(await flagsOf(t.id)).toEqual({ noCoveringContract: true, ref: 'A-1' });
      await as((ctx) => updateTicket(ctx, t.id, { customFields: {} }));
      expect(await flagsOf(t.id)).toEqual({ noCoveringContract: true });
      await as((ctx) => updateTicket(ctx, t.id, { customFields: { noCoveringContract: false, onboarding: true, ref: 'B-2' } }));
      expect(await flagsOf(t.id)).toEqual({ noCoveringContract: true, ref: 'B-2' });
      const listed = await as((ctx) => listTickets(ctx, { page: 1, pageSize: 200, noCoveringContract: true } as never));
      expect(listed.items.map((i: { id: string }) => i.id)).toContain(t.id);
    });

    it('a ticket raised during setup leaves the Onboarding counter and its door when the customer goes live (the flag stays as history)', async () => {
      const { customer } = await startedCustomer(`Guard goes live ${suffix}`);
      const [site] = await withSystem((tx) => tx.select({ id: schema.sites.id }).from(schema.sites).where(eq(schema.sites.customerId, customer.id)).limit(1));
      const [contact] = await withSystem((tx) => tx.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.customerId, customer.id)).limit(1));
      sites[customer.id] = site!.id;
      contacts[customer.id] = contact!.id;
      const t = await as((ctx) => createTicket(ctx, incident(customer.id, 'Raised during setup')));
      expect((await flagsOf(t.id)).onboarding).toBe(true);
      const door = async () => (await as((ctx) => listTickets(ctx, { page: 1, pageSize: 200, onboarding: true } as never))).items.map((i: { id: string }) => i.id);
      expect(await door()).toContain(t.id);
      await as((ctx) => completeOnboarding(ctx, customer.id));
      expect(await door()).not.toContain(t.id);
      expect((await flagsOf(t.id)).onboarding).toBe(true);
      const row = (await as((ctx) => adminConfig.attention(ctx))).items.find((i) => i.key === 'tickets_on_onboarding_customers');
      const total = (await as((ctx) => listTickets(ctx, { page: 1, pageSize: 1, statusCategory: 'new,open,pending', onboarding: true } as never))).total;
      expect(row?.count ?? 0).toBe(total);
    });
  });

  // ---------------------------------------------------------------- review fixes: welcome, status, go-live list

  describe('status, welcome and go-live edges', () => {
    it('a portal user created with a password keeps it at go-live: the deferred welcome carries no temporary password', async () => {
      const { customer } = await startedCustomer(`Welcome keeps password ${suffix}`);
      const email = `chosen.${customer.id.slice(0, 8)}@example.test`;
      const created = await as((ctx) => createUser(ctx, { email, name: 'Chosen password', userType: 'customer', customerId: customer.id, password: 'Chosen@12345', roleIds: [{ roleId: ids.customerUserRole, customerId: customer.id }, { roleId: ids.customerApproverRole, customerId: customer.id }] }));
      createdUsers.push(created.user.id);
      expect(created.welcomeDeferred).toBe(true);
      const before = await withSystem(async (tx) => (await tx.select({ hash: schema.users.passwordHash }).from(schema.users).where(eq(schema.users.id, created.user.id)))[0]!.hash);
      const r = await as((ctx) => completeOnboarding(ctx, customer.id));
      expect(r.welcomed).toBe(1);
      expect(await outboxCount(email)).toBe(1);
      const after = await withSystem(async (tx) => (await tx.select({ hash: schema.users.passwordHash, changed: schema.users.passwordChangedAt }).from(schema.users).where(eq(schema.users.id, created.user.id)))[0]!);
      expect(after.hash).toBe(before);
      expect(after.changed).not.toBeNull();
      expect(await verifyPassword(after.hash!, 'Chosen@12345')).toBe(true);
      expect((await userRow(created.user.id)).preferences).not.toHaveProperty(WELCOME_PENDING);
    });

    it("the status of a customer that is not live is the setup's: an edit moves it between Onboarding and Prospect only; a live customer cannot be parked; 'skip' refuses Prospect", async () => {
      const { customer } = await startedCustomer(`Status lock ${suffix}`);
      const r = await refusal(as((ctx) => customers.updateCustomer(ctx, customer.id, { statusId: ids.status.active })));
      expect(r.message).toBe(`Status lock ${suffix} is still being set up; its status moves to Active at go-live`);
      expect(r.details).toMatchObject({ rule: 'onboarding', fields: ['statusId'] });
      expect((await as((ctx) => customers.updateCustomer(ctx, customer.id, { statusId: ids.status.prospect }))).statusKey).toBe('prospect');
      expect((await as((ctx) => customers.updateCustomer(ctx, customer.id, { statusId: ids.status.onboarding }))).statusKey).toBe('onboarding');
      await as((ctx) => completeOnboarding(ctx, customer.id));
      const parked = await refusal(as((ctx) => customers.updateCustomer(ctx, customer.id, { statusId: ids.status.prospect })));
      expect(parked.message).toBe(`Status lock ${suffix} is live; a live customer cannot be parked as a prospect`);
      expect((await as((ctx) => customers.updateCustomer(ctx, customer.id, { statusId: ids.status.suspended }))).statusKey).toBe('suspended');
      const skip = await refusal(as((ctx) => customers.createCustomer(ctx, { name: `Skip prospect ${suffix}`, onboarding: 'skip', statusId: ids.status.prospect })));
      expect(skip.details).toMatchObject({ rule: 'onboarding', fields: ['statusId'] });
    });

    it('a stamped prospect is not live: it reads as a prospect and goes live through the checks; Start onboarding moves a prospect to Onboarding (audited) and is refused on a live customer', async () => {
      const stamped = await startedCustomer(`Stamped prospect ${suffix}`);
      await withSystem((tx) => tx.update(schema.customers).set({ statusId: ids.status.prospect, onboardingCompletedAt: new Date() }).where(eq(schema.customers.id, stamped.customer.id)));
      const state = await as((ctx) => loadOnboarding(ctx, stamped.customer.id));
      expect(state).toMatchObject({ status: 'prospect', live: false });
      const live = await as((ctx) => completeOnboarding(ctx, stamped.customer.id));
      expect(live.statusMovedTo).toBe('active');
      expect((await as((ctx) => customers.getCustomer(ctx, stamped.customer.id))).live).toBe(true);

      const parked = await startedCustomer(`Start onboarding ${suffix}`, { statusId: ids.status.prospect });
      expect(await as((ctx) => startOnboarding(ctx, parked.customer.id))).toEqual({ started: true });
      expect((await customerRow(parked.customer.id)).statusId).toBe(ids.status.onboarding);
      expect((await as((ctx) => loadOnboarding(ctx, parked.customer.id))).status).toBe('onboarding');
      const audits = await withSystem((tx) => tx.select({ id: schema.auditLog.id }).from(schema.auditLog).where(and(eq(schema.auditLog.entityId, parked.customer.id), eq(schema.auditLog.action, 'onboarding.start'))));
      expect(audits).toHaveLength(1);
      expect(await as((ctx) => startOnboarding(ctx, parked.customer.id))).toEqual({ started: false });
      const refused = await refusal(as((ctx) => startOnboarding(ctx, stamped.customer.id)));
      expect(refused.message).toBe(`Stamped prospect ${suffix} is already live`);
    });

    it("go-live's first refusal lists the draft's own missing items with the rest, as the web gate does", async () => {
      const { customer } = await startedCustomer(`Draft items listed ${suffix}`, { gaps: ['contract', 'site'] });
      await as((ctx) => contracts.createContract(ctx, { customerId: customer.id, name: 'Bare proposal', status: 'draft', startDate: today, endDate: addDays(today, 364), slaPolicyId: ids.policy24x7 }));
      const r = await refusal(as((ctx) => completeOnboarding(ctx, customer.id)));
      const details = r.details as { allMissing: string[]; items: string[] };
      expect(details.allMissing).toEqual(expect.arrayContaining(['Active site', 'Covered services']));
      expect(details.items).not.toContain('contract');
    });
  });
});
