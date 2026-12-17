import { eq, sql } from 'drizzle-orm';
import type { Ctx } from '@/core/context';
import { schema } from '@/db/client';
import { type Bucket, countBuckets, num, todayStr, addDays } from '@/core/overview';
import { optionLabels, sequential } from '@/modules/contracts/common';
import { COVERING_STATUSES } from '@/modules/contracts/schemas';
import { entitlementSummary } from '@/modules/contracts/entitlements';
import { slaPredicates } from '@/modules/sla/predicates';
import { resolutionComplianceByCustomer } from '@/modules/sla/compliance';
import { socCond } from '@/modules/dashboards/common';
import { isCustomerLive, loadOnboarding } from './onboarding';

const cu = schema.customers;

type Row = Record<string, unknown>;

export interface CustomerAttention {
  id: string;
  name: string;
  code: string;
  openTickets: number;
  openP1: number;
  breached: number;
  slaCompliance30d: number | null;
  contractsExpiring60d: number;
  entitlementsOverThreshold: number;
  /** Required setup items still missing on a customer being set up or parked as a prospect (0 once live); the door is the record's Setup strip. */
  setupMissing: number;
}

/**
 * GET /customers/overview: the customer base at a glance plus the accounts that
 * need attention (open P1/P2 work, SLA breaches, expiring contracts, hot entitlements).
 * `slaCompliance30d` and `slaByCustomer` are the dashboard figure at 30 days
 * (resolution clocks that ended in the last 30 whole days, the one helper every
 * dashboard shows, under the caller's security fence); `slaWindow` carries the
 * days so the breached count links with `slaOutcome=breached` and that window.
 */
export async function customersOverview(ctx: Ctx) {
  ctx.require('customers:read');
  const today = todayStr();
  const slaWindow = { days: 30, from: addDays(today, -29), to: today };
  const count = sql<number>`count(*)::int`;
  const open = sql`EXISTS (SELECT 1 FROM config_options o WHERE o.id = t.status_id AND o.status_category IN ('new', 'open', 'pending'))`;
  const prospect = sql`exists (select 1 from config_options o where o.id = ${cu.statusId} and o.key = 'prospect')`;
  const breached = slaPredicates(sql`t.id`).breached;

  const [[totals], statusRows, typeRows, industryRows, customersList, ticketRows, slaRows, contractRows, ents] = await sequential([
    // Prospects are not "new in 90 days": they are not customers yet.
    () => ctx.tx.select({ total: count, active: sql<number>`count(*) filter (where ${cu.isActive})::int`, inactive: sql<number>`count(*) filter (where not ${cu.isActive})::int`, newLast90d: sql<number>`count(*) filter (where ${cu.createdAt} >= now() - interval '90 days' and not ${prospect})::int`, onboarding: sql<number>`count(*) filter (where ${cu.isActive} and ${cu.onboardingCompletedAt} is null and not ${prospect})::int`, prospects: sql<number>`count(*) filter (where ${cu.isActive} and ${prospect})::int` }).from(cu),
    () => ctx.tx.select({ id: cu.statusId, count }).from(cu).groupBy(cu.statusId),
    () => ctx.tx.select({ id: cu.typeId, count }).from(cu).groupBy(cu.typeId),
    () => ctx.tx.select({ id: cu.industryId, count }).from(cu).groupBy(cu.industryId),
    () => ctx.tx.select({ id: cu.id, name: cu.name, code: cu.code, onboardingCompletedAt: cu.onboardingCompletedAt, statusKey: sql<string | null>`(select o.key from config_options o where o.id = ${cu.statusId})` }).from(cu).where(eq(cu.isActive, true)),
    async () =>
      (await ctx.tx.execute(sql`
        SELECT t.customer_id AS id, count(*)::int AS open, count(*) FILTER (WHERE pr.level = 1)::int AS p1, count(*) FILTER (WHERE pr.level <= 2)::int AS p12, count(*) FILTER (WHERE ${breached})::int AS breached
        FROM tickets t LEFT JOIN config_options pr ON pr.id = t.priority_id WHERE ${open} GROUP BY t.customer_id`)).rows as Row[],
    () => resolutionComplianceByCustomer(ctx, { from: slaWindow.from, to: slaWindow.to, fence: socCond(ctx) }),
    async () =>
      (await ctx.tx.execute(sql`
        SELECT k.customer_id AS id, count(*)::int AS expiring FROM contracts k
        WHERE k.status IN (${sql.join(COVERING_STATUSES.map((s) => sql`${s}`), sql`, `)}) AND k.end_date >= ${today}::date AND k.end_date <= ${addDays(today, 60)}::date GROUP BY k.customer_id`)).rows as Row[],
    () => entitlementSummary(ctx, undefined, 100_000),
  ]);

  const labels = await optionLabels(ctx.tx, [...statusRows.map((r) => r.id), ...typeRows.map((r) => r.id), ...industryRows.map((r) => r.id)]);
  const bucket = (rows: { id: string | null; count: number }[]): Bucket[] =>
    countBuckets(rows.map((r) => {
      const opt = r.id ? labels.get(r.id) : undefined;
      return { key: opt?.key ?? null, label: opt?.label ?? null, color: opt?.color ?? null, count: r.count };
    }));

  const tickets = new Map(ticketRows.map((r) => [String(r.id), r]));
  const sla = slaRows;
  const contracts = new Map(contractRows.map((r) => [String(r.id), num(r.expiring)]));
  const hotEntitlements = new Map<string, number>();
  for (const e of ents.items) if (e.utilization.overThreshold || e.utilization.exhausted) hotEntitlements.set(e.customerId, (hotEntitlements.get(e.customerId) ?? 0) + 1);
  // The required setup items still missing on the customers not yet live (few rows; each checklist computed once).
  const setupMissing = new Map<string, number>();
  for (const c of customersList) if (!isCustomerLive(c)) setupMissing.set(c.id, (await loadOnboarding(ctx, c.id)).missingRequired.length);

  const rows = customersList.map((c) => {
    const t = tickets.get(c.id);
    const s = sla.get(c.id);
    const met = s?.met ?? 0;
    const slaBreached = s?.breached ?? 0;
    return {
      id: c.id,
      name: c.name,
      code: c.code,
      openTickets: num(t?.open),
      openP1: num(t?.p1),
      openP12: num(t?.p12),
      breached: num(t?.breached),
      met,
      slaBreached,
      slaCompliance30d: s?.compliancePct ?? null,
      contractsExpiring60d: contracts.get(c.id) ?? 0,
      entitlementsOverThreshold: hotEntitlements.get(c.id) ?? 0,
      setupMissing: setupMissing.get(c.id) ?? 0,
    };
  });

  const attention: CustomerAttention[] = rows
    .filter((r) => r.openTickets > 0 || r.breached > 0 || r.contractsExpiring60d > 0 || r.entitlementsOverThreshold > 0 || r.setupMissing > 0)
    .sort((a, b) => b.openP12 - a.openP12 || b.breached - a.breached || b.openTickets - a.openTickets || b.contractsExpiring60d - a.contractsExpiring60d || b.entitlementsOverThreshold - a.entitlementsOverThreshold || b.setupMissing - a.setupMissing || a.name.localeCompare(b.name))
    .slice(0, 10)
    .map(({ openP12: _p, met: _m, slaBreached: _b, ...r }) => r);

  const slaByCustomer = rows
    .filter((r) => r.met + r.slaBreached > 0)
    .map((r) => ({ id: r.id, name: r.name, met: r.met, breached: r.slaBreached, compliancePct: r.slaCompliance30d }))
    .sort((a, b) => (a.compliancePct ?? 0) - (b.compliancePct ?? 0) || b.breached - a.breached || a.name.localeCompare(b.name));

  return {
    total: totals?.total ?? 0,
    active: totals?.active ?? 0,
    inactive: totals?.inactive ?? 0,
    newLast90d: totals?.newLast90d ?? 0,
    /** Customers still being set up and prospects (the doors `?onboarding=incomplete` and `?onboarding=prospect` on Accounts). */
    onboarding: totals?.onboarding ?? 0,
    prospects: totals?.prospects ?? 0,
    byStatus: bucket(statusRows),
    byType: bucket(typeRows),
    byIndustry: bucket(industryRows),
    attention,
    /** The 30 whole days the compliance figures were counted over (the window of the breached-clocks door). */
    slaWindow,
    slaByCustomer,
    contractsExpiring60d: contractRows.reduce((s, r) => s + num(r.expiring), 0),
    entitlementsOverThreshold: [...hotEntitlements.values()].reduce((s, n) => s + n, 0),
  };
}
