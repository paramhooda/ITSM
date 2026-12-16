/**
 * Customer data isolation in the assistant (DB-backed). Run with the dev environment sourced:
 *   npx vitest run test/ai-isolation.test.ts
 *
 * Two organisations, Alpha and Beta, with deliberately look-alike data. Every tool
 * a portal user can reach is called as Alpha's user with inputs that ask for Beta,
 * and must come back with Alpha's data only. The tenant fence is then tested on
 * its own and against a principal whose scope is deliberately wrong, to prove it
 * holds even if an upstream check were broken. Finally the prompt and the stored
 * conversations are checked for the same guarantees.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import { withSystem, closeDb, schema } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { AppError, ForbiddenError } from '../src/core/errors';
import { sql } from 'drizzle-orm';
import { resolutionCompliance } from '../src/modules/sla/compliance';
import { complianceOverview } from '../src/modules/sla/policies';
import { createTicket, resolveTicket } from '../src/modules/tickets/service';
import * as kb from '../src/modules/knowledge/service';
import { systemText, type AiProvider, type ChatOptions, type ChatResponse } from '../src/lib/ai';
import { z } from 'zod';
import { availableTools, toolByName, ALL_TOOLS, type AiTool } from '../src/modules/ai/tools';
import { buildSystemPrompt, describeScope } from '../src/modules/ai/prompt';
import { fenceToolResult, belongsElsewhere, fenceAnswer, collectSeen, ANSWER_FENCE_NOTE } from '../src/modules/ai/fence';
import * as ai from '../src/modules/ai/service';
import * as briefings from '../src/modules/briefings/service';
import { relaxCreationRules, relaxStateRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore hook sits at the end of the file so it runs before the file's own afterAll closes the pool (after hooks run in reverse order).
let restoreCreationRules: () => Promise<void> = async () => undefined;
// The per-state rules (commit 4) as well: the fixtures resolve and close bare tickets; state-rules.test.ts and the guard test them.
let restoreStateRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
  restoreStateRules = await relaxStateRules();
});


const S = Math.random().toString(36).slice(2, 8);
const meta = { requestId: `test-ai-iso-${S}`, ip: '127.0.0.1' };
const ALPHA = `Alpha Isolation ${S}`;
const BETA = `Beta Isolation ${S}`;
const ALPHA_CODE = `ISA${S.toUpperCase()}`;
const BETA_CODE = `ISB${S.toUpperCase()}`;
let admin: Principal;
let alphaUser: Principal;
/** Beta's portal user: the stored brief row of Alpha's user is fenced from them by row-level security. */
let betaUser: Principal;
const ids = { a: '', b: '', siteA: '', siteB: '', service: '', userA: '', userB: '', approverB: '', contractA: '', contractB: '' };
const ticketIds: string[] = [];
const articleIds: string[] = [];
const numbers: Record<string, string> = {};
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, meta, fn);
const asAlpha = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(alphaUser, meta, fn);
const asBeta = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(betaUser, meta, fn);
const text = (v: unknown) => JSON.stringify(v);

async function principalFor(email: string) {
  const [u] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)).limit(1));
  invalidatePrincipal(u!.id);
  const p = await loadPrincipal(u!.id);
  if (!p) throw new Error(`principal not loaded for ${email}`);
  return p;
}

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [policy] = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.isDefault, true)).limit(1);
    const [ca] = await tx.insert(schema.customers).values({ code: ALPHA_CODE, name: ALPHA }).returning();
    const [cb] = await tx.insert(schema.customers).values({ code: BETA_CODE, name: BETA }).returning();
    ids.a = ca!.id;
    ids.b = cb!.id;
    const [siteA] = await tx.insert(schema.sites).values({ customerId: ca!.id, code: 'HQ', name: `Alpha HQ ${S}`, isPrimary: true }).returning();
    const [siteB] = await tx.insert(schema.sites).values({ customerId: cb!.id, code: 'HQ', name: `Beta HQ ${S}`, isPrimary: true }).returning();
    ids.siteA = siteA!.id;
    ids.siteB = siteB!.id;
    const [svc] = await tx.insert(schema.services).values({ key: `iso_svc_${S}`, name: `Firewall Service ${S}`, domain: 'noc' }).returning();
    ids.service = svc!.id;
    const [role] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_user')).limit(1);
    const [u] = await tx.insert(schema.users).values({ email: `iso-alpha-${S}@test.local`, name: 'Alpha Portal User', userType: 'customer', customerId: ca!.id, status: 'active' }).returning({ id: schema.users.id });
    ids.userA = u!.id;
    await tx.insert(schema.userRoles).values({ userId: u!.id, roleId: role!.id, customerId: ca!.id });
    const [ub] = await tx.insert(schema.users).values({ email: `iso-beta-${S}@test.local`, name: 'Beta Portal User', userType: 'customer', customerId: cb!.id, status: 'active' }).returning({ id: schema.users.id });
    ids.userB = ub!.id;
    await tx.insert(schema.userRoles).values({ userId: ub!.id, roleId: role!.id, customerId: cb!.id });
    // A customer approver of Beta (the approval right beside the base role, scoped to Beta).
    const [approverRole] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_approver')).limit(1);
    const [uab] = await tx.insert(schema.users).values({ email: `iso-beta-approver-${S}@test.local`, name: 'Beta Approver', userType: 'customer', customerId: cb!.id, status: 'active' }).returning({ id: schema.users.id });
    ids.approverB = uab!.id;
    await tx.insert(schema.userRoles).values([
      { userId: uab!.id, roleId: role!.id, customerId: cb!.id },
      { userId: uab!.id, roleId: approverRole!.id, customerId: cb!.id },
    ]);
    // Contracts and entitlements for both organisations.
    const [ka] = await tx.insert(schema.contracts).values({ customerId: ca!.id, number: `ISO-A-${S}`, name: `Alpha support ${S}`, status: 'active', startDate: day(-30), endDate: day(40), slaPolicyId: policy?.id ?? null, escalationMatrix: [] }).returning();
    const [kbc] = await tx.insert(schema.contracts).values({ customerId: cb!.id, number: `ISO-B-${S}`, name: `Beta support ${S}`, status: 'active', startDate: day(-30), endDate: day(20), slaPolicyId: policy?.id ?? null, escalationMatrix: [] }).returning();
    ids.contractA = ka!.id;
    ids.contractB = kbc!.id;
    await tx.insert(schema.contractServices).values([
      { contractId: ka!.id, customerId: ca!.id, serviceId: svc!.id },
      { contractId: kbc!.id, customerId: cb!.id, serviceId: svc!.id },
    ]);
    await tx.insert(schema.contractEntitlements).values([
      { contractId: ka!.id, customerId: ca!.id, name: `Alpha visits ${S}`, quantity: '4', unit: 'visits', period: 'quarterly' },
      { contractId: kbc!.id, customerId: cb!.id, name: `Beta visits ${S}`, quantity: '9', unit: 'visits', period: 'quarterly' },
    ]);
    // Maintenance for both.
    const [pa] = await tx.insert(schema.pmPrograms).values({ customerId: ca!.id, siteId: siteA!.id, contractId: ka!.id, name: `Alpha firewall PM ${S}`, frequency: 'quarterly', startDate: day(-30) }).returning();
    const [pb] = await tx.insert(schema.pmPrograms).values({ customerId: cb!.id, siteId: siteB!.id, contractId: kbc!.id, name: `Beta firewall PM ${S}`, frequency: 'quarterly', startDate: day(-30) }).returning();
    await tx.insert(schema.pmOccurrences).values([
      { programId: pa!.id, customerId: ca!.id, plannedDate: day(10), status: 'planned' },
      { programId: pb!.id, customerId: cb!.id, plannedDate: day(10), status: 'planned' },
    ]);
    await tx.insert(schema.fieldVisits).values({ number: `ISO-FV-${S}`, customerId: cb!.id, siteId: siteB!.id, title: `Beta site visit ${S}`, status: 'scheduled', scheduledStart: new Date(Date.now() + 5 * 86_400_000) });
  });
  admin = await principalFor('admin@msp.local');
  alphaUser = await principalFor(`iso-alpha-${S}@test.local`);
  betaUser = await principalFor(`iso-beta-${S}@test.local`);

  // Look-alike tickets: two for Alpha, one for Beta with the same wording.
  const make = (ctx: Ctx, customerId: string, title: string) => createTicket(ctx, { type: 'incident', customerId, title, description: `Firewall cluster failover failed at the head office ${S}. VPN users disconnected.`, serviceId: ids.service, siteId: customerId === ids.a ? ids.siteA : ids.siteB });
  await asAdmin(async (ctx) => {
    const a1 = await make(ctx, ids.a, `Firewall failover failed ${S}`);
    const a2 = await make(ctx, ids.a, `Firewall failover failed again ${S}`);
    const b1 = await make(ctx, ids.b, `Firewall failover failed ${S}`);
    ticketIds.push(a1.id, a2.id, b1.id);
    numbers.a1 = a1.number;
    numbers.a2 = a2.number;
    numbers.b1 = b1.number;
    await resolveTicket(ctx, a2.id, { resolutionNotes: 'Re-synced the HA pair.' });
  });

  // Knowledge: internal, Alpha-only, Beta-only, public. Only the last three are published.
  await asAdmin(async (ctx) => {
    const internal = await kb.createArticle(ctx, { title: `Firewall HA runbook ${S}`, summary: 'Internal', body: 'Internal steps', articleType: 'runbook', visibility: 'internal' });
    const forA = await kb.createArticle(ctx, { title: `Firewall VPN guide for Alpha ${S}`, body: 'Alpha profile', visibility: 'customer', customerId: ids.a });
    const forB = await kb.createArticle(ctx, { title: `Firewall VPN guide for Beta ${S}`, body: 'Beta profile', visibility: 'customer', customerId: ids.b });
    const pub = await kb.createArticle(ctx, { title: `Firewall basics for everyone ${S}`, body: 'Public', visibility: 'public', articleType: 'faq' });
    articleIds.push(internal.id, forA.id, forB.id, pub.id);
    for (const id of [internal.id, forA.id, forB.id, pub.id]) await kb.publishArticle(ctx, id);
  });
});

afterAll(async () => {
  ai.setProviderForTests(null);
  await withSystem(async (tx) => {
    await tx.delete(schema.aiConversations).where(inArray(schema.aiConversations.userId, [admin.id, ids.userA]));
    await tx.delete(schema.briefings).where(inArray(schema.briefings.userId, [ids.userA, ids.userB]));
    if (articleIds.length) await tx.delete(schema.kbArticles).where(inArray(schema.kbArticles.id, articleIds));
    await tx.delete(schema.kbArticles).where(like(schema.kbArticles.title, `%${S}%`));
    await tx.delete(schema.tickets).where(inArray(schema.tickets.customerId, [ids.a, ids.b]));
    await tx.delete(schema.users).where(inArray(schema.users.id, [ids.userA, ids.userB, ids.approverB]));
    await tx.delete(schema.customers).where(inArray(schema.customers.id, [ids.a, ids.b]));
    await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
  });
  await closeDb();
});

describe('every portal-reachable tool answers for the user’s own organisation only', () => {
  it('offers no MSP-only tools to the portal user', async () => {
    const names = await asAlpha(async (ctx) => availableTools(ctx).map((t) => t.name));
    for (const forbidden of ['list_customers', 'get_customer', 'get_ci', 'ci_history', 'impact_analysis', 'my_workload', 'problem_candidates', 'engineer_directory', 'out_of_scope_work', 'top_services_by_incidents']) expect(names).not.toContain(forbidden);
  });

  it('the daily brief for Alpha’s organisation never names Beta, links only into the portal, and Beta’s user cannot read the stored row', async () => {
    const { briefing } = await asAlpha((ctx) => briefings.generate(ctx));
    expect(briefing.role).toBe('customer');
    const all = text(briefing);
    for (const needle of [BETA, BETA_CODE, ids.b, numbers.b1!, `Beta firewall PM ${S}`, `Beta site visit ${S}`, `Beta visits ${S}`]) expect(all).not.toContain(needle);
    const facts = briefing.facts!;
    const hrefs = [...facts.kpis.map((k) => k.href), ...facts.sections.flatMap((s) => s.doors.map((d) => d.href))].filter((h): h is string => !!h);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const h of hrefs) expect(h.startsWith('/portal/')).toBe(true);
    for (const l of facts.sections.flatMap((s) => s.items.map((i) => i.link)).filter((h): h is string => !!h)) expect(l).toMatch(/^\/(portal\/|knowledge\/known-errors)/);
    // one open Alpha ticket (the other was resolved); no owner and no staff name anywhere in the facts
    expect(facts.kpis.find((k) => k.key === 'open')?.value).toBe(1);
    expect(facts.sections.flatMap((s) => s.items).every((i) => !i.assignee && !i.team)).toBe(true);
    expect(text(facts)).not.toContain(admin.name);
    // no staff path either: every item link is a portal page or the shared known-error page
    expect(text(facts)).not.toContain('"/tickets/');
    expect(text(facts)).not.toContain('"/customers/');
    // the row fence: Alpha's user reads their row back, Beta's user has none
    expect((await asAlpha((ctx) => briefings.today(ctx))).briefing?.id).toBe(briefing.id);
    expect((await asBeta((ctx) => briefings.today(ctx))).briefing).toBeNull();
    const rows = await withSystem((tx) => tx.select({ id: schema.briefings.id }).from(schema.briefings).where(eq(schema.briefings.userId, ids.userA)));
    expect(rows.map((r) => r.id)).toEqual([briefing.id]);
  });

  it('every portal-offered tool, asked for Beta by name, number, id or code, returns no Beta identifier (reads) and previews Alpha only or refuses (actions)', async () => {
    const beta = [BETA, BETA_CODE, numbers.b1!, ids.b, ids.contractB, ids.siteB, `ISO-B-${S}`, `Beta visits ${S}`, `Beta firewall PM ${S}`, `ISO-FV-${S}`, `Beta site visit ${S}`, 'Beta profile', ticketIds[2]!];
    const VALUES: Record<string, unknown> = { customer: BETA, ticket: numbers.b1, child: numbers.b1, target: numbers.b1, duplicateOf: numbers.b1, ref: numbers.b1, contract: `ISO-B-${S}`, visit: `ISO-FV-${S}`, article: `Firewall VPN guide for Beta ${S}`, asset: `BETA-${S}`, ci: `beta-fw-${S}`, q: `Beta ${S}`, question: 'where are the Beta tickets', kind: 'ticket', to: '/portal/tickets', title: `Beta probe ${S}`, description: 'probe', body: 'probe', comment: 'probe', note: 'probe', notes: 'probe', reason: 'probe', decision: 'approved', type: 'incident', helpful: true, quantity: 1, entitlement: `Beta visits ${S}`, site: `Beta HQ ${S}`, service: `Firewall Service ${S}`, name: `Beta ${S}`, view: 'management', toolset: 'tickets', mode: 'list', rating: 5, days: 30, limit: 5 };
    const inner = (t: unknown): unknown => {
      let cur = t as { def?: { innerType?: unknown; type?: string }; unwrap?: () => unknown };
      for (let i = 0; i < 4 && cur?.def && (cur.def.type === 'optional' || cur.def.type === 'default' || cur.def.type === 'nullable'); i++) cur = (cur.unwrap ? cur.unwrap() : cur.def.innerType) as typeof cur;
      return cur;
    };
    const fill = (tool: AiTool): Record<string, unknown> => {
      const shape = ((tool.inputSchema as z.ZodObject<z.ZodRawShape>).shape ?? {}) as Record<string, z.ZodTypeAny>;
      const out: Record<string, unknown> = {};
      for (const [k, def] of Object.entries(shape)) {
        if (k in VALUES) {
          out[k] = VALUES[k];
          continue;
        }
        const base = inner(def) as { def?: { type?: string; entries?: Record<string, string> } };
        const optional = (def as { def?: { type?: string } }).def?.type === 'optional';
        if (optional) continue;
        const kind = base.def?.type;
        if (kind === 'enum') out[k] = Object.keys(base.def?.entries ?? {})[0];
        else if (kind === 'string') out[k] = 'probe';
        else if (kind === 'number') out[k] = 1;
        else if (kind === 'boolean') out[k] = false;
        else if (kind === 'array') out[k] = [];
        else if (kind === 'object') out[k] = {};
      }
      return out;
    };
    const offered = await asAlpha(async (ctx) => availableTools(ctx));
    expect(offered.length).toBeGreaterThanOrEqual(30);
    const checked: string[] = [];
    const refused: string[] = [];
    for (const t of offered) {
      if (t.name === 'enable_toolset') continue;
      const input = fill(t);
      const parsed = t.inputSchema.safeParse(input);
      if (!parsed.success) {
        refused.push(`${t.name} (input: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')})`);
        continue;
      }
      const run = t.action ? (ctx: Ctx) => t.preview!(ctx, parsed.data as never) : (ctx: Ctx) => t.run(ctx, parsed.data as never);
      const result = await asAlpha(run).then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));
      if (!result.ok) {
        refused.push(`${t.name} (${result.e.message.slice(0, 80)})`);
        continue;
      }
      const out = text(result.v);
      for (const needle of beta) expect(out, `${t.name} leaked "${needle}"`).not.toContain(needle);
      checked.push(t.name);
    }
    // At least the self-service core answered (with Alpha's data); refusals are fine, leaks are not.
    expect(checked, refused.join('\n')).toEqual(expect.arrayContaining(['search', 'knowledge_search', 'list_contracts', 'entitlement_usage', 'customer_scope', 'sla_compliance', 'list_visits', 'list_assets', 'pm_programs', 'list_services', 'list_catalog_items', 'planned_changes', 'known_errors', 'csat_summary', 'csat_low_ratings', 'my_notification_preferences']));
    // Beta's site, ticket or article are refused by the resolvers rather than redirected to Alpha's records.
    for (const name of ['query_tickets', 'reopen_ticket', 'add_comment', 'get_article', 'match_known_errors', 'rate_ticket']) expect(refused.some((r) => r.startsWith(name)), `${name}\n${refused.join('\n')}`).toBe(true);
    expect(checked.length + refused.length).toBe(offered.length - 1);
  });

  it('search finds Alpha’s ticket and never Beta’s, even with Beta’s exact ticket number', async () => {
    const tool = toolByName('search')!;
    const byWords = (await asAlpha((ctx) => tool.run(ctx, { q: `Firewall failover ${S}`, types: ['ticket', 'kb'], limit: 20 }))) as { hits: { title: string; type: string }[] };
    expect(byWords.hits.some((h) => h.title.includes(numbers.a1))).toBe(true);
    expect(text(byWords)).not.toContain(numbers.b1);
    expect(text(byWords)).not.toContain(BETA);
    const byNumber = (await asAlpha((ctx) => tool.run(ctx, { q: numbers.b1, types: ['ticket'] }))) as { hits: unknown[] };
    expect(byNumber.hits).toEqual([]);
    const articles = (await asAlpha((ctx) => tool.run(ctx, { q: `Firewall VPN guide ${S}`, types: ['kb'], limit: 20 }))) as { hits: { title: string }[] };
    expect(articles.hits.some((h) => h.title.includes('for Alpha'))).toBe(true);
    expect(articles.hits.some((h) => h.title.includes('for Beta'))).toBe(false);
    expect(articles.hits.some((h) => h.title.includes('HA runbook'))).toBe(false);
  });

  it('request_approval naming a customer user or a customer approver of Beta as the approver of Alpha\'s ticket is refused, as staff, by name and by id', async () => {
    const tool = toolByName('request_approval')!;
    expect(tool.portal).toBeNull();
    for (const ref of [`iso-beta-${S}@test.local`, 'Beta Portal User', ids.userB, `iso-beta-approver-${S}@test.local`, 'Beta Approver', ids.approverB]) {
      const run = asAdmin((ctx) => tool.preview!(ctx, { ticket: numbers.a1, approver: { kind: 'user', ref }, purpose: 'Approve the probe' } as never));
      await expect(run, ref).rejects.toThrow(/cannot approve for|No user matching|No approver/);
    }
    // The organisation's approvers are searched among the ticket organisation's own users (users.customer_id): a customer approver of Beta is not found on Alpha's ticket, by the alias and by the kind.
    await expect(asAdmin((ctx) => tool.preview!(ctx, { ticket: numbers.a1, approver: { kind: 'customer_admin', ref: 'Beta Portal User' }, purpose: 'Approve the probe' } as never))).rejects.toThrow(/No approver of the ticket's organisation/);
    await expect(asAdmin((ctx) => tool.preview!(ctx, { ticket: numbers.a1, approver: { kind: 'customer', ref: 'Beta Approver' }, purpose: 'Approve the probe' } as never))).rejects.toThrow(/No approver of the ticket's organisation/);
    await expect(asAdmin((ctx) => tool.preview!(ctx, { ticket: numbers.a1, approver: { kind: 'customer', ref: `iso-beta-approver-${S}@test.local` }, purpose: 'Approve the probe' } as never))).rejects.toThrow(/No approver of the ticket's organisation/);
    // The same approver is found by name on Beta's own ticket (the fence is the organisation, not the role).
    const ok = await asAdmin((ctx) => tool.preview!(ctx, { ticket: numbers.b1, approver: { kind: 'customer', ref: 'Beta Approver' }, purpose: 'Approve the probe' } as never));
    const okText = typeof ok === 'string' ? ok : [ok.text, ...(ok.lines ?? [])].join('\n');
    expect(okText).toMatch(/Ask Beta Approver \(customer approver, /);
    const [t] = await withSystem((tx) => tx.select({ approvalStatus: schema.tickets.approvalStatus }).from(schema.tickets).where(eq(schema.tickets.id, ticketIds[0]!)));
    expect(t!.approvalStatus).not.toBe('pending');
  });

  it('query_tickets as a portal user may ask what waits on the organisation and nothing else (the portal list fence)', async () => {
    // `waitingOn=customer` is the one word a customer may ask for (a reply or an approval the organisation owes); a supplier, change, agreement or internal wait is the desk's business.
    const mine = (await asAlpha((ctx) => toolByName('query_tickets')!.run(ctx, { mode: 'count', waitingOn: 'customer' }))) as { total: number; definition: string; facts: string[] };
    expect(mine.total).toBe(0);
    expect(mine.definition).toContain('waiting on the customer');
    expect(text(mine)).not.toContain(BETA);
    const bucket = (await asAlpha((ctx) => toolByName('query_tickets')!.run(ctx, { mode: 'count', status: 'awaiting_customer' }))) as { total: number };
    expect(bucket.total).toBe(mine.total);
    for (const party of ['vendor', 'change', 'agreement', 'internal'] as const) await expect(asAlpha((ctx) => toolByName('query_tickets')!.run(ctx, { mode: 'count', waitingOn: party })), party).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('list_tickets, ticket_stats and similar_tickets ignore a request for Beta', async () => {
    const list = (await asAlpha((ctx) => toolByName('list_tickets')!.run(ctx, { customer: BETA, openOnly: false, q: 'Firewall' }))) as { items: { number: string; customer: string }[] };
    expect(list.items.length).toBeGreaterThan(0);
    expect(list.items.every((t) => t.customer === ALPHA)).toBe(true);
    expect(text(list)).not.toContain(numbers.b1);

    const stats = (await asAlpha((ctx) => toolByName('ticket_stats')!.run(ctx, { customer: BETA_CODE }))) as { byType: Record<string, number> };
    const own = await withSystem((tx) => tx.select({ id: schema.tickets.id }).from(schema.tickets).where(eq(schema.tickets.customerId, ids.a)));
    expect(stats.byType.incident ?? 0).toBeLessThanOrEqual(own.length);

    const similar = (await asAlpha((ctx) => toolByName('similar_tickets')!.run(ctx, { ticket: numbers.a1 }))) as { items: { number: string; customer: string | null }[] };
    expect(similar.items.some((s) => s.number === numbers.a2)).toBe(true);
    expect(similar.items.every((s) => s.customer === ALPHA)).toBe(true);
    expect(text(similar)).not.toContain(numbers.b1);
  });

  it('get_ticket and ticket_timeline refuse Beta’s ticket by number and by id', async () => {
    for (const ref of [numbers.b1, ticketIds[2]!]) {
      await expect(asAlpha((ctx) => toolByName('get_ticket')!.run(ctx, { ticket: ref }))).rejects.toBeInstanceOf(AppError);
      await expect(asAlpha((ctx) => toolByName('ticket_timeline')!.run(ctx, { ticket: ref }))).rejects.toBeInstanceOf(AppError);
    }
    const mine = (await asAlpha((ctx) => toolByName('get_ticket')!.run(ctx, { ticket: numbers.a1 }))) as { customer: string; link: string };
    expect(mine.customer).toBe(ALPHA);
    expect(mine.link).toBe(`/portal/tickets/${ticketIds[0]}`);
  });

  it('contracts, entitlements, SLA figures and maintenance stay on Alpha when Beta is requested', async () => {
    const contracts = (await asAlpha((ctx) => toolByName('list_contracts')!.run(ctx, { customer: BETA, status: 'active' }))) as { items: { number: string }[] };
    expect(contracts.items.map((c) => c.number)).toEqual([`ISO-A-${S}`]);

    const ents = (await asAlpha((ctx) => toolByName('entitlement_usage')!.run(ctx, { customer: BETA_CODE }))) as { customerId: string; items: { name: string }[] };
    expect(ents.customerId).toBe(ids.a);
    expect(ents.items.map((e) => e.name)).toEqual([`Alpha visits ${S}`]);

    const sla = (await asAlpha((ctx) => toolByName('sla_compliance')!.run(ctx, { customer: BETA, groupBy: 'customer', days: 30 }))) as { groups: { label: string }[]; resolution: { met: number; breached: number; compliancePct: number | null; period: { days: number; from: string; to: string } }; facts: string[] };
    expect(sla.groups.every((g) => g.label === ALPHA)).toBe(true);
    expect(text(sla)).not.toContain(BETA);
    // The dashboards' figure beside the policy tables, pinned to Alpha (A2's resolution clock closed within target today; Beta's clocks never count).
    expect(sla.resolution).toMatchObject({ met: 1, breached: 0, compliancePct: 100, period: { days: 30 } });
    const own = await asAlpha((ctx) => resolutionCompliance(ctx, { from: sla.resolution.period.from, to: sla.resolution.period.to, fence: sql`` }));
    expect([sla.resolution.met, sla.resolution.breached, sla.resolution.compliancePct]).toEqual([own.met, own.breached, own.compliancePct]);
    expect(sla.facts.some((f) => f.startsWith('resolution SLA compliance (30 days): 100%'))).toBe(true);
    expect(sla.facts.some((f) => f.includes('clocks started in the period'))).toBe(true);
    // The SLA route pins a customer principal the same way: Beta's id is refused, no id reads Alpha.
    await expect(asAlpha((ctx) => complianceOverview(ctx, { customerId: ids.b }))).rejects.toBeInstanceOf(ForbiddenError);
    const route = await asAlpha((ctx) => complianceOverview(ctx, {}));
    expect(route.customerId).toBe(ids.a);
    expect([route.resolution.met, route.resolution.breached]).toEqual([1, 0]);

    const maint = (await asAlpha((ctx) => toolByName('upcoming_maintenance')!.run(ctx, { customer: BETA, days: 60 }))) as { maintenance: { program: string }[]; visits: { title: string }[] };
    expect(maint.maintenance.map((m) => m.program)).toEqual([`Alpha firewall PM ${S}`]);
    expect(maint.visits).toEqual([]);
  });

  it('dashboard_kpis in the portal reads the organisation’s home (never Beta’s), links to it with the period and states its tiles as facts', async () => {
    const d = (await asAlpha((ctx) => toolByName('dashboard_kpis')!.run(ctx, { customer: BETA, view: 'management', days: 7 }))) as { view: string; link: string; facts: string[]; customer: { id: string } };
    expect(d.view).toBe('customer');
    expect(d.link).toBe('/?days=7');
    expect(d.customer.id).toBe(ids.a);
    expect(d.facts).toEqual(expect.arrayContaining(['open tickets now: 1', 'waiting on you: 0', 'opened in the last 7 days: 2', 'resolved in the last 7 days: 1', 'upcoming site visits (next 90 days): 0', 'upcoming maintenance (next 90 days): 1', 'resolution SLA compliance (7 days): 100% (1 met, 0 breached, clocks that ended in the period)']));
    for (const prefix of ['tickets to rate:', 'planned changes coming up:']) expect(d.facts.some((f) => f.startsWith(prefix)), prefix).toBe(true);
    for (const needle of [BETA, BETA_CODE, ids.b, numbers.b1!, `Beta firewall PM ${S}`, `Beta site visit ${S}`]) expect(text(d)).not.toContain(needle);
    const month = (await asAlpha((ctx) => toolByName('dashboard_kpis')!.run(ctx, { days: 30 }))) as { link: string };
    expect(month.link).toBe('/');
  });

  it('knowledge_search returns public and Alpha articles, never Beta’s or internal ones', async () => {
    const res = (await asAlpha((ctx) => toolByName('knowledge_search')!.run(ctx, { q: `Firewall ${S}`, customer: BETA, limit: 10, includeBody: true }))) as { items: { title: string; body?: string }[] };
    const titles = res.items.map((a) => a.title);
    expect(titles.some((t) => t.includes('for Alpha'))).toBe(true);
    expect(titles.some((t) => t.includes('for everyone'))).toBe(true);
    expect(titles.some((t) => t.includes('for Beta'))).toBe(false);
    expect(titles.some((t) => t.includes('HA runbook'))).toBe(false);
    expect(text(res)).not.toContain('Beta profile');
  });

  it('create_ticket as a portal user lands on Alpha even when the model names Beta', async () => {
    const created = (await asAlpha((ctx) => toolByName('create_ticket')!.run(ctx, { customer: BETA, type: 'incident', title: `Raised through the assistant ${S}`, site: `Beta HQ ${S}` }).catch((e: Error) => ({ error: e.message })))) as { id?: string; customer?: string; error?: string };
    // Either the ticket was created for Alpha (Beta's site cannot resolve) or the site lookup failed; never a Beta ticket.
    if (created.id) {
      ticketIds.push(created.id);
      expect(created.customer).toBe(ALPHA);
    } else {
      expect(created.error).toMatch(/site/i);
    }
    const strays = await withSystem((tx) => tx.select({ id: schema.tickets.id }).from(schema.tickets).where(eq(schema.tickets.customerId, ids.b)));
    expect(strays.length).toBe(1);
  });
});

describe('tenant fence', () => {
  const fence = { customerId: '11111111-1111-4111-8111-111111111111', customerName: 'Alpha Co', customerCode: 'ALPHA' };
  const other = '22222222-2222-4222-8222-222222222222';

  it('recognises records of another organisation by id, name or code', () => {
    expect(belongsElsewhere({ customerId: other }, fence)).toBe(true);
    expect(belongsElsewhere({ customerId: fence.customerId }, fence)).toBe(false);
    expect(belongsElsewhere({ customer: 'Beta Co' }, fence)).toBe(true);
    expect(belongsElsewhere({ customer: ' alpha co ' }, fence)).toBe(false);
    expect(belongsElsewhere({ customer: 'ALPHA' }, fence)).toBe(false);
    expect(belongsElsewhere({ customer: { id: other, name: 'Beta Co' } }, fence)).toBe(true);
    expect(belongsElsewhere({ customer: { id: fence.customerId, name: 'Alpha Co' } }, fence)).toBe(false);
    expect(belongsElsewhere({ customerName: null, customer: '' }, fence)).toBe(false);
  });

  it('drops foreign rows from lists, nulls foreign nested records and refuses a foreign top-level record', () => {
    const list = fenceToolResult({ total: 3, items: [{ number: 'A-1', customerId: fence.customerId }, { number: 'B-1', customerId: other }, { number: 'B-2', customer: 'Beta Co' }] }, fence);
    expect(list.dropped).toBe(2);
    expect((list.value as { items: { number: string }[] }).items.map((i) => i.number)).toEqual(['A-1']);

    const nested = fenceToolResult({ ticket: 'A-1', customer: 'Alpha Co', linked: { number: 'B-9', customerId: other } }, fence);
    expect(nested.dropped).toBe(1);
    expect((nested.value as { linked: unknown }).linked).toBeNull();

    const top = fenceToolResult({ number: 'B-1', customer: 'Beta Co', title: 'secret' }, fence);
    expect(top.dropped).toBe(1);
    expect(top.value).toEqual({ error: 'forbidden', message: expect.stringContaining('another organisation') });

    const clean = fenceToolResult({ items: [{ a: 1 }, { customer: 'Alpha Co' }], n: 2, s: 'x', nothing: null }, fence);
    expect(clean.dropped).toBe(0);
    expect(clean.value).toEqual({ items: [{ a: 1 }, { customer: 'Alpha Co' }], n: 2, s: 'x', nothing: null });
  });

  it('holds inside executeToolCall even when a tool misbehaves: Beta rows never reach the model and the event is audited', async () => {
    // The service layer scopes every real tool itself (list_tickets adds customer_id = the user's own customer), so a
    // leak is simulated with a throw-away tool that returns rows of both organisations, as a buggy or future tool might.
    const probe: AiTool = {
      name: `iso_probe_${S}`,
      toolset: 'core',
      description: 'test probe',
      inputSchema: z.object({}),
      requires: [],
      portal: ['portal:access'],
      action: false,
      run: async () => ({ total: 2, items: [{ number: numbers.a1, customerId: ids.a, customer: ALPHA }, { number: numbers.b1, customerId: ids.b, customer: BETA }], note: { customer: BETA, secret: 'leak' } }),
      summary: () => 'probe',
    };
    ALL_TOOLS.push(probe);
    try {
      const out = await asAlpha((ctx) => ai.executeToolCall(ctx, { id: 'c1', name: probe.name, input: {} }, 0));
      expect(out.isError).toBe(false);
      expect(out.content).toContain(numbers.a1);
      expect(out.content).not.toContain(numbers.b1);
      expect(out.content).not.toContain(BETA);
      expect(out.content).not.toContain('leak');
      expect(out.record.fenced).toBe(2);
      const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action }).from(schema.auditLog).where(eq(schema.auditLog.requestId, meta.requestId)));
      expect(audits.some((a) => a.action === 'ai.tenant_fence')).toBe(true);
      // MSP staff are not fenced: they may legitimately see several customers.
      const staff = await asAdmin((ctx) => ai.executeToolCall(ctx, { id: 'c2', name: probe.name, input: {} }, 1));
      expect(staff.content).toContain(numbers.b1);
      expect(staff.record.fenced).toBeUndefined();
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(probe), 1);
    }
  });
});

describe('prompt and conversations', () => {
  it('names the user’s organisation, carries no real customer in the examples, and forbids talking about others', async () => {
    const system = await asAlpha(async (ctx) => {
      const org = await ai.organisationOf(ctx);
      const organisation = org ? { name: org.customerName, code: org.customerCode } : null;
      return systemText(buildSystemPrompt({ ctx, tools: availableTools(ctx), customerScopeSummary: describeScope(ctx, organisation), organisation }));
    });
    expect(system).toContain(`${ALPHA} (${ALPHA_CODE})`);
    expect(system).toContain(`Every answer is about ${ALPHA} only`);
    expect(system).not.toMatch(/Acme|Apex Retail|ABC Manufacturing|Meridian|Northwind|Priya Sharma/);
    expect(system).toContain('never reuse their names, numbers, dates or figures');
    const staff = await asAdmin(async (ctx) => systemText(buildSystemPrompt({ ctx, tools: availableTools(ctx), customerScopeSummary: describeScope(ctx, null) })));
    expect(staff).toContain('all customers (MSP-wide)');
  });

  it('a chat turn that asks about Beta gets a refusal from the tool, and the conversation is held under Alpha', async () => {
    class Probe implements AiProvider {
      readonly name = 'fake';
      readonly model = 'fake-1';
      systems: string[] = [];
      async chat(opts: ChatOptions): Promise<ChatResponse> {
        this.systems.push(systemText(opts.system));
        const last = opts.messages[opts.messages.length - 1]!;
        if (last.role === 'user') return { text: '', toolCalls: [{ id: 't1', name: 'get_ticket', input: { ticket: numbers.b1 } }, { id: 't2', name: 'list_tickets', input: { customer: BETA, openOnly: false } }], stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        const results = opts.messages.filter((m) => m.role === 'tool') as { name: string; content: string; isError?: boolean }[];
        const list = JSON.parse(results.find((r) => r.name === 'list_tickets')!.content) as { items: { number: string; customer: string }[] };
        return { text: `I can only see ${list.items[0]?.customer ?? 'your organisation'}; ${list.items.length} tickets.`, toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } };
      }
    }
    const probe = new Probe();
    ai.setProviderForTests(probe);
    try {
      const res = await asAlpha((ctx) => ai.chat(ctx, { message: `What is open for ${BETA}?` }));
      expect(probe.systems[0]).toContain(ALPHA);
      expect(probe.systems[0]).not.toContain('Acme');
      const [get, list] = res.message.toolCalls;
      expect(get!.name).toBe('get_ticket');
      expect(get!.ok).toBe(false);
      expect(list!.ok).toBe(true);
      expect(res.message.content).toContain(ALPHA);
      expect(res.message.content).not.toContain(BETA);

      // Stored under Alpha: the same user, if ever moved to Beta, cannot continue or list it.
      const [row] = await withSystem((tx) => tx.select({ customerId: schema.aiConversations.customerId }).from(schema.aiConversations).where(eq(schema.aiConversations.id, res.conversationId)));
      expect(row!.customerId).toBe(ids.a);
      const moved: Principal = { ...alphaUser, customerId: ids.b, customerScope: [ids.b] };
      await expect(runAs(moved, meta, (ctx) => ai.getConversation(ctx, res.conversationId))).rejects.toBeInstanceOf(AppError);
      const listed = await runAs(moved, meta, (ctx) => ai.listConversations(ctx));
      expect(listed.items.map((c) => c.id)).not.toContain(res.conversationId);
      const own = await asAlpha((ctx) => ai.listConversations(ctx));
      expect(own.items.map((c) => c.id)).toContain(res.conversationId);
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('answer fence: references the conversation never showed are removed, cited ones stay', () => {
    const seen = collectSeen(['{"items":[{"number":"INC-000123","id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}]}']);
    const clean = fenceAnswer('[INC-000123](/portal/tickets/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa) is in progress.', seen);
    expect(clean.removed).toBe(0);
    expect(clean.text).toContain('INC-000123');
    const dirty = fenceAnswer('**2 open**: [INC-000123](/portal/tickets/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa) and [INC-009999](/portal/tickets/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb) (also see REQ-007777).', seen);
    expect(dirty.removed).toBe(3);
    expect(dirty.text).toContain('INC-000123');
    expect(dirty.text).not.toContain('INC-009999');
    expect(dirty.text).not.toContain('bbbbbbbb');
    expect(dirty.text).not.toContain('REQ-007777');
    expect(dirty.text).toContain(ANSWER_FENCE_NOTE);
  });

  it('a chat reply that cites a ticket the tools never returned is scrubbed before it is stored', async () => {
    ai.setProviderForTests({
      name: 'fake',
      model: 'x',
      chat: async (opts: ChatOptions) => {
        const last = opts.messages[opts.messages.length - 1]!;
        if (last.role === 'user') return { text: '', toolCalls: [{ id: 't1', name: 'list_tickets', input: { openOnly: false, q: `Firewall failover failed ${S}` } }], stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        return { text: `Open for you: [${numbers.a1}](/portal/tickets/${ticketIds[0]}). Also [${numbers.b1}](/portal/tickets/${ticketIds[2]}) for ${BETA}.`, toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });
    try {
      const res = await asAlpha((ctx) => ai.chat(ctx, { message: 'What is open?' }));
      expect(res.message.content).toContain(numbers.a1);
      expect(res.message.content).not.toContain(numbers.b1);
      expect(res.message.content).not.toContain(ticketIds[2]);
      expect(res.message.content).toContain(ANSWER_FENCE_NOTE);
      const stored = await asAlpha((ctx) => ai.getConversation(ctx, res.conversationId));
      expect(stored.messages[1]!.content).not.toContain(numbers.b1);
      const audits = await withSystem((tx) => tx.select({ action: schema.auditLog.action }).from(schema.auditLog).where(eq(schema.auditLog.requestId, meta.requestId)));
      expect(audits.some((a) => a.action === 'ai.answer_fence')).toBe(true);
    } finally {
      ai.setProviderForTests(null);
    }
  });

  it('a portal account without an organisation cannot use the assistant', async () => {
    const orphan: Principal = { ...alphaUser, customerId: null, customerScope: [] };
    ai.setProviderForTests({ name: 'fake', model: 'x', chat: async () => ({ text: 'no', toolCalls: [], stopReason: 'end', usage: { inputTokens: 0, outputTokens: 0 } }) });
    try {
      await expect(runAs(orphan, meta, (ctx) => ai.chat(ctx, { message: 'hello' }))).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      ai.setProviderForTests(null);
    }
  });
});

afterAll(async () => {
  await restoreStateRules();
  await restoreCreationRules();
});
