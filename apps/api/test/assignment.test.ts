/**
 * Routing defaults and the assignment evaluator (DB-backed): the 38 seeded rules,
 * the overrides, the commercial-first `subcategoryIds` rule, the service-desk
 * fallback and its settings, the request-routing choice and the two strategies.
 * Run with the dev environment sourced:  npx vitest run test/assignment.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { createTicket } from '../src/modules/tickets/service';
import { evaluateAssignment, assignmentPreview } from '../src/modules/tickets/assignment';
import { createConfig, updateConfig } from '../src/modules/config/service';
import { seedDefaults } from '../src/seed/defaults';
import { ASSIGNMENT_RULE_SPECS, COMMERCIAL_FIRST_LEAF_KEYS, TEAMS_MAP, CATALOG_REPORT, seedAssignmentRules, assignmentRulesSeeded, ASSIGNMENT_RULES_ROOTS_STAMP } from '../src/seed/catalog';
import { hasStamp } from '../src/seed/catalog/stamps';
import { TEAM_SEEDS } from '../src/seed/options';
import { withSetting, relaxCreationRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore hook sits at the end of the file so it runs before the file's own afterAll closes the pool (after hooks run in reverse order).
let restoreCreationRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
});


const S = Math.random().toString(36).slice(2, 8);
const meta = { requestId: `test-assign-${S}`, ip: '127.0.0.1' };
let admin: Principal;
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, meta, fn);
const ids = { customer: '', site: '', alice: '', bob: '', rrTeam: '', rrRule: '', llRule: '', custRule: '', userRule: '', item: '', itemTeam: '', p3: '' };
const teams = new Map<string, string>();
const created: string[] = [];

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}
const team = (key: string) => {
  const id = teams.get(key);
  if (!id) throw new Error(`team ${key} missing (seed not applied?)`);
  return id;
};
const activities = (ticketId: string) => withSystem((tx) => tx.select({ summary: schema.ticketActivities.summary, type: schema.ticketActivities.activityType }).from(schema.ticketActivities).where(eq(schema.ticketActivities.ticketId, ticketId)));
const seededRules = () => withSystem((tx) => tx.select().from(schema.assignmentRules).where(inArray(schema.assignmentRules.name, ASSIGNMENT_RULE_SPECS.map((s) => s.name))).orderBy(schema.assignmentRules.sortOrder));

beforeAll(async () => {
  await withSystem((tx) => seedDefaults(tx));
  await withSystem(async (tx) => {
    const [a] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
    for (const t of await tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams)) teams.set(t.key, t.id);
    ids.p3 = await optionId(tx, 'ticket_priority', 'p3');
    const [c] = await tx.insert(schema.customers).values({ code: `AS${S.toUpperCase()}`, name: `Assignment Customer ${S}` }).returning();
    ids.customer = c!.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: c!.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.site = site!.id;
    const [al] = await tx.insert(schema.users).values({ email: `assign-alice-${S}@example.test`, name: `Alice Assign ${S}`, userType: 'msp', status: 'active' }).returning();
    const [bo] = await tx.insert(schema.users).values({ email: `assign-bob-${S}@example.test`, name: `Bob Assign ${S}`, userType: 'msp', status: 'active' }).returning();
    ids.alice = al!.id;
    ids.bob = bo!.id;
    const [rr] = await tx.insert(schema.teams).values({ key: `assign_rr_${S}`, name: `Rotation ${S}`, teamType: 'general' }).returning();
    ids.rrTeam = rr!.id;
    // Distinct membership times: the rotation walks the members in the order they joined (one transaction stamps both with the same now()).
    await tx.insert(schema.teamMembers).values([{ teamId: rr!.id, userId: al!.id, isLead: true, createdAt: new Date(Date.now() - 60_000) }, { teamId: rr!.id, userId: bo!.id, createdAt: new Date() }]);
    const [it] = await tx.insert(schema.teams).values({ key: `assign_item_${S}`, name: `Item fulfilment ${S}`, teamType: 'general' }).returning();
    ids.itemTeam = it!.id;
    const [item] = await tx.insert(schema.catalogItems).values({ key: `assign_item_${S}`, name: `Routed request ${S}`, teamId: it!.id, formSchema: [], isActive: true, portalVisible: true }).returning();
    ids.item = item!.id;
    invalidatePrincipal();
    admin = (await loadPrincipal(a!.id))!;
  });
});

afterAll(async () => {
  await withSystem(async (tx) => {
    await tx.delete(schema.assignmentRules).where(inArray(schema.assignmentRules.id, [ids.rrRule, ids.llRule, ids.custRule, ids.userRule].filter(Boolean)));
    if (created.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, created));
    if (ids.item) await tx.delete(schema.catalogItems).where(eq(schema.catalogItems.id, ids.item));
    await tx.delete(schema.teams).where(inArray(schema.teams.id, [ids.rrTeam, ids.itemTeam].filter(Boolean)));
    if (ids.customer) await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customer));
    await tx.delete(schema.users).where(inArray(schema.users.id, [ids.alice, ids.bob].filter(Boolean)));
  });
  await closeDb();
});

/** A ticket raised by the administrator without a team, so the evaluator decides. */
async function raise(input: Partial<Parameters<typeof createTicket>[1]> & { type: 'incident' | 'request' | 'problem' | 'change'; title: string }) {
  const t = await asAdmin((ctx) => createTicket(ctx, { customerId: ids.customer, siteId: ids.site, priorityId: ids.p3, ...input } as Parameters<typeof createTicket>[1]));
  created.push(t.id);
  return t;
}

describe('the seeded routing rules', () => {
  it('exist once with scope names after two seeds, in order, every one pointing at a seeded team', async () => {
    expect(await withSystem((tx) => assignmentRulesSeeded(tx))).toBe(true);
    const before = await seededRules();
    await withSystem((tx) => seedDefaults(tx));
    const rules = await seededRules();
    expect(rules.length).toBe(ASSIGNMENT_RULE_SPECS.length);
    expect(rules.length).toBe(before.length);
    expect(rules.map((r) => r.name)).toEqual(ASSIGNMENT_RULE_SPECS.map((s) => s.name));
    const keyOf = new Map([...teams].map(([k, v]) => [v, k]));
    expect(rules.map((r) => keyOf.get(r.teamId!))).toEqual(ASSIGNMENT_RULE_SPECS.map((s) => s.teamKey));
    expect(rules.every((r) => r.strategy === 'team' && r.isActive)).toBe(true);
    // 17 incident/problem rules, 21 change rules, 38 in all; names carry the scope, never the team.
    expect(ASSIGNMENT_RULE_SPECS.filter((s) => s.name.startsWith('Incidents · '))).toHaveLength(17);
    expect(ASSIGNMENT_RULE_SPECS.filter((s) => s.name.startsWith('Changes · '))).toHaveLength(21);
    expect(ASSIGNMENT_RULE_SPECS).toHaveLength(38);
    for (const s of ASSIGNMENT_RULE_SPECS) for (const t of TEAM_SEEDS) expect(s.name).not.toContain(t.name);
    // The overrides sort before their root rule; the commercial-first rule leads the change rules.
    const names = ASSIGNMENT_RULE_SPECS.map((s) => s.name);
    expect(names.indexOf('Incidents · Network › Firewall, VPN')).toBeLessThan(names.indexOf('Incidents · Network'));
    expect(names.indexOf('Incidents · Managed Hosting › Storage')).toBeLessThan(names.indexOf('Incidents · Managed Hosting'));
    expect(names.indexOf('Changes · Network › Firewall, IDS & DDoS')).toBeLessThan(names.indexOf('Changes · Network'));
    expect(names.indexOf('Changes · Commercial-first activities')).toBe(names.findIndex((n) => n.startsWith('Changes · ')));
    expect(names).toContain('Incidents · AMC & Field Service');
  });

  it('the commercial-first rule names the 28 leaves the report counts; the group map covers the 25 assignment groups with the Q6 amendment', () => {
    expect(COMMERCIAL_FIRST_LEAF_KEYS).toHaveLength(CATALOG_REPORT.counts.change.commercialFirst);
    const rule = ASSIGNMENT_RULE_SPECS.find((s) => s.name === 'Changes · Commercial-first activities')!;
    expect(rule.conditions.subcategoryKeys).toEqual(COMMERCIAL_FIRST_LEAF_KEYS);
    expect(rule.teamKey).toBe('service_desk');
    expect(Object.keys(TEAMS_MAP.groups).sort()).toEqual(Object.keys(CATALOG_REPORT.counts.request.assignmentGroups).sort());
    expect(new Set(Object.values(TEAMS_MAP.groups)).size).toBe(13);
    expect(TEAMS_MAP.groups['Cloud Licensing / Account Operations Team']).toBe('service_desk');
    expect(TEAMS_MAP.groups['Monitoring / NOC Team']).toBe('noc');
    expect(TEAMS_MAP.groups['Network Operations Team']).toBe('network');
    const seeded = new Set(TEAM_SEEDS.map((t) => t.key));
    for (const k of Object.values(TEAMS_MAP.groups)) expect(seeded.has(k)).toBe(true);
  });

  it('routes an incident on Network › Firewall Incident to the firewall team and one on Network › Switch Incident to the Network Team', async () => {
    const fw = await raise({ type: 'incident', title: `Firewall down ${S}`, categoryId: await withSystem((tx) => optionId(tx, 'ticket_category', 'network__firewall_incident')) });
    expect(fw.assignedTeamId).toBe(team('network_security'));
    expect((await activities(fw.id)).some((a) => a.type === 'assignment' && a.summary.includes('rule "Incidents · Network › Firewall, VPN"'))).toBe(true);
    const sw = await raise({ type: 'incident', title: `Switch flapping ${S}`, categoryId: await withSystem((tx) => optionId(tx, 'ticket_category', 'network__switch_incident')) });
    expect(sw.assignedTeamId).toBe(team('network'));
    // Managed Hosting › Storage goes to Storage, Backup & DR; the rest of Managed Hosting to Server & Virtualization; a problem follows the incident rules.
    const st = await raise({ type: 'incident', title: `Array degraded ${S}`, categoryId: await withSystem((tx) => optionId(tx, 'ticket_category', 'managed_hosting__storage_incident')) });
    expect(st.assignedTeamId).toBe(team('storage'));
    const pb = await raise({ type: 'problem', title: `Recurring VPN drops ${S}`, categoryId: await withSystem((tx) => optionId(tx, 'ticket_category', 'network__vpn_incident')) });
    expect(pb.assignedTeamId).toBe(team('network_security'));
  });

  it('routes a root-only incident (the portal\'s Not sure) by the root rule, to the team a catalog with no override gets, and the preview agrees; the root rules name their root', async () => {
    const root = await withSystem((tx) => optionId(tx, 'ticket_service_area', 'network'));
    const rules = await seededRules();
    // Every root rule carries its root first in categoryIds; an override names catalogs alone.
    const idsOf = (name: string) => ((rules.find((r) => r.name === name)!.conditions as { categoryIds: string[] }).categoryIds);
    expect(idsOf('Incidents · Network')[0]).toBe(root);
    expect(idsOf('Changes · Network')[0]).toBe(root);
    expect(idsOf('Incidents · Network › Firewall, VPN')).not.toContain(root);
    for (const spec of ASSIGNMENT_RULE_SPECS) if (spec.conditions.rootKey) expect(idsOf(spec.name)).toHaveLength((spec.conditions.categoryKeys?.length ?? 0) + 1);
    const only = await raise({ type: 'incident', title: `Network trouble, area only ${S}`, categoryId: root });
    expect(only.assignedTeamId).toBe(team('network'));
    expect((await activities(only.id)).some((a) => a.type === 'assignment' && a.summary.includes('rule "Incidents · Network"'))).toBe(true);
    const sw = await raise({ type: 'incident', title: `Switch rebooting ${S}`, categoryId: await withSystem((tx) => optionId(tx, 'ticket_category', 'network__switch_incident')) });
    expect(sw.assignedTeamId).toBe(only.assignedTeamId);
    const preview = await withSystem((tx) => assignmentPreview(tx, { ticketType: 'incident', customerId: ids.customer, categoryId: root }));
    expect(preview).toMatchObject({ teamId: team('network'), teamName: 'Network Team', source: 'rule', ruleName: 'Incidents · Network' });
  });

  it('the assignment_rules_v2 upgrade adds the root to a seeded root rule still on its seeded catalogs and leaves a re-scoped rule alone', async () => {
    const root = await withSystem((tx) => optionId(tx, 'ticket_service_area', 'network'));
    const rules = await seededRules();
    const network = rules.find((r) => r.name === 'Incidents · Network')!;
    const hosting = rules.find((r) => r.name === 'Incidents · Managed Hosting')!;
    const original = { network: network.conditions, hosting: hosting.conditions };
    const strip = (c: unknown, n: number) => ({ ...(c as Record<string, unknown>), categoryIds: ((c as { categoryIds: string[] }).categoryIds).slice(n) });
    try {
      await withSystem(async (tx) => {
        // The Network rule as v1 seeded it (catalogs alone); the Managed Hosting rule re-scoped by an administrator (the root and its first catalog gone).
        await tx.update(schema.assignmentRules).set({ conditions: strip(original.network, 1) }).where(eq(schema.assignmentRules.id, network.id));
        await tx.update(schema.assignmentRules).set({ conditions: strip(original.hosting, 2) }).where(eq(schema.assignmentRules.id, hosting.id));
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, ASSIGNMENT_RULES_ROOTS_STAMP));
      });
      expect(await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'incident', customerId: ids.customer, categoryId: root }))).toMatchObject({ source: 'fallback' });
      await withSystem((tx) => seedDefaults(tx));
      const after = await seededRules();
      expect((after.find((r) => r.id === network.id)!.conditions as { categoryIds: string[] }).categoryIds).toEqual((original.network as { categoryIds: string[] }).categoryIds);
      expect(after.find((r) => r.id === hosting.id)!.conditions).toEqual(strip(original.hosting, 2));
      expect(await withSystem((tx) => hasStamp(tx, ASSIGNMENT_RULES_ROOTS_STAMP))).toBe(true);
      const [stamp] = await withSystem((tx) => tx.select({ detail: schema.seedStamps.detail }).from(schema.seedStamps).where(eq(schema.seedStamps.name, ASSIGNMENT_RULES_ROOTS_STAMP)));
      expect(stamp!.detail).toEqual({ updated: 1 });
      expect(await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'incident', customerId: ids.customer, categoryId: root }))).toMatchObject({ source: 'rule', ruleName: 'Incidents · Network' });
      // Stamped: a further seed changes nothing, so the re-scoped rule stays as the administrator left it.
      await withSystem((tx) => seedDefaults(tx));
      expect((await seededRules()).find((r) => r.id === hosting.id)!.conditions).toEqual(strip(original.hosting, 2));
    } finally {
      await withSystem((tx) => tx.update(schema.assignmentRules).set({ conditions: original.hosting }).where(eq(schema.assignmentRules.id, hosting.id)));
    }
  });

  it('routes a change on Server › OS Administration to Server & Virtualization and a licence activation to the Service Desk through subcategoryIds', async () => {
    const os = await raise({ type: 'change', title: `Patch cycle ${S}`, categoryId: await withSystem((tx) => optionId(tx, 'ticket_category', 'server__os_administration')) });
    expect(os.assignedTeamId).toBe(team('infra'));
    // The firewall licence activation sits under Network › Firewall, whose override would send it to the firewall team: the commercial-first rule leads.
    const [leaf] = await withSystem((tx) => tx.select({ id: schema.configOptions.id, parentId: schema.configOptions.parentId, label: schema.configOptions.label }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_subcategory'), eq(schema.configOptions.key, 'chg_0045'))).limit(1));
    expect(leaf!.label).toBe('Activate or Update Licence');
    const lic = await raise({ type: 'change', title: `Firewall licence ${S}`, categoryId: leaf!.parentId!, subcategoryId: leaf!.id });
    expect(lic.assignedTeamId).toBe(team('service_desk'));
    expect((await activities(lic.id)).some((a) => a.summary.includes('rule "Changes · Commercial-first activities"'))).toBe(true);
    // The same category without the commercial leaf goes to the firewall team.
    const fw = await raise({ type: 'change', title: `Firewall rule ${S}`, categoryId: leaf!.parentId! });
    expect(fw.assignedTeamId).toBe(team('network_security'));
  });
});

describe('the service-desk fallback', () => {
  it('lands an incident with no match and no service team on the Service Desk with source fallback; a problem stays unassigned', async () => {
    const r = await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'incident', customerId: ids.customer }));
    expect(r).toMatchObject({ teamId: team('service_desk'), userId: null, ruleId: null, source: 'fallback' });
    const inc = await raise({ type: 'incident', title: `Unclassified ${S}` });
    expect(inc.assignedTeamId).toBe(team('service_desk'));
    expect((await activities(inc.id)).some((a) => a.type === 'assignment' && a.summary.includes('fallback'))).toBe(true);
    const req = await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'request', customerId: ids.customer }));
    expect(req.source).toBe('fallback');
    const pb = await raise({ type: 'problem', title: `Unclassified problem ${S}` });
    expect(pb.assignedTeamId).toBeNull();
    expect((await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'change', customerId: ids.customer }))).source).toBe('none');
  });

  it('follows the settings: an empty team key disables it, the type list widens it, an unknown key leaves the ticket unassigned', async () => {
    await withSetting('tickets.fallback_team_key', '', async () => {
      const inc = await raise({ type: 'incident', title: `No fallback ${S}` });
      expect(inc.assignedTeamId).toBeNull();
      expect((await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'incident', customerId: ids.customer }))).source).toBe('none');
    });
    await withSetting('tickets.fallback_ticket_types', ['incident', 'request', 'problem'], async () => {
      const pb = await raise({ type: 'problem', title: `Problem swept ${S}` });
      expect(pb.assignedTeamId).toBe(team('service_desk'));
    });
    await withSetting('tickets.fallback_team_key', 'noc', async () => {
      expect((await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'incident', customerId: ids.customer }))).teamId).toBe(team('noc'));
    });
    await withSetting('tickets.fallback_team_key', `nobody_${S}`, async () => {
      expect((await withSystem((tx) => evaluateAssignment(tx, { ticketType: 'incident', customerId: ids.customer }))).source).toBe('none');
    });
  });

  it('a renamed rule is not re-created by the next seed', async () => {
    const [rule] = await withSystem((tx) => tx.select().from(schema.assignmentRules).where(eq(schema.assignmentRules.name, 'Incidents · Database')).limit(1));
    expect(rule).toBeDefined();
    const total = (await withSystem((tx) => tx.select({ id: schema.assignmentRules.id }).from(schema.assignmentRules))).length;
    await withSystem((tx) => tx.update(schema.assignmentRules).set({ name: `Incidents · Database (renamed ${S})` }).where(eq(schema.assignmentRules.id, rule!.id)));
    try {
      expect(await withSystem((tx) => seedAssignmentRules(tx))).toMatchObject({ applied: false });
      await withSystem((tx) => seedDefaults(tx));
      expect((await withSystem((tx) => tx.select({ id: schema.assignmentRules.id }).from(schema.assignmentRules))).length).toBe(total);
      expect(await withSystem((tx) => tx.select().from(schema.assignmentRules).where(eq(schema.assignmentRules.name, 'Incidents · Database')))).toEqual([]);
    } finally {
      await withSystem((tx) => tx.update(schema.assignmentRules).set({ name: 'Incidents · Database' }).where(eq(schema.assignmentRules.id, rule!.id)));
    }
  });
});

describe('request routing and the strategies', () => {
  it("item_team_first (the default) applies the item's team; rules_first lets a customer-scoped rule beat it and keeps the item's team over the fallback", async () => {
    const [rule] = await withSystem((tx) => tx.insert(schema.assignmentRules).values({ name: `Customer ${S} requests`, sortOrder: -100, conditions: { ticketTypes: ['request'], customerIds: [ids.customer] }, teamId: ids.rrTeam, strategy: 'team', isActive: true }).returning());
    ids.custRule = rule!.id;
    const byItem = await raise({ type: 'request', title: `Item first ${S}`, catalogItemId: ids.item, formData: { details: 'routing test' } });
    expect(byItem.assignedTeamId).toBe(ids.itemTeam);
    await withSetting('tickets.request_routing', 'rules_first', async () => {
      const byRule = await raise({ type: 'request', title: `Rules first ${S}`, catalogItemId: ids.item, formData: { details: 'routing test' } });
      expect(byRule.assignedTeamId).toBe(ids.rrTeam);
      expect((await activities(byRule.id)).some((a) => a.summary.includes(`rule "Customer ${S} requests"`))).toBe(true);
      // With the rule off, no rule matches: the item's team applies, not the fallback.
      await withSystem((tx) => tx.update(schema.assignmentRules).set({ isActive: false }).where(eq(schema.assignmentRules.id, rule!.id)));
      const noRule = await raise({ type: 'request', title: `Rules first, none match ${S}`, catalogItemId: ids.item, formData: { details: 'routing test' } });
      expect(noRule.assignedTeamId).toBe(ids.itemTeam);
    });
  });

  it('round_robin cycles the members by the most recently created ticket; least_loaded ignores resolved and closed tickets', async () => {
    const [rr] = await withSystem((tx) => tx.insert(schema.assignmentRules).values({ name: `Customer ${S} rotation`, sortOrder: -90, conditions: { ticketTypes: ['incident'], customerIds: [ids.customer] }, teamId: ids.rrTeam, strategy: 'round_robin', isActive: true }).returning());
    ids.rrRule = rr!.id;
    const a = await raise({ type: 'incident', title: `Rotation 1 ${S}` });
    const b = await raise({ type: 'incident', title: `Rotation 2 ${S}` });
    const c = await raise({ type: 'incident', title: `Rotation 3 ${S}` });
    expect([a.assigneeId, b.assigneeId, c.assigneeId]).toEqual([ids.alice, ids.bob, ids.alice]);
    expect(a.assignedTeamId).toBe(ids.rrTeam);
    // Least loaded: Alice holds two open tickets, Bob one; closing Alice's two leaves Bob the busier one, so the next ticket goes to Alice.
    await withSystem((tx) => tx.update(schema.assignmentRules).set({ strategy: 'least_loaded' }).where(eq(schema.assignmentRules.id, rr!.id)));
    const d = await raise({ type: 'incident', title: `Load 1 ${S}` });
    expect(d.assigneeId).toBe(ids.bob);
    const closed = await withSystem((tx) => optionId(tx, 'ticket_status', 'closed'));
    await withSystem((tx) => tx.update(schema.tickets).set({ statusId: closed }).where(inArray(schema.tickets.id, [a.id, c.id])));
    const e = await raise({ type: 'incident', title: `Load 2 ${S}` });
    expect(e.assigneeId).toBe(ids.alice);
  });

  it('a rule that assigns to a specific engineer saves through the configuration API and routes to that engineer; without the engineer it is refused', async () => {
    const rule = (await asAdmin((ctx) => createConfig(ctx, 'assignment-rules', { name: `Customer ${S} named engineer`, sortOrder: -95, conditions: { ticketTypes: ['request'], customerIds: [ids.customer] }, teamId: ids.rrTeam, strategy: 'user', userId: ids.bob, isActive: true }))) as unknown as { id: string; strategy: string };
    ids.userRule = rule.id;
    expect(rule.strategy).toBe('user');
    await expect(asAdmin((ctx) => createConfig(ctx, 'assignment-rules', { name: `Customer ${S} nobody`, conditions: { customerIds: [ids.customer] }, teamId: ids.rrTeam, strategy: 'user', isActive: false }))).rejects.toThrow(/userId/);
    await expect(asAdmin((ctx) => updateConfig(ctx, 'assignment-rules', rule.id, { userId: null }))).rejects.toThrow(/userId/);
    await expect(asAdmin((ctx) => createConfig(ctx, 'assignment-rules', { name: `Customer ${S} odd`, conditions: {}, teamId: ids.rrTeam, strategy: 'random', isActive: false }))).rejects.toThrow(/strategy must be one of/);
    const t = await raise({ type: 'request', title: `Named engineer ${S}` });
    expect(t.assigneeId).toBe(ids.bob);
    expect(t.assignedTeamId).toBe(ids.rrTeam);
  });
});

afterAll(() => restoreCreationRules());
