import { eq, and, asc, sql, inArray, gte, lte, desc } from 'drizzle-orm';
import { SLA_METRICS, TICKET_TYPES, WAITING_ON, type SlaMetric, type TicketType, type WaitingOn } from '@itsm/shared';
import type { Ctx } from '@/core/context';
import { schema } from '@/db/client';
import { NotFoundError, ValidationError, ConflictError, ForbiddenError } from '@/core/errors';
import { diffChanges } from '@/core/audit';
import { addWorkingMinutes, workingDayMinutes, formatTarget, CALENDAR_24X7, type CalendarDef } from '@/lib/calendar';
import { tombstone } from '@/seed/catalog/tombstones';
import { loadFulfilmentClass, fulfilmentMinutes } from './engine';
import { contractStatusOptions, statusDisplay, sequential } from '@/modules/contracts/common';
import { resolutionCompliance } from './compliance';
import { toDay, addDays, daysBetween } from '@/modules/reports/dates';
import { custCond, socCond, isCustomerUser } from '@/modules/dashboards/common';

/**
 * SLA policy administration: policies, targets (ticket type x priority x metric),
 * pause statuses, preview and compliance reporting. The runtime engine that
 * attaches SLAs to tickets lives in ./engine.ts and policy selection in ./select.ts.
 */

export interface TargetInput {
  ticketType: TicketType;
  priorityId: string | null;
  metric: SlaMetric;
  minutes: number;
  warnPct?: number;
  calendarTime?: boolean;
}

export interface PolicyInput {
  name: string;
  description?: string | null;
  calendarId?: string | null;
  holidayCalendarId?: string | null;
  isDefault?: boolean;
  isActive?: boolean;
  /** The clocks a wait stops (a subset of SLA_METRICS; the default is resolution and restoration). */
  pauseMetrics?: SlaMetric[];
  /** The parties whose wait stops them (a subset of WAITING_ON; the default is every party but an internal hold). */
  pauseWaitingOn?: WaitingOn[];
  targets?: TargetInput[];
}

export interface PolicyUsage {
  contracts: number;
  contractServices: number;
  catalogItems: number;
  services: number;
  tickets: number;
}

// ---------------------------------------------------------------- validation

export function validateTargets(targets: TargetInput[]) {
  const seen = new Set<string>();
  for (const t of targets) {
    if (!(TICKET_TYPES as readonly string[]).includes(t.ticketType)) throw new ValidationError(`Unknown ticket type: ${t.ticketType}`);
    if (!(SLA_METRICS as readonly string[]).includes(t.metric)) throw new ValidationError(`Unknown SLA metric: ${t.metric}`);
    if (!Number.isInteger(t.minutes) || t.minutes <= 0) throw new ValidationError(`Target for ${t.ticketType}/${t.metric} must be a positive number of minutes`);
    if (t.warnPct !== undefined && (t.warnPct < 1 || t.warnPct > 100)) throw new ValidationError('Warning threshold must be between 1 and 100 percent');
    const key = `${t.ticketType}|${t.priorityId ?? 'any'}|${t.metric}`;
    if (seen.has(key)) throw new ValidationError(`Duplicate target for ${t.ticketType} / ${t.priorityId ? 'priority ' + t.priorityId : 'any priority'} / ${t.metric}`);
    seen.add(key);
  }
}

/** The two pause fields: each a list of known values, deduplicated in the order given; a bad value is named. */
function validatePauseRule(input: Pick<PolicyInput, 'pauseMetrics' | 'pauseWaitingOn'>) {
  const check = <T extends string>(values: readonly string[] | undefined, allowed: readonly T[], field: string, one: string): T[] | undefined => {
    if (values === undefined) return undefined;
    if (!Array.isArray(values)) throw new ValidationError(`${field} must be a list of ${allowed.join(', ')}`);
    for (const v of values) if (!(allowed as readonly string[]).includes(String(v))) throw new ValidationError(`Unknown ${one} in ${field}: ${String(v)} (one of ${allowed.join(', ')})`);
    return [...new Set(values as T[])];
  };
  return { pauseMetrics: check(input.pauseMetrics, SLA_METRICS, 'Clocks that pause', 'clock'), pauseWaitingOn: check(input.pauseWaitingOn, WAITING_ON, 'Waits that pause', 'party') };
}

async function assertPriorityIds(ctx: Ctx, targets: TargetInput[]) {
  const ids = [...new Set(targets.map((t) => t.priorityId).filter((x): x is string => !!x))];
  if (!ids.length) return;
  const rows = await ctx.tx.select({ id: schema.configOptions.id, type: schema.configOptions.type }).from(schema.configOptions).where(inArray(schema.configOptions.id, ids));
  for (const id of ids) {
    const row = rows.find((r) => r.id === id);
    if (!row || row.type !== 'ticket_priority') throw new ValidationError('Targets must reference ticket priorities');
  }
}

// ---------------------------------------------------------------- read

async function loadExtras(ctx: Ctx, policyIds: string[]) {
  if (!policyIds.length) return { targets: [], pauses: [], usage: new Map<string, PolicyUsage>(), defaultDayMinutes: 1440 };
  const [targets, pauses, contracts, contractServices, catalogItems, services, tickets, defaultCalendar] = await Promise.all([
    ctx.tx
      .select({
        id: schema.slaTargets.id,
        policyId: schema.slaTargets.policyId,
        ticketType: schema.slaTargets.ticketType,
        priorityId: schema.slaTargets.priorityId,
        priorityLabel: schema.configOptions.label,
        priorityLevel: schema.configOptions.level,
        metric: schema.slaTargets.metric,
        minutes: schema.slaTargets.minutes,
        warnPct: schema.slaTargets.warnPct,
        calendarTime: schema.slaTargets.calendarTime,
      })
      .from(schema.slaTargets)
      .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.slaTargets.priorityId))
      .where(inArray(schema.slaTargets.policyId, policyIds))
      .orderBy(asc(schema.slaTargets.ticketType), asc(schema.configOptions.level), asc(schema.slaTargets.metric)),
    ctx.tx
      .select({ policyId: schema.slaPauseStatuses.policyId, statusId: schema.slaPauseStatuses.statusId, label: schema.configOptions.label })
      .from(schema.slaPauseStatuses)
      .innerJoin(schema.configOptions, eq(schema.configOptions.id, schema.slaPauseStatuses.statusId))
      .where(inArray(schema.slaPauseStatuses.policyId, policyIds)),
    ctx.tx.select({ policyId: schema.contracts.slaPolicyId, count: sql<number>`count(*)::int` }).from(schema.contracts).where(inArray(schema.contracts.slaPolicyId, policyIds)).groupBy(schema.contracts.slaPolicyId),
    ctx.tx.select({ policyId: schema.contractServices.slaPolicyId, count: sql<number>`count(*)::int` }).from(schema.contractServices).where(inArray(schema.contractServices.slaPolicyId, policyIds)).groupBy(schema.contractServices.slaPolicyId),
    ctx.tx.select({ policyId: schema.catalogItems.slaPolicyId, count: sql<number>`count(*)::int` }).from(schema.catalogItems).where(inArray(schema.catalogItems.slaPolicyId, policyIds)).groupBy(schema.catalogItems.slaPolicyId),
    ctx.tx.select({ policyId: schema.services.defaultSlaPolicyId, count: sql<number>`count(*)::int` }).from(schema.services).where(inArray(schema.services.defaultSlaPolicyId, policyIds)).groupBy(schema.services.defaultSlaPolicyId),
    ctx.tx.select({ policyId: schema.tickets.slaPolicyId, count: sql<number>`count(*)::int` }).from(schema.tickets).where(inArray(schema.tickets.slaPolicyId, policyIds)).groupBy(schema.tickets.slaPolicyId),
    ctx.tx.select({ is24x7: schema.businessCalendars.is24x7, hours: schema.businessCalendars.hours }).from(schema.businessCalendars).where(eq(schema.businessCalendars.isDefault, true)).limit(1),
  ]);
  // A policy without a calendar runs on the default calendar (`resolveCalendar`), so its figures print in that calendar's day length.
  const defaultDayMinutes = defaultCalendar[0] ? workingDayMinutes(defaultCalendar[0]) : 1440;
  const usage = new Map<string, PolicyUsage>();
  for (const id of policyIds) {
    usage.set(id, {
      contracts: contracts.find((c) => c.policyId === id)?.count ?? 0,
      contractServices: contractServices.find((c) => c.policyId === id)?.count ?? 0,
      catalogItems: catalogItems.find((c) => c.policyId === id)?.count ?? 0,
      services: services.find((c) => c.policyId === id)?.count ?? 0,
      tickets: tickets.find((c) => c.policyId === id)?.count ?? 0,
    });
  }
  return { targets, pauses, usage, defaultDayMinutes };
}

function policySelect() {
  return {
    id: schema.slaPolicies.id,
    key: schema.slaPolicies.key,
    name: schema.slaPolicies.name,
    description: schema.slaPolicies.description,
    calendarId: schema.slaPolicies.calendarId,
    calendarName: schema.businessCalendars.name,
    calendarIs24x7: schema.businessCalendars.is24x7,
    calendarHours: schema.businessCalendars.hours,
    calendarTimezone: schema.businessCalendars.timezone,
    holidayCalendarId: schema.slaPolicies.holidayCalendarId,
    holidayCalendarName: schema.holidayCalendars.name,
    isDefault: schema.slaPolicies.isDefault,
    isActive: schema.slaPolicies.isActive,
    pauseMetrics: schema.slaPolicies.pauseMetrics,
    pauseWaitingOn: schema.slaPolicies.pauseWaitingOn,
    createdAt: schema.slaPolicies.createdAt,
    updatedAt: schema.slaPolicies.updatedAt,
  };
}

export interface TargetSummaryRow {
  priorityId: string | null;
  priorityLabel: string;
  priorityLevel: number | null;
  response: number | null;
  resolution: number | null;
  /** The same figures printed in the units of the policy's calendar ("4 bh", "3 bd", "4h", "2 days"), through `formatTarget`. */
  responseText: string | null;
  resolutionText: string | null;
}

/**
 * Incident response/resolution minutes per priority, the figures a contract
 * manager compares policies by. `dayMinutes` is the working day of the policy's
 * calendar (`workingDayMinutes`), so "1620 working minutes" reads "3 bd" on the
 * 9-hour calendar and a calendar-time target reads "1d 3h" whatever the calendar.
 */
export function targetSummary(targets: { ticketType: string; priorityId: string | null; priorityLabel: string | null; priorityLevel: number | null; metric: string; minutes: number; calendarTime?: boolean }[], dayMinutes = 1440): TargetSummaryRow[] {
  const rows = new Map<string, TargetSummaryRow>();
  for (const t of targets) {
    if (t.ticketType !== 'incident') continue;
    const key = t.priorityId ?? 'any';
    const row = rows.get(key) ?? { priorityId: t.priorityId, priorityLabel: t.priorityLabel ?? 'Any priority', priorityLevel: t.priorityId ? t.priorityLevel : null, response: null, resolution: null, responseText: null, resolutionText: null };
    const text = formatTarget(t.minutes, dayMinutes, t.calendarTime ?? false);
    if (t.metric === 'response') {
      row.response = t.minutes;
      row.responseText = text;
    }
    if (t.metric === 'resolution') {
      row.resolution = t.minutes;
      row.resolutionText = text;
    }
    rows.set(key, row);
  }
  // priority-specific rows by level, the "any priority" fallback last
  return [...rows.values()].sort((a, b) => (a.priorityLevel ?? Number.MAX_SAFE_INTEGER) - (b.priorityLevel ?? Number.MAX_SAFE_INTEGER) || a.priorityLabel.localeCompare(b.priorityLabel));
}

function decorate<T extends { id: string; calendarId: string | null; calendarIs24x7: boolean | null; calendarHours: Record<string, [string, string][]> | null }>(row: T, extras: Awaited<ReturnType<typeof loadExtras>>) {
  const targets = extras.targets.filter((t) => t.policyId === row.id);
  // The working day the policy's figures are printed in: its own calendar's, else the default calendar's (where the clocks fall back to).
  const dayMinutes = row.calendarId && row.calendarIs24x7 !== null ? workingDayMinutes({ is24x7: row.calendarIs24x7, hours: row.calendarHours ?? {} }) : extras.defaultDayMinutes;
  return {
    ...row,
    dayMinutes,
    targets: targets.map(({ policyId: _p, ...t }) => t),
    targetSummary: targetSummary(targets, dayMinutes),
    pauseStatusIds: extras.pauses.filter((p) => p.policyId === row.id).map((p) => p.statusId),
    pauseStatuses: extras.pauses.filter((p) => p.policyId === row.id).map((p) => ({ id: p.statusId, label: p.label })),
    usage: extras.usage.get(row.id) ?? { contracts: 0, contractServices: 0, catalogItems: 0, services: 0, tickets: 0 },
  };
}

export async function listPolicies(ctx: Ctx) {
  const rows = await ctx.tx
    .select(policySelect())
    .from(schema.slaPolicies)
    .leftJoin(schema.businessCalendars, eq(schema.businessCalendars.id, schema.slaPolicies.calendarId))
    .leftJoin(schema.holidayCalendars, eq(schema.holidayCalendars.id, schema.slaPolicies.holidayCalendarId))
    .orderBy(desc(schema.slaPolicies.isDefault), asc(schema.slaPolicies.name));
  const extras = await loadExtras(ctx, rows.map((r) => r.id));
  return { items: rows.map((r) => decorate(r, extras)) };
}

export async function getPolicy(ctx: Ctx, id: string) {
  const [row] = await ctx.tx
    .select(policySelect())
    .from(schema.slaPolicies)
    .leftJoin(schema.businessCalendars, eq(schema.businessCalendars.id, schema.slaPolicies.calendarId))
    .leftJoin(schema.holidayCalendars, eq(schema.holidayCalendars.id, schema.slaPolicies.holidayCalendarId))
    .where(eq(schema.slaPolicies.id, id))
    .limit(1);
  if (!row) throw new NotFoundError('SLA policy');
  const extras = await loadExtras(ctx, [id]);
  return decorate(row, extras);
}

// ---------------------------------------------------------------- write

async function assertCalendars(ctx: Ctx, calendarId?: string | null, holidayCalendarId?: string | null) {
  if (calendarId) {
    const [c] = await ctx.tx.select({ id: schema.businessCalendars.id }).from(schema.businessCalendars).where(eq(schema.businessCalendars.id, calendarId)).limit(1);
    if (!c) throw new ValidationError('Business calendar not found');
  }
  if (holidayCalendarId) {
    const [c] = await ctx.tx.select({ id: schema.holidayCalendars.id }).from(schema.holidayCalendars).where(eq(schema.holidayCalendars.id, holidayCalendarId)).limit(1);
    if (!c) throw new ValidationError('Holiday calendar not found');
  }
}

async function insertTargets(ctx: Ctx, policyId: string, targets: TargetInput[]) {
  if (!targets.length) return;
  await ctx.tx.insert(schema.slaTargets).values(
    targets.map((t) => ({ policyId, ticketType: t.ticketType, priorityId: t.priorityId ?? null, metric: t.metric, minutes: t.minutes, warnPct: t.warnPct ?? 75, calendarTime: t.calendarTime ?? false })),
  );
}

export async function createPolicy(ctx: Ctx, input: PolicyInput) {
  const targets = input.targets ?? [];
  validateTargets(targets);
  await assertPriorityIds(ctx, targets);
  await assertCalendars(ctx, input.calendarId, input.holidayCalendarId);
  const pause = validatePauseRule(input);
  if (input.isDefault) await ctx.tx.update(schema.slaPolicies).set({ isDefault: false, updatedAt: new Date() }).where(eq(schema.slaPolicies.isDefault, true));
  const [row] = await ctx.tx
    .insert(schema.slaPolicies)
    .values({ name: input.name, description: input.description ?? null, calendarId: input.calendarId ?? null, holidayCalendarId: input.holidayCalendarId ?? null, isDefault: input.isDefault ?? false, isActive: input.isActive ?? true, ...(pause.pauseMetrics ? { pauseMetrics: pause.pauseMetrics } : {}), ...(pause.pauseWaitingOn ? { pauseWaitingOn: pause.pauseWaitingOn } : {}) })
    .returning();
  await insertTargets(ctx, row.id, targets);
  await ctx.audit({ entityType: 'sla_policy', entityId: row.id, entityLabel: row.name, action: 'create', metadata: { targets: targets.length, isDefault: row.isDefault } });
  return getPolicy(ctx, row.id);
}

export async function updatePolicy(ctx: Ctx, id: string, patch: Partial<Omit<PolicyInput, 'targets'>>) {
  const [before] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, id)).limit(1);
  if (!before) throw new NotFoundError('SLA policy');
  await assertCalendars(ctx, patch.calendarId, patch.holidayCalendarId);
  if (patch.isDefault === false && before.isDefault) throw new ValidationError('Make another policy the default instead of unsetting this one');
  if (patch.isActive === false && before.isDefault) throw new ValidationError('The default policy cannot be deactivated');
  if (patch.isDefault && !before.isDefault) await ctx.tx.update(schema.slaPolicies).set({ isDefault: false, updatedAt: new Date() }).where(eq(schema.slaPolicies.isDefault, true));
  const values: Partial<typeof schema.slaPolicies.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) values.name = patch.name;
  if (patch.description !== undefined) values.description = patch.description;
  if (patch.calendarId !== undefined) values.calendarId = patch.calendarId;
  if (patch.holidayCalendarId !== undefined) values.holidayCalendarId = patch.holidayCalendarId;
  if (patch.isDefault !== undefined) values.isDefault = patch.isDefault;
  if (patch.isActive !== undefined) values.isActive = patch.isActive;
  const pause = validatePauseRule(patch);
  if (pause.pauseMetrics) values.pauseMetrics = pause.pauseMetrics;
  if (pause.pauseWaitingOn) values.pauseWaitingOn = pause.pauseWaitingOn;
  const [after] = await ctx.tx.update(schema.slaPolicies).set(values).where(eq(schema.slaPolicies.id, id)).returning();
  await ctx.audit({ entityType: 'sla_policy', entityId: id, entityLabel: after.name, action: 'update', changes: diffChanges(before as Record<string, unknown>, values as Record<string, unknown>) });
  return getPolicy(ctx, id);
}

export async function replaceTargets(ctx: Ctx, id: string, targets: TargetInput[]) {
  const [policy] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, id)).limit(1);
  if (!policy) throw new NotFoundError('SLA policy');
  validateTargets(targets);
  await assertPriorityIds(ctx, targets);
  const before = await ctx.tx.select({ count: sql<number>`count(*)::int` }).from(schema.slaTargets).where(eq(schema.slaTargets.policyId, id));
  await ctx.tx.delete(schema.slaTargets).where(eq(schema.slaTargets.policyId, id));
  await insertTargets(ctx, id, targets);
  await ctx.tx.update(schema.slaPolicies).set({ updatedAt: new Date() }).where(eq(schema.slaPolicies.id, id));
  await ctx.audit({ entityType: 'sla_policy', entityId: id, entityLabel: policy.name, action: 'targets.update', changes: { targets: { old: before[0]?.count ?? 0, new: targets.length } } });
  return getPolicy(ctx, id);
}

export async function setPauseStatuses(ctx: Ctx, id: string, statusIds: string[]) {
  const [policy] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, id)).limit(1);
  if (!policy) throw new NotFoundError('SLA policy');
  const ids = [...new Set(statusIds)];
  if (ids.length) {
    const rows = await ctx.tx.select({ id: schema.configOptions.id, type: schema.configOptions.type }).from(schema.configOptions).where(inArray(schema.configOptions.id, ids));
    if (rows.length !== ids.length || rows.some((r) => r.type !== 'ticket_status')) throw new ValidationError('Pause statuses must be ticket statuses');
  }
  const before = await ctx.tx.select({ statusId: schema.slaPauseStatuses.statusId }).from(schema.slaPauseStatuses).where(eq(schema.slaPauseStatuses.policyId, id));
  await ctx.tx.delete(schema.slaPauseStatuses).where(eq(schema.slaPauseStatuses.policyId, id));
  if (ids.length) await ctx.tx.insert(schema.slaPauseStatuses).values(ids.map((statusId) => ({ policyId: id, statusId })));
  await ctx.audit({ entityType: 'sla_policy', entityId: id, entityLabel: policy.name, action: 'pause_statuses.update', changes: { pauseStatuses: { old: before.map((b) => b.statusId), new: ids } } });
  return getPolicy(ctx, id);
}

export async function deletePolicy(ctx: Ctx, id: string) {
  const [policy] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, id)).limit(1);
  if (!policy) throw new NotFoundError('SLA policy');
  if (policy.isDefault) throw new ValidationError('The default SLA policy cannot be deleted. Make another policy the default first.');
  const { usage } = await loadExtras(ctx, [id]);
  const u = usage.get(id)!;
  const refs: string[] = [];
  if (u.contracts) refs.push(`${u.contracts} contract(s)`);
  if (u.contractServices) refs.push(`${u.contractServices} contract service(s)`);
  if (u.catalogItems) refs.push(`${u.catalogItems} catalog item(s)`);
  if (u.services) refs.push(`${u.services} service(s)`);
  if (u.tickets) refs.push(`${u.tickets} ticket(s)`);
  if (refs.length) throw new ConflictError(`This policy is referenced by ${refs.join(', ')}. Deactivate it instead.`);
  await ctx.tx.delete(schema.slaPolicies).where(eq(schema.slaPolicies.id, id));
  // A seeded policy stays deleted: the tombstone makes the keyed insert-if-missing skip it on the next start.
  if (policy.key) await tombstone(ctx.tx, 'sla_policies', policy.key, { deletedBy: ctx.user.id, name: policy.name });
  await ctx.audit({ entityType: 'sla_policy', entityId: id, entityLabel: policy.name, action: 'delete', metadata: { key: policy.key, tombstoned: !!policy.key } });
  return { deleted: true };
}

export async function clonePolicy(ctx: Ctx, id: string, name?: string) {
  const [policy] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, id)).limit(1);
  if (!policy) throw new NotFoundError('SLA policy');
  const targets = await ctx.tx.select().from(schema.slaTargets).where(eq(schema.slaTargets.policyId, id));
  const pauses = await ctx.tx.select().from(schema.slaPauseStatuses).where(eq(schema.slaPauseStatuses.policyId, id));
  const [row] = await ctx.tx
    .insert(schema.slaPolicies)
    .values({ name: name?.trim() || `Copy of ${policy.name}`, description: policy.description, calendarId: policy.calendarId, holidayCalendarId: policy.holidayCalendarId, isDefault: false, isActive: true, pauseMetrics: policy.pauseMetrics, pauseWaitingOn: policy.pauseWaitingOn })
    .returning();
  await insertTargets(ctx, row.id, targets.map((t) => ({ ticketType: t.ticketType, priorityId: t.priorityId, metric: t.metric, minutes: t.minutes, warnPct: t.warnPct, calendarTime: t.calendarTime })));
  if (pauses.length) await ctx.tx.insert(schema.slaPauseStatuses).values(pauses.map((p) => ({ policyId: row.id, statusId: p.statusId })));
  await ctx.audit({ entityType: 'sla_policy', entityId: row.id, entityLabel: row.name, action: 'clone', metadata: { sourceId: id } });
  return getPolicy(ctx, row.id);
}

// ---------------------------------------------------------------- preview

/** Resolves the calendar definition a policy uses (holidays included). Exported for the engine. */
export async function policyCalendar(ctx: Ctx, policy: { calendarId: string | null; holidayCalendarId: string | null }): Promise<{ def: CalendarDef; name: string; id: string | null }> {
  let cal: typeof schema.businessCalendars.$inferSelect | undefined;
  if (policy.calendarId) [cal] = await ctx.tx.select().from(schema.businessCalendars).where(eq(schema.businessCalendars.id, policy.calendarId)).limit(1);
  if (!cal) [cal] = await ctx.tx.select().from(schema.businessCalendars).where(eq(schema.businessCalendars.isDefault, true)).limit(1);
  if (!cal) return { def: CALENDAR_24X7, name: '24x7', id: null };
  const holidayCalendarId = policy.holidayCalendarId ?? cal.holidayCalendarId;
  const holidays = holidayCalendarId ? (await ctx.tx.select({ date: schema.holidays.date }).from(schema.holidays).where(eq(schema.holidays.calendarId, holidayCalendarId))).map((h) => h.date) : [];
  return { def: { timezone: cal.timezone, is24x7: cal.is24x7, hours: cal.hours, holidays }, name: cal.name, id: cal.id };
}

/** Picks the targets that apply to a ticket type/priority: priority-specific first, then "any priority". */
export function resolveTargets<T extends { ticketType: string; priorityId: string | null; metric: string }>(targets: T[], ticketType: string, priorityId: string | null) {
  const out: T[] = [];
  for (const metric of SLA_METRICS) {
    const specific = priorityId ? targets.find((t) => t.ticketType === ticketType && t.priorityId === priorityId && t.metric === metric) : undefined;
    const any = targets.find((t) => t.ticketType === ticketType && t.priorityId === null && t.metric === metric);
    const hit = specific ?? any;
    if (hit) out.push(hit);
  }
  return out;
}

/**
 * Due and warning times of a policy for a ticket type and priority from a start
 * instant, on the policy's own calendar (a contract's support-hours calendar is
 * not known here). With `catalogItemId` on a request, the item's fulfilment
 * class sets the resolution target the way the engine does: hours plus days ×
 * the working day of the calendar the policy's request resolution row runs on.
 */
export async function preview(ctx: Ctx, params: { policyId: string; ticketType: TicketType; priorityId?: string | null; start?: string; catalogItemId?: string | null }) {
  const [policy] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, params.policyId)).limit(1);
  if (!policy) throw new NotFoundError('SLA policy');
  const start = params.start ? new Date(params.start) : new Date();
  if (isNaN(start.getTime())) throw new ValidationError('Invalid start date');
  const targets = await ctx.tx.select().from(schema.slaTargets).where(eq(schema.slaTargets.policyId, policy.id));
  type Applicable = Pick<(typeof targets)[number], 'metric' | 'minutes' | 'warnPct' | 'calendarTime' | 'priorityId'> & { fulfilment?: { classKey: string; classLabel: string; dayMinutes: number; agreedDate: boolean } };
  const applicable: Applicable[] = resolveTargets(targets, params.ticketType, params.priorityId ?? null);
  const cal = await policyCalendar(ctx, policy);
  if (params.catalogItemId && params.ticketType === 'request') {
    const cls = await loadFulfilmentClass(ctx.tx, params.catalogItemId);
    if (cls) {
      const base = applicable.find((t) => t.metric === 'resolution');
      const calendarTime = base?.calendarTime ?? false;
      const dayMinutes = workingDayMinutes(calendarTime ? CALENDAR_24X7 : cal.def);
      const row: Applicable = { metric: 'resolution', minutes: fulfilmentMinutes(cls, dayMinutes), warnPct: base?.warnPct ?? 75, calendarTime, priorityId: base?.priorityId ?? null, fulfilment: { classKey: cls.key, classLabel: cls.label, dayMinutes, agreedDate: cls.agreedDate } };
      const at = applicable.findIndex((t) => t.metric === 'resolution');
      if (at >= 0) applicable[at] = row;
      else applicable.push(row);
    }
  }
  const metrics = applicable.map((t) => {
    const def = t.calendarTime ? CALENDAR_24X7 : cal.def;
    const dayMinutes = workingDayMinutes(def);
    const dueAt = addWorkingMinutes(start, t.minutes, def);
    const warnAt = addWorkingMinutes(start, Math.round((t.minutes * t.warnPct) / 100), def);
    return {
      metric: t.metric,
      minutes: t.minutes,
      /** The target in the units of its calendar ("4 bh", "2 bd", "2 days"). */
      label: formatTarget(t.minutes, dayMinutes, t.calendarTime || def.is24x7),
      dayMinutes,
      warnPct: t.warnPct,
      calendarTime: t.calendarTime,
      calendar: t.calendarTime || def.is24x7 ? '24x7' : cal.name,
      timezone: def.timezone,
      appliesTo: t.priorityId ? 'priority' : 'any',
      source: t.fulfilment ? 'fulfilment_class' : 'policy',
      ...(t.fulfilment ? { fulfilment: t.fulfilment } : {}),
      dueAt: dueAt.toISOString(),
      warnAt: warnAt.toISOString(),
      elapsedHours: Math.round(((dueAt.getTime() - start.getTime()) / 3_600_000) * 10) / 10,
    };
  });
  return {
    policy: { id: policy.id, name: policy.name },
    calendar: { id: cal.id, name: cal.name, timezone: cal.def.timezone, is24x7: cal.def.is24x7, holidays: cal.def.holidays.length, dayMinutes: workingDayMinutes(cal.def) },
    ticketType: params.ticketType,
    priorityId: params.priorityId ?? null,
    catalogItemId: params.catalogItemId ?? null,
    start: start.toISOString(),
    metrics,
  };
}

// ---------------------------------------------------------------- contracts mapped to a policy

export interface PolicyContractItem {
  contractId: string;
  number: string;
  name: string;
  customerId: string;
  customerName: string;
  customerCode: string;
  status: string;
  statusLabel: string;
  statusColor: string;
  startDate: string;
  endDate: string;
  /** 'contract': contracts.sla_policy_id; 'service': one or more contract_services rows reference the policy. */
  level: 'contract' | 'service';
  serviceNames: string[];
}

async function loadPolicy(ctx: Ctx, id: string) {
  const [policy] = await ctx.tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, id)).limit(1);
  if (!policy) throw new NotFoundError('SLA policy');
  return policy;
}

/**
 * Contracts that use a policy, either as their contract-wide policy or as a
 * per-service override. A contract referencing the policy at both levels is
 * listed once per level. Tenant RLS limits the rows to the caller's customers.
 */
export async function policyContracts(ctx: Ctx, id: string): Promise<{ items: PolicyContractItem[]; total: number }> {
  await loadPolicy(ctx, id);
  const c = schema.contracts;
  const base = { contractId: c.id, number: c.number, name: c.name, customerId: c.customerId, customerName: schema.customers.name, customerCode: schema.customers.code, status: c.status, startDate: c.startDate, endDate: c.endDate };
  const [direct, viaServices, statusMap] = await sequential([
    () => ctx.tx.select(base).from(c).innerJoin(schema.customers, eq(schema.customers.id, c.customerId)).where(eq(c.slaPolicyId, id)),
    () =>
      ctx.tx
        .select({ ...base, serviceName: schema.services.name })
        .from(schema.contractServices)
        .innerJoin(c, eq(c.id, schema.contractServices.contractId))
        .innerJoin(schema.customers, eq(schema.customers.id, c.customerId))
        .innerJoin(schema.services, eq(schema.services.id, schema.contractServices.serviceId))
        .where(eq(schema.contractServices.slaPolicyId, id)),
    () => contractStatusOptions(ctx.tx),
  ]);
  const items: PolicyContractItem[] = direct.map((r) => ({ ...r, ...statusDisplay(r.status, statusMap), level: 'contract', serviceNames: [] }));
  const byContract = new Map<string, PolicyContractItem>();
  for (const { serviceName, ...r } of viaServices) {
    const item = byContract.get(r.contractId) ?? { ...r, ...statusDisplay(r.status, statusMap), level: 'service' as const, serviceNames: [] };
    item.serviceNames.push(serviceName);
    byContract.set(r.contractId, item);
  }
  for (const item of byContract.values()) {
    item.serviceNames.sort((a, b) => a.localeCompare(b));
    items.push(item);
  }
  items.sort((a, b) => a.customerName.localeCompare(b.customerName) || a.endDate.localeCompare(b.endDate) || a.level.localeCompare(b.level) || a.number.localeCompare(b.number));
  return { items, total: items.length };
}

/** Makes the policy the contract-wide SLA of each contract (per-service overrides are left untouched). */
export async function assignContracts(ctx: Ctx, id: string, contractIds: string[]) {
  const policy = await loadPolicy(ctx, id);
  if (!policy.isActive) throw new ValidationError(`SLA policy "${policy.name}" is inactive and cannot be assigned to contracts`);
  const ids = [...new Set(contractIds)];
  if (!ids.length) throw new ValidationError('At least one contract is required');
  const rows = await ctx.tx.select().from(schema.contracts).where(inArray(schema.contracts.id, ids));
  // Validate every contract before touching any of them so a single bad id leaves nothing half-applied.
  const contracts = ids.map((cid) => {
    const contract = rows.find((r) => r.id === cid);
    if (!contract) throw new NotFoundError('Contract');
    ctx.requireCustomer(contract.customerId);
    ctx.require('contracts:manage', contract.customerId);
    return contract;
  });
  for (const contract of contracts) {
    await ctx.tx.update(schema.contracts).set({ slaPolicyId: id, updatedAt: new Date() }).where(eq(schema.contracts.id, contract.id));
    await ctx.audit({
      entityType: 'contract',
      entityId: contract.id,
      entityLabel: `${contract.number} ${contract.name}`,
      action: 'sla_policy.assign',
      customerId: contract.customerId,
      changes: { slaPolicyId: { old: contract.slaPolicyId, new: id } },
      metadata: { contractId: contract.id, policyId: id, policyName: policy.name },
    });
  }
  return policyContracts(ctx, id);
}

/** Clears the contract-wide policy of a contract currently mapped to this policy. */
export async function unassignContract(ctx: Ctx, id: string, contractId: string) {
  const policy = await loadPolicy(ctx, id);
  const [contract] = await ctx.tx.select().from(schema.contracts).where(and(eq(schema.contracts.id, contractId), eq(schema.contracts.slaPolicyId, id))).limit(1);
  if (!contract) throw new NotFoundError('Contract', 'Contract is not assigned to this SLA policy');
  ctx.requireCustomer(contract.customerId);
  ctx.require('contracts:manage', contract.customerId);
  await ctx.tx.update(schema.contracts).set({ slaPolicyId: null, updatedAt: new Date() }).where(eq(schema.contracts.id, contract.id));
  await ctx.audit({
    entityType: 'contract',
    entityId: contract.id,
    entityLabel: `${contract.number} ${contract.name}`,
    action: 'sla_policy.unassign',
    customerId: contract.customerId,
    changes: { slaPolicyId: { old: id, new: null } },
    metadata: { contractId: contract.id, policyId: id, policyName: policy.name },
  });
  return policyContracts(ctx, id);
}

/** Compliance of the clocks this policy produced over the last `days` days, grouped by metric. */
export async function policyCompliance(ctx: Ctx, id: string, days = 30) {
  await loadPolicy(ctx, id);
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new ValidationError('days must be between 1 and 366');
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  const compliance = await slaCompliance(ctx, { from: from.toISOString(), to: to.toISOString(), groupBy: 'metric', policyId: id });
  return { ...compliance, days };
}

// ---------------------------------------------------------------- compliance

export type ComplianceGroupBy = 'metric' | 'priority' | 'customer' | 'service' | 'policy' | 'ticketType';

export interface ComplianceParams {
  customerId?: string;
  from?: string;
  to?: string;
  groupBy?: ComplianceGroupBy;
  ticketType?: TicketType;
  metric?: SlaMetric;
  /** Restrict to clocks attached under one SLA policy. */
  policyId?: string;
}

/**
 * Compliance figures from ticket_slas. Shared by the admin screens and the
 * dashboards module. Tenant RLS limits visible rows automatically; an explicit
 * customer filter narrows further.
 */
export async function slaCompliance(ctx: Ctx, params: ComplianceParams = {}) {
  if (params.customerId) ctx.requireCustomer(params.customerId);
  const groupBy = params.groupBy ?? 'metric';
  const conds = [];
  if (params.customerId) conds.push(eq(schema.ticketSlas.customerId, params.customerId));
  if (params.from) {
    const d = new Date(params.from);
    if (isNaN(d.getTime())) throw new ValidationError('Invalid from date');
    conds.push(gte(schema.ticketSlas.startedAt, d));
  }
  if (params.to) {
    const d = new Date(params.to);
    if (isNaN(d.getTime())) throw new ValidationError('Invalid to date');
    conds.push(lte(schema.ticketSlas.startedAt, d));
  }
  if (params.ticketType) conds.push(eq(schema.tickets.type, params.ticketType));
  if (params.metric) conds.push(eq(schema.ticketSlas.metric, params.metric));
  if (params.policyId) conds.push(eq(schema.ticketSlas.policyId, params.policyId));

  const groupKey = {
    metric: sql<string>`${schema.ticketSlas.metric}::text`,
    priority: sql<string>`coalesce(${schema.tickets.priorityId}::text, '')`,
    customer: sql<string>`${schema.ticketSlas.customerId}::text`,
    service: sql<string>`coalesce(${schema.tickets.serviceId}::text, '')`,
    policy: sql<string>`coalesce(${schema.ticketSlas.policyId}::text, '')`,
    ticketType: sql<string>`${schema.tickets.type}::text`,
  }[groupBy];
  const groupLabel = {
    metric: sql<string>`${schema.ticketSlas.metric}::text`,
    priority: sql<string>`coalesce(${schema.configOptions.label}, 'No priority')`,
    customer: sql<string>`coalesce(${schema.customers.name}, '')`,
    service: sql<string>`coalesce(${schema.services.name}, 'No service')`,
    policy: sql<string>`coalesce(${schema.slaPolicies.name}, 'No policy')`,
    ticketType: sql<string>`${schema.tickets.type}::text`,
  }[groupBy];

  const rows = await ctx.tx
    .select({
      key: groupKey,
      label: groupLabel,
      met: sql<number>`count(*) filter (where ${schema.ticketSlas.state} = 'met')::int`,
      breached: sql<number>`count(*) filter (where ${schema.ticketSlas.state} = 'breached')::int`,
      running: sql<number>`count(*) filter (where ${schema.ticketSlas.state} in ('running', 'paused'))::int`,
      paused: sql<number>`count(*) filter (where ${schema.ticketSlas.state} = 'paused')::int`,
      cancelled: sql<number>`count(*) filter (where ${schema.ticketSlas.state} = 'cancelled')::int`,
      overdueRunning: sql<number>`count(*) filter (where ${schema.ticketSlas.state} = 'running' and ${schema.ticketSlas.dueAt} < now())::int`,
      avgElapsedMinutes: sql<number | null>`round(avg(${schema.ticketSlas.elapsedMinutesAtCompletion}) filter (where ${schema.ticketSlas.state} in ('met', 'breached')))::int`,
      avgTargetMinutes: sql<number | null>`round(avg(${schema.ticketSlas.targetMinutes}))::int`,
    })
    .from(schema.ticketSlas)
    .innerJoin(schema.tickets, eq(schema.tickets.id, schema.ticketSlas.ticketId))
    .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.tickets.priorityId))
    .leftJoin(schema.customers, eq(schema.customers.id, schema.ticketSlas.customerId))
    .leftJoin(schema.services, eq(schema.services.id, schema.tickets.serviceId))
    .leftJoin(schema.slaPolicies, eq(schema.slaPolicies.id, schema.ticketSlas.policyId))
    .where(conds.length ? and(...conds) : undefined)
    .groupBy(groupKey, groupLabel)
    .orderBy(groupLabel);

  const pct = (met: number, breached: number) => (met + breached > 0 ? Math.round((met / (met + breached)) * 1000) / 10 : null);
  const groups = rows.map((r) => ({ ...r, completed: r.met + r.breached, compliancePct: pct(r.met, r.breached) }));
  const totals = groups.reduce(
    (acc, g) => ({ met: acc.met + g.met, breached: acc.breached + g.breached, running: acc.running + g.running, paused: acc.paused + g.paused, cancelled: acc.cancelled + g.cancelled, overdueRunning: acc.overdueRunning + g.overdueRunning }),
    { met: 0, breached: 0, running: 0, paused: 0, cancelled: 0, overdueRunning: 0 },
  );
  const weighted = groups.filter((g) => g.avgElapsedMinutes !== null);
  const avgElapsedMinutes = weighted.length ? Math.round(weighted.reduce((s, g) => s + (g.avgElapsedMinutes ?? 0) * g.completed, 0) / Math.max(1, weighted.reduce((s, g) => s + g.completed, 0))) : null;
  return {
    groupBy,
    from: params.from ?? null,
    to: params.to ?? null,
    customerId: params.customerId ?? null,
    policyId: params.policyId ?? null,
    totals: { ...totals, completed: totals.met + totals.breached, compliancePct: pct(totals.met, totals.breached), avgElapsedMinutes },
    groups,
  };
}

/** Policies that are referenced nowhere and inactive can be listed for housekeeping. */
export async function unusedPolicies(ctx: Ctx) {
  const { items } = await listPolicies(ctx);
  return items.filter((p) => !p.isDefault && p.usage.contracts + p.usage.contractServices + p.usage.catalogItems + p.usage.services === 0);
}

/**
 * `GET /sla/compliance`: the policy figures (`slaCompliance`, clocks started in
 * the period, every metric) plus `resolution`, the dashboards' figure over the
 * request's `from`/`to` as whole days (the last 30 days by default). The
 * customer is pinned: a customer principal reads their own organisation and a
 * foreign `customerId` is refused; a staff caller's `customerId` goes through
 * `requireCustomer` and their security fence applies.
 */
export async function complianceOverview(ctx: Ctx, params: ComplianceParams = {}) {
  let customerId = params.customerId;
  if (isCustomerUser(ctx)) {
    const own = ctx.user.customerId;
    if (!own) throw new ForbiddenError('Your account is not linked to a customer organisation');
    if (customerId && customerId !== own) throw new ForbiddenError('You do not have access to this customer');
    customerId = own;
  } else if (customerId) ctx.requireCustomer(customerId);
  const policy = await slaCompliance(ctx, { ...params, customerId });
  const dayOf = (v: string | undefined, fallback: string) => {
    if (!v) return fallback;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new ValidationError(`Invalid date: ${v}`);
    return toDay(d);
  };
  const to = dayOf(params.to, toDay(new Date()));
  const from = dayOf(params.from, addDays(to, -29));
  if (from > to) throw new ValidationError('from must be on or before to');
  const period = { days: daysBetween(from, to) + 1, from, to };
  const resolution = await resolutionCompliance(ctx, { from, to, fence: sql`${custCond(customerId)} ${socCond(ctx)}` });
  return { ...policy, customerId: customerId ?? null, period, resolution };
}
