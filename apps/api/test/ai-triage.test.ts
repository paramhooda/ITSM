/**
 * Triage on arrival: the job classifies, recommends an owner and checks
 * duplicates for a new ticket; above the confidence threshold the category is
 * applied, below it proposed; machine-raised look-alikes are linked as
 * duplicates (alert storm); an accepted proposal is applied through the ticket
 * services; the job is idempotent and respects the feature switch; the
 * resolution-notes draft falls back without a provider. Run with the dev
 * environment sourced: npx vitest run test/ai-triage.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { createTicket } from '../src/modules/tickets/service';
import { timeline } from '../src/modules/tickets/activity';
import * as ai from '../src/modules/ai/service';
import * as sug from '../src/modules/ai/suggestions';
import { triageTicket, parseTriageSettings, DEFAULT_TRIAGE_SETTINGS } from '../src/modules/ai/triage';
import { CLASSIFY_SYSTEM } from '../src/modules/ai/prompt';
import type { AiProvider, ChatOptions, ChatResponse } from '../src/lib/ai';
import { relaxCreationRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore hook sits at the end of the file so it runs before the file's own afterAll closes the pool (after hooks run in reverse order).
let restoreCreationRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
});


const S = Math.random().toString(36).slice(2, 8);
const meta = { requestId: `test-triage-${S}`, ip: '127.0.0.1' };
let admin: Principal;
const ids = { customer: '', site: '', team: '', engineer: '', p3: '', monitoring: '', engineerSrc: '', backup: '', accessRequest: '' };
const created: string[] = [];
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, meta, fn);

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}
async function roleId(tx: Tx, key: string) {
  const [row] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, key)).limit(1);
  return row!.id;
}
const setSetting = (key: string, value: unknown) => withSystem((tx) => tx.insert(schema.systemSettings).values({ key, value, description: 'test' }).onConflictDoUpdate({ target: schema.systemSettings.key, set: { value } }));
const suggestionsFor = (ticketId: string) => withSystem((tx) => tx.select().from(schema.aiSuggestions).where(and(eq(schema.aiSuggestions.entityType, 'ticket'), eq(schema.aiSuggestions.entityId, ticketId))));
const json = (o: unknown): ChatResponse => ({ text: JSON.stringify(o), toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } });
/** The loaded catalog a backup incident classifies under (Backup & Recovery › Backup Incident). */
const BACKUP_CATALOG = 'backup_recovery__backup_incident';
/** A provider that is sure about backups and unsure about everything else. */
const fake = (confidence: number): AiProvider => ({
  name: 'fake',
  model: 'fake-1',
  chat: async (opts: ChatOptions) => (opts.system === CLASSIFY_SYSTEM ? json({ categoryKey: BACKUP_CATALOG, subcategoryKey: null, impactKey: 'medium', urgencyKey: 'medium', priorityKey: null, confidence, rationale: 'The description names a backup job' }) : json({ notes: 'The nightly backup job had stalled on a locked file; the job was restarted and completed, and the next run is being watched.' })),
});

const newTicket = (title: string, extra: Record<string, unknown> = {}) =>
  asAdmin(async (ctx) => {
    const t = await createTicket(ctx, { type: 'incident', customerId: ids.customer, siteId: ids.site, title, description: 'The nightly backup job failed with a locked file error.', priorityId: ids.p3, ...extra } as never);
    created.push(t.id);
    return t;
  });

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [a] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
    ids.p3 = await optionId(tx, 'ticket_priority', 'p3');
    ids.monitoring = await optionId(tx, 'ticket_source', 'monitoring');
    ids.engineerSrc = await optionId(tx, 'ticket_source', 'engineer');
    ids.backup = await optionId(tx, 'ticket_category', BACKUP_CATALOG);
    const [item] = await tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, 'access_request')).limit(1);
    ids.accessRequest = item?.id ?? '';
    const [c] = await tx.insert(schema.customers).values({ code: `TR${S.toUpperCase()}`, name: `Triage Customer ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customer = c!.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: c!.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.site = site!.id;
    const [eng] = await tx.insert(schema.users).values({ email: `tr-eng-${S}@example.test`, name: 'Triage Engineer', userType: 'msp', status: 'active' }).returning();
    ids.engineer = eng!.id;
    await tx.insert(schema.userRoles).values({ userId: eng!.id, roleId: await roleId(tx, 'engineer') });
    const [team] = await tx.insert(schema.teams).values({ key: `triage_${S}`, name: `Backup team ${S}`, teamType: 'general' }).returning();
    ids.team = team!.id;
    await tx.insert(schema.teamMembers).values({ teamId: team!.id, userId: eng!.id, isLead: true });
    invalidatePrincipal(a!.id);
    admin = (await loadPrincipal(a!.id))!;
  });
  await setSetting('ai.disabled_features', []);
  await setSetting('ai.triage.auto_apply_confidence', 85);
  await setSetting('ai.triage.storm_window_minutes', 30);
  await setSetting('ai.triage.storm_threshold', 3);
  await setSetting('ai.triage.storm_auto_link', true);
});

afterAll(async () => {
  ai.setProviderForTests(null);
  await setSetting('ai.disabled_features', []);
  await withSystem(async (tx) => {
    if (created.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, created));
    await tx.delete(schema.teams).where(eq(schema.teams.id, ids.team));
    await tx.delete(schema.users).where(eq(schema.users.id, ids.engineer));
    await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customer));
  });
  await closeDb();
});

describe('triage settings', () => {
  it('fail closed to the defaults and clamp the ranges', () => {
    expect(parseTriageSettings([])).toEqual(DEFAULT_TRIAGE_SETTINGS);
    const s = parseTriageSettings([
      { key: 'ai.triage.auto_apply_confidence', value: 10 },
      { key: 'ai.triage.storm_window_minutes', value: '9999' },
      { key: 'ai.triage.storm_threshold', value: 1 },
      { key: 'ai.triage.storm_auto_link', value: false },
    ]);
    expect(s).toEqual({ autoApplyConfidence: 50, stormWindowMinutes: 1440, stormThreshold: 2, stormAutoLink: false });
  });
});

describe('the heuristic on the loaded tree (no provider)', () => {
  const gather = (title: string, description: string, type = 'incident') => asAdmin((ctx) => sug.gatherClassification(ctx, { title, description, type }));

  it('finds a Microsoft 365 catalog from "Exchange" and the backup catalog with its leaf, from labels alone', async () => {
    const m365 = await gather(`Users cannot open their Exchange Online mailboxes ${S}`, 'Outlook shows the mailbox as disconnected since 09:00.');
    expect(m365.heuristic.categoryKey).toBe('microsoft_365__exchange_online_incident');
    expect(m365.heuristic.labels.root).toBe('Microsoft 365');
    expect(m365.heuristic.labels.path).toMatch(/^Microsoft 365 › Exchange Online Incident/);
    const backup = await gather(`Backup job failed on FS01 ${S}`, 'The nightly backup job failed with a locked file error.');
    expect(backup.heuristic.categoryKey).toBe(BACKUP_CATALOG);
    expect(backup.heuristic.subcategoryKey).toBeTruthy();
    expect(backup.heuristic.labels.subcategory).toBe('Backup Job Failure');
    expect(backup.heuristic.confidence).toBeGreaterThanOrEqual(50);
    // The per-catalog "Other" is the leaf only when no incident type scores: then it is flagged, capped at 60 and carries the review sentence; the word "other" alone never selects it.
    const other = await gather(`Other firewall problem ${S}`, 'Something else is wrong with the firewall, not sure what.');
    expect(other.heuristic.categoryKey).toBe('network__firewall_incident');
    expect(other.heuristic.labels.subcategory).toBe('Other');
    expect(other.heuristic.other).toBe(true);
    expect(other.heuristic.confidence).toBeLessThanOrEqual(sug.OTHER_CONFIDENCE_CAP);
    expect(other.heuristic.rationale).toContain('No incident type matched; review the classification.');
    // A scoring leaf always wins over Other, whatever the text says.
    const down = await gather(`Other: firewall down ${S}`, 'The firewall is down and unreachable.');
    expect(down.heuristic.labels.subcategory).toBe('Firewall Down');
    expect(down.heuristic.other).toBe(false);
    // Half of a leaf's distinctive words is a match ("send" reaches Email Send Issue from a title alone), capped so triage proposes rather than applies it.
    const send = await gather(`Exchange users cannot send mail since 9am ${S}`, '');
    expect(send.heuristic.categoryKey).toBe('microsoft_365__exchange_online_incident');
    expect(send.heuristic.labels.subcategory).toBe('Email Send Issue');
    expect(send.heuristic.other).toBe(false);
    expect(send.heuristic.confidence).toBeLessThanOrEqual(sug.PARTIAL_LEAF_CONFIDENCE_CAP);
  });

  it('prefers a leaf with a distinctive word over the catalog\'s generic leaf, which stands in only when nothing else matches', async () => {
    // "Access Issue" under Azure Identity & Access Incident repeats its parents' words: it must not beat Conditional Access Issue or Privileged Access Issue.
    const conditional = await gather(`Conditional access policy is blocking users from signing in to Azure ${S}`, '');
    expect(conditional.heuristic.labels.path).toBe('Azure Cloud › Azure Identity & Access Incident › Conditional Access Issue');
    const privileged = await gather(`Privileged access to the Azure subscription stopped working for the admins ${S}`, '');
    expect(privileged.heuristic.labels.path).toBe('Azure Cloud › Azure Identity & Access Incident › Privileged Access Issue');
    // With nothing more specific in the words, the generic leaf is proposed (a half match, capped so triage never applies it) rather than Other.
    const rack = await gather(`We need more rack space in the cage ${S}`, '');
    expect(rack.heuristic.labels.path).toBe('DC & Colocation › Rack & Space Incident › Rack Space Issue');
    expect(rack.heuristic.other).toBe(false);
    expect(rack.heuristic.confidence).toBeLessThanOrEqual(sug.PARTIAL_LEAF_CONFIDENCE_CAP);
  });

  it('never proposes the Legacy classification root or a category under it on an upgraded installation', async () => {
    // The upgrade's situation (seed/catalog/legacy.ts): a referenced legacy category, active and offered to every type, gathered under the `legacy` root.
    const built = await withSystem(async (tx) => {
      const [root] = await tx.insert(schema.configOptions).values({ type: 'ticket_service_area', key: 'legacy', label: 'Legacy classification', domain: 'general', sortOrder: 9990, isSystem: true, appliesTo: ['incident', 'problem'], metadata: { source: 'platform' } }).onConflictDoNothing().returning();
      const rootId = root?.id ?? (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_service_area'), eq(schema.configOptions.key, 'legacy'))))[0]!.id;
      await tx.update(schema.configOptions).set({ isActive: true }).where(eq(schema.configOptions.id, rootId));
      const [cat] = await tx.insert(schema.configOptions).values({ type: 'ticket_category', key: `legacy_widget_${S}`, label: 'Widget Outage', parentId: rootId, domain: 'noc', isSystem: true, appliesTo: [] }).returning();
      return { rootId, cat: cat!, createdRoot: !!root };
    });
    try {
      // Words that only the legacy category's label carries: without the exclusion it would win outright.
      const g = await gather(`Widget outage at the branch ${S}`, 'The widget is in outage since 08:00.');
      expect(g.options.roots.some((r) => r.key === 'legacy')).toBe(false);
      expect(g.options.categories.some((c) => c.key === built.cat.key)).toBe(false);
      expect(g.cats.some((c) => c.id === built.cat.id)).toBe(false);
      expect(g.heuristic.categoryKey).not.toBe(built.cat.key);
      expect(g.heuristic.labels.root).not.toBe('Legacy classification');
    } finally {
      await withSystem(async (tx) => {
        await tx.delete(schema.configOptions).where(eq(schema.configOptions.id, built.cat.id));
        if (built.createdRoot) await tx.delete(schema.configOptions).where(eq(schema.configOptions.id, built.rootId));
      });
    }
  });

  it('slices the options by ticket type: a change sees the activity subs, an incident the catalogs', async () => {
    const change = await gather(`Firewall rule change for the new VPN ${S}`, 'Add the partner subnet to the firewall policy.', 'change');
    expect(change.heuristic.categoryKey).toBe('network__firewall');
    expect(change.cats.every((c) => !c.appliesTo.length || c.appliesTo.includes('change'))).toBe(true);
    expect(change.cats.some((c) => c.key === 'network__firewall_incident')).toBe(false);
    expect(change.options.categories.find((c) => c.key === 'network__firewall')).toMatchObject({ root: 'Network' });
    const incident = await gather(`Firewall down at HQ ${S}`, 'The firewall is not reachable.', 'incident');
    expect(incident.heuristic.categoryKey).toBe('network__firewall_incident');
    expect(incident.heuristic.labels.subcategory).toBe('Firewall Down');
    expect(incident.cats.some((c) => c.key === 'network__firewall')).toBe(false);
    // Two-step: the model sees the roots and the categories of the slice and never a leaf.
    expect(incident.options.roots.length).toBeGreaterThanOrEqual(10);
    expect(incident.options.roots.some((r) => r.key === 'network')).toBe(true);
    expect(incident.options.roots.some((r) => r.key === 'legacy')).toBe(false);
    expect(incident.options.categories.length).toBeGreaterThanOrEqual(80);
    expect(incident.options.categories.every((c) => !('subcategories' in c))).toBe(true);
    expect(JSON.stringify(incident.options)).not.toContain('inc_0072');
    expect(change.options.categories.every((c) => !('subcategories' in c))).toBe(true);
  });
});

describe('the two-step classification with a provider', () => {
  const FIREWALL_CATALOG = 'network__firewall_incident';
  /** A provider that names a category only (as the prompt asks) with the given confidence, whatever the ticket says. */
  const categoryOnly = (categoryKey: string, confidence: number, subcategoryKey: string | null = null): AiProvider => ({
    name: 'fake',
    model: 'fake-1',
    chat: async () => json({ categoryKey, subcategoryKey, impactKey: 'medium', urgencyKey: 'medium', priorityKey: null, confidence, rationale: 'The ticket is about the firewall' }),
  });
  const classify = (title: string, description: string) => asAdmin((ctx) => sug.classifyDraft(ctx, { title, description, type: 'incident' }));

  it('chooses the leaf inside the model\'s category by label scoring', async () => {
    ai.setProviderForTests(categoryOnly(FIREWALL_CATALOG, 91));
    try {
      const r = await classify(`Firewall down at the branch ${S}`, 'The HQ firewall is down since 08:00, nothing passes.');
      expect(r.aiGenerated).toBe(true);
      expect(r.categoryKey).toBe(FIREWALL_CATALOG);
      expect(r.labels.subcategory).toBe('Firewall Down');
      expect(r.other).toBe(false);
      expect(r.confidence).toBe(91);
      expect(r.labels.path).toBe('Network › Firewall Incident › Firewall Down');
      expect(r.rationale).not.toContain('review the classification');
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('accepts a half-matched leaf inside the model\'s category and caps the confidence below the auto-apply default', async () => {
    ai.setProviderForTests(categoryOnly('microsoft_365__exchange_online_incident', 95));
    try {
      const r = await classify(`Exchange users cannot send mail since 9am ${S}`, '');
      expect(r.labels.path).toBe('Microsoft 365 › Exchange Online Incident › Email Send Issue');
      expect(r.other).toBe(false);
      expect(r.confidence).toBe(sug.PARTIAL_LEAF_CONFIDENCE_CAP);
      expect(r.rationale).not.toContain('review the classification');
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('proposes the catalog\'s Other only when no leaf matches, capped at 60 with the review sentence', async () => {
    ai.setProviderForTests(categoryOnly(FIREWALL_CATALOG, 95));
    try {
      const r = await classify(`Something odd ${S}`, 'Not sure what is going on, the appliance behaves strangely.');
      expect(r.categoryKey).toBe(FIREWALL_CATALOG);
      expect(r.labels.subcategory).toBe('Other');
      expect(r.other).toBe(true);
      expect(r.confidence).toBe(sug.OTHER_CONFIDENCE_CAP);
      expect(r.rationale).toBe('The ticket is about the firewall. No incident type matched; review the classification.');
      // Below the auto-apply threshold (at least 50, default 85), so triage proposes it and never applies it.
      expect(r.confidence).toBeLessThan(85);
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('honours a leaf the model names when it belongs to the category, and ignores one that does not', async () => {
    ai.setProviderForTests(categoryOnly(FIREWALL_CATALOG, 80, 'inc_0072'));
    try {
      const r = await classify(`Appliance trouble ${S}`, 'Nothing in the words points at a type.');
      expect(r.labels.subcategory).toBe('Firewall Down');
      expect(r.other).toBe(false);
    } finally {
      ai.setProviderForTests(null);
    }
    ai.setProviderForTests(categoryOnly(FIREWALL_CATALOG, 80, 'inc_0256'));
    try {
      const r = await classify(`Appliance trouble ${S}`, 'Nothing in the words points at a type.');
      // inc_0256 is a backup leaf, not a firewall one: label scoring decides, and nothing scores.
      expect(r.labels.subcategory).toBe('Other');
      expect(r.other).toBe(true);
    } finally {
      ai.setProviderForTests(null);
    }
  });
});

describe('triage on arrival', () => {
  it('applies a confident classification to a ticket that arrived without a category', async () => {
    ai.setProviderForTests(fake(92));
    try {
      const t = await newTicket(`Backup job failed on FS01 ${S}`, { sourceId: ids.engineerSrc });
      expect(t.categoryId).toBeNull();
      const out = await triageTicket(t.id);
      expect(out.skipped).toBeUndefined();
      expect(out.classification?.status).toBe('applied');
      expect(out.classification?.confidence).toBe(92);
      expect(out.classification?.applied).toContain('categoryId');
      const [row] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, priorityId: schema.tickets.priorityId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
      expect(row!.categoryId).toBe(ids.backup);
      expect(row!.priorityId).toBe(ids.p3); // never changed by triage
      const rows = await suggestionsFor(t.id);
      const cls = rows.find((r) => r.kind === 'classification')!;
      expect(cls.status).toBe('applied');
      expect(cls.payload.triage).toBe(true);
      expect(rows.some((r) => r.kind === 'assignment')).toBe(true);
      expect(rows.some((r) => r.kind === 'duplicates')).toBe(true);
      const tl = await asAdmin((ctx) => timeline(ctx, t.id));
      const act = tl.items.find((i) => i.kind === 'activity' && (i as { type?: string }).type === 'ai') as { summary?: string } | undefined;
      expect(act?.summary).toMatch(/^Grady triage: classified as Backup & Recovery › Backup Incident/);
      // Idempotent: a second run (a retried job) does nothing.
      expect((await triageTicket(t.id)).skipped).toBe('already triaged');
      expect((await suggestionsFor(t.id)).filter((r) => r.kind === 'classification')).toHaveLength(1);
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('never applies a catalog\'s Other, whatever the threshold, and stores no Other proposal on a ticket that already carries a type', async () => {
    // A provider sure about the firewall catalog for words no incident type carries: the leaf is Other at the cap of 60.
    const firewall: AiProvider = { name: 'fake', model: 'fake-1', chat: async () => json({ categoryKey: 'network__firewall_incident', subcategoryKey: null, impactKey: 'medium', urgencyKey: 'medium', priorityKey: null, confidence: 99, rationale: 'The appliance is the firewall' }) };
    ai.setProviderForTests(firewall);
    await setSetting('ai.triage.auto_apply_confidence', 50);
    try {
      const t = await newTicket(`Appliance behaves strangely ${S}`, { description: 'Not sure what is going on.', sourceId: ids.engineerSrc });
      const out = await triageTicket(t.id);
      expect(out.classification?.status).toBe('proposed');
      expect(out.classification?.confidence).toBe(sug.OTHER_CONFIDENCE_CAP);
      expect(out.classification?.labels.subcategory).toBe('Other');
      const [row] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
      expect(row!.categoryId).toBeNull();
      const cls = (await suggestionsFor(t.id)).find((r) => r.kind === 'classification')!;
      expect(cls.status).toBe('proposed');
      expect(cls.payload.other).toBe(true);
      // A ticket a person classified down to the incident type: the Other in the same catalog is nothing to review, so no classification proposal is stored.
      const rule = await withSystem(async (tx) => (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_subcategory'), eq(schema.configOptions.key, 'inc_0072'))).limit(1))[0]!.id);
      const cat = await withSystem(async (tx) => (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_category'), eq(schema.configOptions.key, 'network__firewall_incident'))).limit(1))[0]!.id);
      const classified = await newTicket(`Firewall problem at the branch ${S}`, { description: 'Something is off.', sourceId: ids.engineerSrc, categoryId: cat, subcategoryId: rule });
      const out2 = await triageTicket(classified.id);
      expect(out2.skipped).toBeUndefined();
      expect(out2.classification).toBeUndefined();
      expect((await suggestionsFor(classified.id)).some((r) => r.kind === 'classification')).toBe(false);
      const [kept] = await withSystem((tx) => tx.select({ subcategoryId: schema.tickets.subcategoryId }).from(schema.tickets).where(eq(schema.tickets.id, classified.id)));
      expect(kept!.subcategoryId).toBe(rule);
      const tl = await asAdmin((ctx) => timeline(ctx, classified.id));
      const act = tl.items.find((i) => i.kind === 'activity' && (i as { type?: string }).type === 'ai') as { summary?: string } | undefined;
      expect(act?.summary).toContain('classification kept');
    } finally {
      ai.setProviderForTests(null);
      await setSetting('ai.triage.auto_apply_confidence', DEFAULT_TRIAGE_SETTINGS.autoApplyConfidence);
    }
  });

  it('proposes instead of applying below the threshold, and accepting with apply carries it out', async () => {
    ai.setProviderForTests(fake(60));
    try {
      const t = await newTicket(`Backup job failed on FS02 ${S}`, { sourceId: ids.engineerSrc });
      const out = await triageTicket(t.id);
      expect(out.classification?.status).toBe('proposed');
      const [before] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
      expect(before!.categoryId).toBeNull();
      const cls = (await suggestionsFor(t.id)).find((r) => r.kind === 'classification')!;
      expect(cls.status).toBe('proposed');
      // Without apply the decision is only recorded (the Assist rail applies itself).
      const recorded = await asAdmin((ctx) => sug.decide(ctx, cls.id, 'accepted', null));
      expect(recorded.status).toBe('accepted');
      expect(recorded.changes).toEqual([]);
      // With apply the category lands on the ticket.
      await withSystem((tx) => tx.update(schema.aiSuggestions).set({ status: 'proposed' }).where(eq(schema.aiSuggestions.id, cls.id)));
      const applied = await asAdmin((ctx) => sug.decide(ctx, cls.id, 'accepted', null, { apply: true }));
      expect(applied.status).toBe('applied');
      expect(applied.changes).toContain('categoryId');
      const [after] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId }).from(schema.tickets).where(eq(schema.tickets.id, t.id)));
      expect(after!.categoryId).toBe(ids.backup);
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('keeps the area the requester chose and proposes the incident type under it, with or without a provider; the category is never replaced', async () => {
    const [root, portalSource, vpn] = await withSystem(async (tx) => [await optionId(tx, 'ticket_service_area', 'network'), await optionId(tx, 'ticket_source', 'portal'), await optionId(tx, 'ticket_category', 'network__vpn_incident')]);
    // A portal incident on the Network area alone (the form's Not sure), with words that name a Network catalog: the heuristic proposes inside the area.
    const t = await newTicket(`VPN tunnel keeps dropping ${S}`, { sourceId: portalSource, categoryId: root, description: 'The VPN disconnects every few minutes for everyone at the branch; reconnecting does not help.' });
    expect(t.categoryId).toBe(root);
    const out = await triageTicket(t.id);
    expect(out.classification?.status).toBe('proposed');
    const cls = (await suggestionsFor(t.id)).find((r) => r.kind === 'classification')!;
    const payload = cls.payload as { withinCategoryId?: string; source?: string; categoryId?: string | null; current?: { categoryId?: string | null } };
    expect(payload.withinCategoryId).toBe(root);
    expect(payload.source).toBe('requester');
    expect(payload.categoryId).toBe(vpn);
    expect(payload.current?.categoryId).toBe(root);
    const [row] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId, parent: schema.configOptions.parentId }).from(schema.tickets).innerJoin(schema.configOptions, eq(schema.configOptions.id, payload.categoryId!)).where(eq(schema.tickets.id, t.id)));
    expect(row!.categoryId).toBe(root); // the requester's choice stands; the proposal waits for a person
    expect(row!.parent).toBe(root); // the proposed catalog sits under it
    // A provider sure about a catalog outside the area is held to the subtree: its category is not among the candidates, so the proposal carries no category outside Network.
    ai.setProviderForTests(fake(95));
    try {
      const t2 = await newTicket(`Wireless keeps dropping in the warehouse ${S}`, { sourceId: portalSource, categoryId: root, description: 'The Wi-Fi drops every few minutes across the warehouse floor.' });
      await triageTicket(t2.id);
      const p2 = (await suggestionsFor(t2.id)).find((r) => r.kind === 'classification')!.payload as { withinCategoryId?: string; source?: string; categoryId?: string | null };
      expect(p2.withinCategoryId).toBe(root);
      expect(p2.source).toBe('requester');
      expect(p2.categoryId).not.toBe(ids.backup);
      if (p2.categoryId) {
        const [cat] = await withSystem((tx) => tx.select({ parentId: schema.configOptions.parentId }).from(schema.configOptions).where(eq(schema.configOptions.id, p2.categoryId!)));
        expect(cat!.parentId).toBe(root);
      }
      const [row2] = await withSystem((tx) => tx.select({ categoryId: schema.tickets.categoryId }).from(schema.tickets).where(eq(schema.tickets.id, t2.id)));
      expect(row2!.categoryId).toBe(root);
    } finally {
      ai.setProviderForTests(null);
    }
    // A ticket raised by staff on a category: the chip says the creator chose it.
    const t3 = await newTicket(`Firewall licence expiring ${S}`, { sourceId: ids.engineerSrc, categoryId: vpn, description: 'The VPN concentrator reports an expired licence.' });
    await triageTicket(t3.id);
    const p3 = (await suggestionsFor(t3.id)).find((r) => r.kind === 'classification')?.payload as { withinCategoryId?: string; source?: string } | undefined;
    if (p3) expect(p3).toMatchObject({ withinCategoryId: vpn, source: 'creator' });
  });

  it('skips classification for a request raised from a catalog item and proposes the owner within its team', async () => {
    if (!ids.accessRequest) throw new Error('the platform catalog item access_request is not seeded');
    const t = await asAdmin(async (ctx) => {
      const r = await createTicket(ctx, { type: 'request', customerId: ids.customer, siteId: ids.site, title: `Access to the finance share ${S}`, description: 'Please grant read access.', catalogItemId: ids.accessRequest, formData: { system: 'Finance share', accessLevel: 'read', justification: 'Month-end reporting' } } as never);
      created.push(r.id);
      return r;
    });
    expect(t.categoryId).not.toBeNull(); // the item classified it
    const out = await triageTicket(t.id);
    expect(out.skipped).toBeUndefined();
    expect(out.classification).toBeUndefined();
    expect((await suggestionsFor(t.id)).some((r) => r.kind === 'classification')).toBe(false);
    const [item] = await withSystem((tx) => tx.select({ teamId: schema.catalogItems.teamId }).from(schema.catalogItems).where(eq(schema.catalogItems.id, ids.accessRequest)));
    if (item?.teamId) {
      const [team] = await withSystem((tx) => tx.select({ name: schema.teams.name }).from(schema.teams).where(eq(schema.teams.id, item.teamId!)));
      expect(out.assignment?.teamName).toBe(team!.name);
    }
    const tl = await asAdmin((ctx) => timeline(ctx, t.id));
    const act = tl.items.find((i) => i.kind === 'activity' && (i as { type?: string }).type === 'ai') as { summary?: string } | undefined;
    expect(act?.summary).toMatch(/classification from the catalog item/);
  });

  it('links a monitoring ticket as a duplicate of the oldest look-alike during an alert storm', async () => {
    const first = await newTicket(`Interface Gi0/1 down on core-sw-01 ${S}`, { sourceId: ids.monitoring });
    await newTicket(`Interface Gi0/2 down on core-sw-01 ${S}`, { sourceId: ids.monitoring });
    const third = await newTicket(`Interface Gi0/3 down on core-sw-01 ${S}`, { sourceId: ids.monitoring });
    const out = await triageTicket(third.id);
    expect(out.duplicates?.likely).toBeGreaterThanOrEqual(2);
    expect(out.duplicates?.storm).toBe(true);
    expect(out.duplicates?.linkedTo).toBe(first.number);
    const links = await withSystem((tx) => tx.select().from(schema.ticketLinks).where(and(eq(schema.ticketLinks.sourceTicketId, third.id), eq(schema.ticketLinks.linkType, 'duplicate_of'))));
    expect(links).toHaveLength(1);
    expect(links[0]!.targetTicketId).toBe(first.id);
    const dup = (await suggestionsFor(third.id)).find((r) => r.kind === 'duplicates')!;
    expect(dup.status).toBe('applied');
    expect(dup.payload.storm).toBe(true);
    // An engineer-raised look-alike is only told about the duplicates.
    const fourth = await newTicket(`Interface Gi0/4 down on core-sw-01 ${S}`, { sourceId: ids.engineerSrc });
    const out4 = await triageTicket(fourth.id);
    expect(out4.duplicates?.linkedTo).toBeNull();
    expect(out4.duplicates?.likely).toBeGreaterThanOrEqual(2);
    expect((await suggestionsFor(fourth.id)).find((r) => r.kind === 'duplicates')!.status).toBe('proposed');
  });

  it('accepting a duplicate proposal with apply links the chosen ticket', async () => {
    const a = await newTicket(`VPN tunnel flapping to branch-7 ${S}`, { sourceId: ids.engineerSrc });
    const b = await newTicket(`VPN tunnel flapping to branch-7 again ${S}`, { sourceId: ids.engineerSrc });
    await triageTicket(b.id);
    const dup = (await suggestionsFor(b.id)).find((r) => r.kind === 'duplicates')!;
    expect(dup.status).toBe('proposed');
    const res = await asAdmin((ctx) => sug.decide(ctx, dup.id, 'accepted', null, { apply: true, targetTicketId: a.id }));
    expect(res.status).toBe('applied');
    expect(res.changes[0]).toBe(`duplicate_of:${a.number}`);
  });

  it('skips closed types and respects the feature switch', async () => {
    const change = await asAdmin(async (ctx) => {
      const t = await createTicket(ctx, { type: 'change', customerId: ids.customer, siteId: ids.site, title: `Firmware upgrade ${S}`, description: 'x' } as never);
      created.push(t.id);
      return t;
    });
    expect((await triageTicket(change.id)).skipped).toMatch(/not triaged/);
    await setSetting('ai.disabled_features', ['triage']);
    try {
      const t = await newTicket(`Printer offline ${S}`, { sourceId: ids.engineerSrc });
      expect((await triageTicket(t.id)).skipped).toMatch(/switched off/);
      expect(await suggestionsFor(t.id)).toHaveLength(0);
    } finally {
      await setSetting('ai.disabled_features', []);
    }
    await expect(triageTicket('00000000-0000-0000-0000-000000000001')).rejects.toThrow(/not found/);
  });

  it('drafts resolution notes from the work notes, with and without a provider', async () => {
    const t = await newTicket(`Backup job stalled ${S}`, { sourceId: ids.engineerSrc });
    const { addComment } = await import('../src/modules/tickets/activity');
    await asAdmin((ctx) => addComment(ctx, t.id, { kind: 'work_note', body: 'Restarted the backup job after clearing the locked file. Completed at 02:10.' }));
    const plain = await asAdmin((ctx) => sug.draftResolutionNotes(ctx, t.id));
    expect(plain.aiGenerated).toBe(false);
    expect(plain.notes).toContain('Restarted the backup job');
    ai.setProviderForTests(fake(90));
    try {
      const drafted = await asAdmin((ctx) => sug.draftResolutionNotes(ctx, t.id));
      expect(drafted.aiGenerated).toBe(true);
      expect(drafted.notes).toMatch(/backup job/);
    } finally {
      ai.setProviderForTests(null);
    }
    expect((await suggestionsFor(t.id)).filter((r) => r.kind === 'resolution_notes')).toHaveLength(2);
  });
});

afterAll(() => restoreCreationRules());
