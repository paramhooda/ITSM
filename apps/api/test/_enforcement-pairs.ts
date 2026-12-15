import { eq, and, inArray } from 'drizzle-orm';
import type { EnforcementKey } from '@itsm/shared';
import { withSystem, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { config } from '../src/config';
import { createTicket } from '../src/modules/tickets/service';
import type { CreateTicketInput } from '../src/modules/tickets/schemas';

/**
 * The refusal / relaxed pair of every shipped `enforcement.*` key, read by the guard
 * (`enforcement-registry.test.ts`, part 3): `refuse()` must throw the rule's
 * `ValidationError` with `details.rule === key` and `details.missing` equal to
 * `expectMissing`; the same call under `withSetting(key, relaxed)` must resolve. A
 * companion key (the description minimum) registers its pair through its rule. A
 * shipped key without a pair fails the guard with "no refusal/relaxed pair
 * registered for <key>", so a rule cannot ship without its two tests. Later commits
 * add their pairs here beside the fixture they need.
 */

export interface EnforcementPair {
  /** The call the rule refuses under its default (or under `under`). */
  refuse(): Promise<unknown>;
  /** The same call, run by the guard under `withSetting(key, relaxed)`; must resolve. */
  relaxed(): Promise<unknown>;
  /** `details.missing` of the refusal, in the rule's field order. */
  expectMissing: string[];
  /** The value to run `refuse()` under when the default is not the refusing value (an enum shipped at a middle value). */
  under?: unknown;
}

export interface PairFixture {
  suffix: string;
  admin: Principal;
  customerId: string;
  siteId: string;
  /** A general-domain service and a security-domain one (the derived domain decides the severity rule). */
  serviceId: string;
  socServiceId: string;
  contactId: string;
  firewallCategory: string;
  firewallLeaf: string;
  networkRoot: string;
  /** A classification of the security domain (the severity rule reads the derived domain). */
  socCategory: string;
  p1: string;
  impactHigh: string;
  urgencyHigh: string;
  severityHigh: string;
  createdTicketIds: string[];
}

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}

/** A customer with a site, a primary contact, a general service and a SOC service, plus the admin principal. */
export async function createPairFixture(suffix: string): Promise<PairFixture> {
  const fx = await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, config.ADMIN_EMAIL.toLowerCase())).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    const [customer] = await tx.insert(schema.customers).values({ code: `EN${suffix}`.toUpperCase(), name: `Enforcement Customer ${suffix}`, timezone: 'Asia/Kolkata' }).returning();
    const [site] = await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    const [service] = await tx.insert(schema.services).values({ key: `enf_svc_${suffix}`, name: `Enforcement Service ${suffix}`, domain: 'general' }).returning();
    const [soc] = await tx.insert(schema.services).values({ key: `enf_soc_${suffix}`, name: `Enforcement SOC Service ${suffix}`, domain: 'soc' }).returning();
    const [contact] = await tx.insert(schema.contacts).values({ customerId: customer.id, name: `Primary Contact ${suffix}`, email: `primary.${suffix}@example.test`, isPrimary: true }).returning();
    const [severity] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'security_severity'), eq(schema.configOptions.isActive, true))).limit(1);
    if (!severity) throw new Error('no security_severity option (seed not applied?)');
    return {
      suffix,
      adminId: adminUser.id,
      customerId: customer.id,
      siteId: site.id,
      serviceId: service.id,
      socServiceId: soc.id,
      contactId: contact.id,
      firewallCategory: await optionId(tx, 'ticket_category', 'network__firewall_incident'),
      firewallLeaf: await optionId(tx, 'ticket_subcategory', 'inc_0072'),
      networkRoot: await optionId(tx, 'ticket_service_area', 'network'),
      socCategory: await optionId(tx, 'ticket_category', 'security_soc__endpoint_security_incident'),
      p1: await optionId(tx, 'ticket_priority', 'p1'),
      impactHigh: await optionId(tx, 'ticket_impact', 'high'),
      urgencyHigh: await optionId(tx, 'ticket_urgency', 'high'),
      severityHigh: severity.id,
    };
  });
  invalidatePrincipal(fx.adminId);
  const admin = await loadPrincipal(fx.adminId);
  if (!admin) throw new Error('could not load the admin principal');
  const { adminId: _adminId, ...rest } = fx;
  return { ...rest, admin, createdTicketIds: [] };
}

export async function dropPairFixture(fx: PairFixture) {
  await withSystem(async (tx) => {
    if (fx.createdTicketIds.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, fx.createdTicketIds));
    await tx.delete(schema.customers).where(eq(schema.customers.id, fx.customerId));
    await tx.delete(schema.services).where(inArray(schema.services.id, [fx.serviceId, fx.socServiceId]));
  });
}

/** A staff incident that satisfies every creation rule; each pair removes one thing. */
export function completeIncident(fx: PairFixture, title: string): CreateTicketInput {
  return {
    type: 'incident',
    customerId: fx.customerId,
    siteId: fx.siteId,
    serviceId: fx.serviceId,
    title: `${title} ${fx.suffix}`,
    description: 'The core switch stopped forwarding traffic at 09:12; the site is offline.',
    categoryId: fx.firewallCategory,
    subcategoryId: fx.firewallLeaf,
    impactId: fx.impactHigh,
    urgencyId: fx.urgencyHigh,
    requesterContactId: fx.contactId,
  };
}

export function pairsFor(fx: PairFixture): Partial<Record<EnforcementKey, EnforcementPair>> {
  const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(fx.admin, { requestId: `enforcement-pairs-${fx.suffix}` }, fn);
  const create = async (input: CreateTicketInput) => {
    const t = await asAdmin((ctx) => createTicket(ctx, input));
    fx.createdTicketIds.push(t.id);
    return t;
  };
  const pair = (gap: Partial<CreateTicketInput>, expectMissing: string[], under?: unknown): EnforcementPair => ({
    refuse: () => create({ ...completeIncident(fx, 'Pair refuse'), ...gap }),
    relaxed: () => create({ ...completeIncident(fx, 'Pair relaxed'), ...gap }),
    expectMissing,
    ...(under !== undefined ? { under } : {}),
  });
  return {
    // 1. No classification at all (the area alone is tested in tickets.test.ts: a root never counts).
    'enforcement.ticket_classification_required': pair({ categoryId: null, subcategoryId: null }, ['classification']),
    // 2. An explicit priority does not stand in for the matrix on an incident.
    'enforcement.ticket_impact_urgency_required': pair({ impactId: null, urgencyId: null, priorityId: fx.p1 }, ['impact', 'urgency']),
    // 3. Neither a contact nor a portal user.
    'enforcement.ticket_requester_required': pair({ requesterContactId: null, requesterUserId: null }, ['a requester']),
    // 4. An empty description.
    'enforcement.ticket_description_required': pair({ description: '' }, ['a description']),
    // 5. A security-domain classification with no severity (a general classification on a SOC service is the tickets.test.ts case).
    'enforcement.security_severity_required': pair({ categoryId: fx.socCategory, subcategoryId: null, securitySeverityId: null }, ['security severity']),
    // 62. The companion: five characters fail the shipped minimum of ten and pass once the minimum is relaxed to 0 (the rule itself still asks for a character).
    'enforcement.ticket_description_min_chars': pair({ description: 'short' }, ['a description']),
  };
}
