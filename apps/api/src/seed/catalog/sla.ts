import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { SlaMetric, TicketType } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { logger } from '@/core/logger';
import { DEFAULT_BUSINESS_HOURS } from '@/lib/calendar';
import { INDIA_HOLIDAY_CALENDAR, holidaysFor } from '../holidays';
import { once } from './stamps';
import { tombstonedKeys } from './tombstones';

/**
 * The SLA defaults of an MSP & MSSP service provider (catalog defaults batch,
 * commit 2): three business calendars, four SLA policies and three approval
 * workflows, every one addressed by a stable `key` so the seed can insert what
 * is missing and never touch what exists. An administrator may rename, re-time
 * or re-target any of them; nothing here updates an existing row.
 *
 * Policies (plan section 3.4): `gold_24x7` and `silver_24x7` run every clock on
 * calendar time (`calendarTime: true` on every target), so a contract's
 * support-hours calendar cannot downgrade them; `gold_9x5` and `standard_9x5`
 * run every clock, P1 included, in business hours on the policy's calendar (the
 * contract's support-hours calendar wins when it carries one, which is the
 * per-customer hours mechanism). Minutes are working minutes on the resolved
 * calendar: on the seeded 09:00-18:00 calendar 1 business hour is 60 and
 * 1 business day is 540. `standard_9x5` is the platform default, taken only
 * when no active default exists. Warning thresholds: 60 % on the Gold P1/P2
 * resolution rows, 70 % on Silver's, 75 % everywhere else (Q20).
 *
 * Upgraded installations (plan section 4.3): the stamp `catalog_keys_v1`
 * back-fills the keys on the legacy rows by name, one row per key, skipping and
 * logging a name several rows share; the stamp `legacy_policies_v1` deactivates
 * the three legacy policies when nothing references them, never the default,
 * never a delete. A fresh database never sees a legacy row.
 */

export type PriorityKey = 'p1' | 'p2' | 'p3' | 'p4' | 'p5';

export interface TargetSpec {
  ticketType: TicketType;
  /** The priority option key, or null for the any-priority row. */
  priority: PriorityKey | null;
  metric: SlaMetric;
  minutes: number;
  /** 75 unless the row says otherwise. */
  warnPct?: number;
}

export interface PolicySpec {
  key: string;
  name: string;
  description: string;
  calendarKey: string;
  /** Carry the India Public Holidays calendar (the 9x5 pair); the 24x7 pair runs through holidays. */
  holidayCalendar: boolean;
  /** Every target runs on calendar time (the 24x7 pair). */
  calendarTime: boolean;
  /** Becomes `isDefault` only when no active default exists. */
  platformDefault: boolean;
  targets: TargetSpec[];
}

export interface CalendarSpec {
  key: string;
  name: string;
  description: string;
  timezone: string;
  is24x7: boolean;
  hours: Record<string, [string, string][]>;
  /** Carry the India Public Holidays calendar. */
  holidayCalendar: boolean;
  /** Becomes the default calendar only when none exists. */
  platformDefault: boolean;
}

export interface WorkflowSpec {
  key: string;
  name: string;
  description: string;
  steps: Record<string, unknown>[];
}

export const CALENDAR_SPECS: readonly CalendarSpec[] = [
  { key: 'cal_24x7', name: '24x7', description: 'Round-the-clock coverage', timezone: 'Asia/Kolkata', is24x7: true, hours: {}, holidayCalendar: false, platformDefault: true },
  { key: 'cal_business_9x5', name: 'Business Hours (Mon-Fri 09:00-18:00 IST)', description: 'Standard business hours', timezone: 'Asia/Kolkata', is24x7: false, hours: DEFAULT_BUSINESS_HOURS, holidayCalendar: true, platformDefault: false },
  {
    key: 'cal_extended',
    name: 'Extended Hours (Mon-Sat 08:00-20:00 IST)',
    description: 'Extended support window',
    timezone: 'Asia/Kolkata',
    is24x7: false,
    hours: { mon: [['08:00', '20:00']], tue: [['08:00', '20:00']], wed: [['08:00', '20:00']], thu: [['08:00', '20:00']], fri: [['08:00', '20:00']], sat: [['08:00', '20:00']] },
    holidayCalendar: true,
    platformDefault: false,
  },
];

/** One incident priority row: acknowledgement, response, restoration and resolution minutes (null = no clock). */
function incident(priority: PriorityKey, ack: number | null, resp: number, rest: number | null, res: number, resWarn?: number): TargetSpec[] {
  const rows: TargetSpec[] = [];
  if (ack !== null) rows.push({ ticketType: 'incident', priority, metric: 'acknowledgement', minutes: ack });
  rows.push({ ticketType: 'incident', priority, metric: 'response', minutes: resp });
  if (rest !== null) rows.push({ ticketType: 'incident', priority, metric: 'restoration', minutes: rest });
  rows.push({ ticketType: 'incident', priority, metric: 'resolution', minutes: res, ...(resWarn ? { warnPct: resWarn } : {}) });
  return rows;
}

/** The any-priority response and resolution rows of a request or a problem. */
function anyPriority(ticketType: 'request' | 'problem', resp: number, res: number): TargetSpec[] {
  return [
    { ticketType, priority: null, metric: 'response', minutes: resp },
    { ticketType, priority: null, metric: 'resolution', minutes: res },
  ];
}

export const POLICY_SPECS: readonly PolicySpec[] = [
  {
    key: 'gold_24x7',
    name: 'Gold 24x7',
    description: "Gold 24x7: every clock runs round the clock regardless of the contract's support hours; P1 restored in 2 hours and resolved in 4.",
    calendarKey: 'cal_24x7',
    holidayCalendar: false,
    calendarTime: true,
    platformDefault: false,
    targets: [
      ...incident('p1', 10, 15, 120, 240, 60),
      ...incident('p2', 15, 30, 240, 480, 60),
      ...incident('p3', null, 60, null, 1440),
      ...incident('p4', null, 240, null, 2880),
      ...incident('p5', null, 480, null, 7200),
      ...anyPriority('request', 60, 1440),
      ...anyPriority('problem', 1440, 43200),
    ],
  },
  {
    key: 'silver_24x7',
    name: 'Silver 24x7',
    description: "Silver 24x7: every clock runs round the clock regardless of the contract's support hours; P1 restored in 4 hours and resolved in 8.",
    calendarKey: 'cal_24x7',
    holidayCalendar: false,
    calendarTime: true,
    platformDefault: false,
    targets: [
      ...incident('p1', 15, 30, 240, 480, 70),
      ...incident('p2', 30, 60, 480, 960, 70),
      ...incident('p3', null, 120, null, 2880),
      ...incident('p4', null, 480, null, 4320),
      ...incident('p5', null, 1440, null, 10080),
      ...anyPriority('request', 240, 2880),
      ...anyPriority('problem', 1440, 43200),
    ],
  },
  {
    key: 'gold_9x5',
    name: 'Gold 9x5',
    description: "Gold 9x5: every clock, P1 included, runs only in business hours on the policy's calendar; a P1 logged Friday 17:55 is due to be acknowledged Monday 09:05.",
    calendarKey: 'cal_business_9x5',
    holidayCalendar: true,
    calendarTime: false,
    platformDefault: false,
    targets: [
      ...incident('p1', 10, 15, 120, 240, 60),
      ...incident('p2', 15, 30, 240, 540, 60),
      ...incident('p3', null, 60, null, 1620),
      ...incident('p4', null, 240, null, 2700),
      ...incident('p5', null, 540, null, 5400),
      ...anyPriority('request', 60, 1080),
      ...anyPriority('problem', 540, 16200),
    ],
  },
  {
    key: 'standard_9x5',
    name: 'Standard 9x5',
    description: "Standard 9x5: every clock, P1 included, runs only in business hours on the policy's calendar; a P1 logged Friday 17:55 is due to be acknowledged Monday 09:25.",
    calendarKey: 'cal_business_9x5',
    holidayCalendar: true,
    calendarTime: false,
    platformDefault: true,
    targets: [
      ...incident('p1', 30, 60, 240, 480),
      ...incident('p2', 60, 120, 540, 1080),
      ...incident('p3', null, 240, null, 2700),
      ...incident('p4', null, 540, null, 5400),
      ...incident('p5', null, 1080, null, 10800),
      ...anyPriority('request', 60, 2700),
      ...anyPriority('problem', 540, 16200),
    ],
  },
];

export const CUSTOMER_APPROVAL_DESCRIPTION = 'Approved by an approver of the customer organisation (an administrator, or a user given the approval right).';

export const WORKFLOW_SPECS: readonly WorkflowSpec[] = [
  { key: 'customer_approval', name: 'Customer approval', description: CUSTOMER_APPROVAL_DESCRIPTION, steps: [{ name: 'Customer approval', approverType: 'customer_admin', required: 'any' }] },
  { key: 'service_manager_approval', name: 'Service manager approval', description: 'Approved by an MSP service manager.', steps: [{ name: 'Service manager', approverType: 'role', approverRef: 'service_manager', required: 'any' }] },
  { key: 'cab_approval', name: 'CAB approval', description: 'Change Advisory Board: NOC manager and service manager.', steps: [{ name: 'CAB', approverType: 'role', approverRef: 'noc_manager', required: 'any' }, { name: 'Service management', approverType: 'role', approverRef: 'service_manager', required: 'any' }] },
];

/** The three policies every installation seeded before this batch carries, by the name the old seed gave them. Never seeded again; the stamps act on rows that exist. */
export const LEGACY_POLICY_NAMES: Readonly<Record<string, string>> = {
  standard_sla: 'Standard SLA',
  premium_24x7_sla: 'Premium 24x7 SLA',
  business_hours_sla: 'Business Hours SLA',
};
export const LEGACY_POLICY_KEYS = Object.keys(LEGACY_POLICY_NAMES);

export const CATALOG_KEYS_STAMP = 'catalog_keys_v1';
export const LEGACY_POLICIES_STAMP = 'legacy_policies_v1';

// ---------------------------------------------------------------- helpers

async function optionId(tx: Tx, type: string, key: string): Promise<string | null> {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  return row?.id ?? null;
}

/** The India Public Holidays calendar, created once with the seed year and the next (select-then-insert on its name: the table has no key). */
async function ensureIndiaHolidayCalendar(tx: Tx): Promise<string> {
  const [existing] = await tx.select({ id: schema.holidayCalendars.id }).from(schema.holidayCalendars).where(eq(schema.holidayCalendars.name, INDIA_HOLIDAY_CALENDAR)).orderBy(schema.holidayCalendars.createdAt).limit(1);
  if (existing) return existing.id;
  const [hol] = await tx.insert(schema.holidayCalendars).values({ name: INDIA_HOLIDAY_CALENDAR, country: 'IN' }).returning({ id: schema.holidayCalendars.id });
  const year = new Date().getUTCFullYear();
  for (const h of holidaysFor([year, year + 1])) await tx.insert(schema.holidays).values({ calendarId: hol.id, date: h.date, name: h.name }).onConflictDoNothing();
  return hol.id;
}

type BackfillOutcome = 'set' | 'none' | 'ambiguous' | 'taken';

/**
 * Gives `key` to the one unkeyed row of `table` that `match` selects. Several
 * matching rows (none of the three `name` columns is unique) are skipped and
 * reported, because keying one of them would be a guess and keying both would
 * violate the partial unique index and abort the seed; a key already present on
 * some row (an administrator's own, or an earlier run) is left alone.
 */
async function backfillKey(tx: Tx, table: PgTable, key: string, match: SQL): Promise<BackfillOutcome> {
  const taken = await tx.execute(sql`SELECT id FROM ${table} WHERE key = ${key} LIMIT 1`);
  if (taken.rows.length) return 'taken';
  const rows = await tx.execute(sql`SELECT id FROM ${table} WHERE key IS NULL AND (${match}) ORDER BY created_at ASC LIMIT 2`);
  if (!rows.rows.length) return 'none';
  if (rows.rows.length > 1) return 'ambiguous';
  await tx.execute(sql`UPDATE ${table} SET key = ${key} WHERE id = ${String((rows.rows[0] as { id: string }).id)}::uuid`);
  return 'set';
}

/**
 * Stamp `catalog_keys_v1`: back-fills `business_calendars.key`, `sla_policies.key`
 * and `approval_workflows.key` on the rows the old seed created, by exact seed
 * name (`cal_24x7` by `is24x7 AND isDefault` first, since "24x7" is a name
 * anyone would pick, then by `is24x7 AND name = '24x7'` when the default had
 * been moved). Runs once; a fresh database has no unkeyed rows and the stamp
 * records nothing.
 */
export async function applyCatalogKeysUpgrade(tx: Tx) {
  return once(tx, CATALOG_KEYS_STAMP, async () => {
    const set: string[] = [];
    /** Names several unkeyed rows share: none keyed, logged below. */
    const ambiguous: string[] = [];
    /** Keys already present on a row (an administrator's own, or a run before the stamp table existed): left alone. */
    const alreadyKeyed: string[] = [];
    const record = (key: string, outcome: BackfillOutcome) => {
      if (outcome === 'set') set.push(key);
      else if (outcome === 'ambiguous') ambiguous.push(key);
      else if (outcome === 'taken') alreadyKeyed.push(key);
    };
    for (const c of CALENDAR_SPECS) {
      if (!c.is24x7) {
        record(c.key, await backfillKey(tx, schema.businessCalendars, c.key, sql`name = ${c.name}`));
        continue;
      }
      // The legacy 24x7 calendar was the default; when an administrator moved the
      // default to another calendar before this release, the row is found by its
      // seed name instead, so no second "24x7" calendar is inserted beside it.
      let outcome = await backfillKey(tx, schema.businessCalendars, c.key, sql`is_24x7 = true AND is_default = true`);
      if (outcome === 'none') outcome = await backfillKey(tx, schema.businessCalendars, c.key, sql`is_24x7 = true AND name = ${c.name}`);
      record(c.key, outcome);
    }
    for (const [key, name] of Object.entries(LEGACY_POLICY_NAMES)) record(key, await backfillKey(tx, schema.slaPolicies, key, sql`name = ${name}`));
    for (const w of WORKFLOW_SPECS) record(w.key, await backfillKey(tx, schema.approvalWorkflows, w.key, sql`name = ${w.name}`));
    for (const key of ambiguous) logger.warn({ key }, 'seed: several rows share the legacy name of this key; none keyed (rename or delete the duplicates to make the default addressable)');
    return { set, ambiguous, alreadyKeyed };
  });
}

// ---------------------------------------------------------------- insert-if-missing by key

export interface KeyedSeedResult {
  inserted: string[];
  total: number;
}

/** Inserts the calendars missing by key; `isDefault` only while no default calendar exists; tombstoned keys stay deleted. */
export async function seedCalendarsByKey(tx: Tx): Promise<KeyedSeedResult> {
  const dead = await tombstonedKeys(tx, 'business_calendars');
  const existing = new Set((await tx.select({ key: schema.businessCalendars.key }).from(schema.businessCalendars).where(inArray(schema.businessCalendars.key, CALENDAR_SPECS.map((c) => c.key)))).map((r) => r.key));
  const inserted: string[] = [];
  let holidayCalendarId: string | null = null;
  for (const c of CALENDAR_SPECS) {
    if (existing.has(c.key) || dead.has(c.key)) continue;
    if (c.holidayCalendar && !holidayCalendarId) holidayCalendarId = await ensureIndiaHolidayCalendar(tx);
    const [hasDefault] = await tx.select({ id: schema.businessCalendars.id }).from(schema.businessCalendars).where(eq(schema.businessCalendars.isDefault, true)).limit(1);
    await tx.insert(schema.businessCalendars).values({
      key: c.key,
      name: c.name,
      description: c.description,
      timezone: c.timezone,
      is24x7: c.is24x7,
      hours: c.hours,
      holidayCalendarId: c.holidayCalendar ? holidayCalendarId : null,
      isDefault: c.platformDefault && !hasDefault,
    });
    inserted.push(c.key);
  }
  return { inserted, total: CALENDAR_SPECS.length };
}

/**
 * Inserts the policies missing by key with their targets. `standard_9x5` takes
 * `isDefault` only when no active default exists, so an upgraded installation
 * keeps the default its administrator chose; a policy that exists is never
 * touched, targets included; tombstoned keys stay deleted. The holiday calendar
 * of the 9x5 pair is India Public Holidays; the 24x7 pair carries none.
 */
export async function seedSlaPoliciesByKey(tx: Tx): Promise<KeyedSeedResult> {
  const dead = await tombstonedKeys(tx, 'sla_policies');
  const existing = new Set((await tx.select({ key: schema.slaPolicies.key }).from(schema.slaPolicies).where(inArray(schema.slaPolicies.key, POLICY_SPECS.map((p) => p.key)))).map((r) => r.key));
  const missing = POLICY_SPECS.filter((p) => !existing.has(p.key) && !dead.has(p.key));
  if (!missing.length) return { inserted: [], total: POLICY_SPECS.length };
  const calendars = new Map((await tx.select({ id: schema.businessCalendars.id, key: schema.businessCalendars.key }).from(schema.businessCalendars).where(inArray(schema.businessCalendars.key, CALENDAR_SPECS.map((c) => c.key)))).map((c) => [c.key, c.id]));
  const priorities: Partial<Record<PriorityKey, string>> = {};
  for (const k of ['p1', 'p2', 'p3', 'p4', 'p5'] as const) {
    const id = await optionId(tx, 'ticket_priority', k);
    if (!id) throw new Error(`default seed: the priority ${k} is not seeded`);
    priorities[k] = id;
  }
  let holidayCalendarId: string | null = null;
  const inserted: string[] = [];
  for (const p of missing) {
    if (p.holidayCalendar && !holidayCalendarId) holidayCalendarId = await ensureIndiaHolidayCalendar(tx);
    const [activeDefault] = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(and(eq(schema.slaPolicies.isDefault, true), eq(schema.slaPolicies.isActive, true))).limit(1);
    // A tombstoned or renamed calendar leaves the policy on the default calendar (`resolveCalendar` falls back to it); the seed says so.
    const calendarId = calendars.get(p.calendarKey) ?? null;
    if (!calendarId) logger.warn({ policy: p.key, calendar: p.calendarKey }, 'seed: the policy calendar is missing; the policy falls back to the default calendar');
    const [row] = await tx
      .insert(schema.slaPolicies)
      .values({ key: p.key, name: p.name, description: p.description, calendarId, holidayCalendarId: p.holidayCalendar ? holidayCalendarId : null, isDefault: p.platformDefault && !activeDefault, isActive: true })
      .returning({ id: schema.slaPolicies.id });
    await tx.insert(schema.slaTargets).values(
      p.targets.map((t) => ({ policyId: row.id, ticketType: t.ticketType, priorityId: t.priority ? priorities[t.priority]! : null, metric: t.metric, minutes: t.minutes, warnPct: t.warnPct ?? 75, calendarTime: p.calendarTime })),
    );
    inserted.push(p.key);
  }
  return { inserted, total: POLICY_SPECS.length };
}

/** Inserts the approval workflows missing by key; tombstoned keys stay deleted. */
export async function seedApprovalWorkflowsByKey(tx: Tx): Promise<KeyedSeedResult> {
  const dead = await tombstonedKeys(tx, 'approval_workflows');
  const existing = new Set((await tx.select({ key: schema.approvalWorkflows.key }).from(schema.approvalWorkflows).where(inArray(schema.approvalWorkflows.key, WORKFLOW_SPECS.map((w) => w.key)))).map((r) => r.key));
  const inserted: string[] = [];
  for (const w of WORKFLOW_SPECS) {
    if (existing.has(w.key) || dead.has(w.key)) continue;
    await tx.insert(schema.approvalWorkflows).values({ key: w.key, name: w.name, description: w.description, steps: w.steps, isActive: true });
    inserted.push(w.key);
  }
  return { inserted, total: WORKFLOW_SPECS.length };
}

// ---------------------------------------------------------------- legacy policies

/** Everything that can hold a policy: contracts, contract services, services, catalog items and tickets. */
export async function policyUsageCounts(tx: Tx, policyId: string): Promise<{ contracts: number; contractServices: number; services: number; catalogItems: number; tickets: number }> {
  const count = async (q: Promise<{ n: number }[]>) => (await q)[0]?.n ?? 0;
  const n = sql<number>`count(*)::int`;
  return {
    contracts: await count(tx.select({ n }).from(schema.contracts).where(eq(schema.contracts.slaPolicyId, policyId))),
    contractServices: await count(tx.select({ n }).from(schema.contractServices).where(eq(schema.contractServices.slaPolicyId, policyId))),
    services: await count(tx.select({ n }).from(schema.services).where(eq(schema.services.defaultSlaPolicyId, policyId))),
    catalogItems: await count(tx.select({ n }).from(schema.catalogItems).where(eq(schema.catalogItems.slaPolicyId, policyId))),
    tickets: await count(tx.select({ n }).from(schema.tickets).where(eq(schema.tickets.slaPolicyId, policyId))),
  };
}

/**
 * Stamp `legacy_policies_v1`: deactivates the three legacy policies when nothing
 * references them, once. The default policy is never deactivated (the same guard
 * `updatePolicy` applies), nothing is deleted, and a legacy policy an
 * administrator re-activates later stays active because the stamp never runs
 * again. Runs after the four policies are in, so an installation that kept
 * `Standard SLA` as its default keeps it and `standard_9x5` loads beside it.
 */
export async function applyLegacyPoliciesUpgrade(tx: Tx) {
  return once(tx, LEGACY_POLICIES_STAMP, async () => {
    const rows = await tx.select({ id: schema.slaPolicies.id, key: schema.slaPolicies.key, isDefault: schema.slaPolicies.isDefault, isActive: schema.slaPolicies.isActive }).from(schema.slaPolicies).where(inArray(schema.slaPolicies.key, LEGACY_POLICY_KEYS));
    const deactivated: string[] = [];
    const kept: { key: string; reason: string }[] = [];
    for (const r of rows) {
      const key = r.key!;
      if (!r.isActive) continue;
      if (r.isDefault) {
        kept.push({ key, reason: 'default' });
        continue;
      }
      const usage = await policyUsageCounts(tx, r.id);
      const used = Object.entries(usage).filter(([, n]) => n > 0).map(([what, n]) => `${n} ${what}`);
      if (used.length) {
        kept.push({ key, reason: used.join(', ') });
        continue;
      }
      await tx.update(schema.slaPolicies).set({ isActive: false, updatedAt: new Date() }).where(eq(schema.slaPolicies.id, r.id));
      deactivated.push(key);
    }
    return { deactivated, kept };
  });
}
