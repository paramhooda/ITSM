import { eq, and, asc, desc, inArray } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { contractForTicket } from './scope';
import { ancestorIdsOf } from './classification';
import { optionByKey } from './common';

export interface AssignmentInput {
  ticketType: string;
  /** The category (or the root, when the requester knew the area only); a rule's `categoryIds` condition matches it or any of its ancestors. */
  categoryId?: string | null;
  /** The category id and its ancestors (`ancestorIdsOf`); resolved by `evaluateAssignment` when a caller gives the category alone. */
  categoryIds?: string[];
  /** The classification leaf (incident type or change activity); matched by the `subcategoryIds` condition. */
  subcategoryId?: string | null;
  serviceId?: string | null;
  customerId: string;
  priorityId?: string | null;
  domain?: string | null;
  sourceId?: string | null;
  /** Team suggested by the contract service (fallback after service default). */
  contractTeamId?: string | null;
}

export interface AssignmentResult {
  teamId: string | null;
  userId: string | null;
  ruleId: string | null;
  ruleName: string | null;
  /** `fallback`: the team of `tickets.fallback_team_key`, taken when nothing else applied and the type is in `tickets.fallback_ticket_types`. */
  source: 'rule' | 'service' | 'contract' | 'fallback' | 'none';
  /** The fallback team's key when `source` is `fallback` (the timeline names the service desk only when it is the one). */
  fallbackTeamKey?: string;
}

interface RuleConditions {
  ticketTypes?: string[];
  ticketType?: string;
  categoryIds?: string[];
  subcategoryIds?: string[];
  serviceIds?: string[];
  customerIds?: string[];
  priorityIds?: string[];
  domains?: string[];
  domain?: string;
  sourceIds?: string[];
  source?: string;
}

/** The settings the fallback reads, with the values the seed ships (used when a row is missing). */
export const FALLBACK_SETTINGS = {
  teamKey: { key: 'tickets.fallback_team_key', default: 'service_desk' },
  ticketTypes: { key: 'tickets.fallback_ticket_types', default: ['incident', 'request'] },
} as const;

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);

function matches(c: RuleConditions, input: AssignmentInput): boolean {
  const types = [...asList(c.ticketTypes), ...asList(c.ticketType)];
  if (types.length && !types.includes(input.ticketType)) return false;
  // A rule written on a root matches a classified ticket under it; a rule on a category matches a root-only ticket never (the root is not under the category).
  const cats = asList(c.categoryIds);
  const ids = input.categoryIds ?? (input.categoryId ? [input.categoryId] : []);
  if (cats.length && !ids.some((id) => cats.includes(id))) return false;
  const leaves = asList(c.subcategoryIds);
  if (leaves.length && (!input.subcategoryId || !leaves.includes(input.subcategoryId))) return false;
  const svcs = asList(c.serviceIds);
  if (svcs.length && (!input.serviceId || !svcs.includes(input.serviceId))) return false;
  const custs = asList(c.customerIds);
  if (custs.length && !custs.includes(input.customerId)) return false;
  const prios = asList(c.priorityIds);
  if (prios.length && (!input.priorityId || !prios.includes(input.priorityId))) return false;
  const domains = [...asList(c.domains), ...asList(c.domain)];
  if (domains.length && (!input.domain || !domains.includes(input.domain))) return false;
  const sources = [...asList(c.sourceIds), ...asList(c.source)];
  if (sources.length && (!input.sourceId || !sources.includes(input.sourceId))) return false;
  return true;
}

/**
 * Picks the team / engineer for a new ticket: the first matching active
 * assignment rule (by sort order), else the service's default team, else the
 * team on the contract service, else the fallback team the settings name for
 * the ticket's type (the Service Desk for incidents and requests by default).
 */
export async function evaluateAssignment(tx: Tx, input: AssignmentInput): Promise<AssignmentResult> {
  const rules = await tx.select().from(schema.assignmentRules).where(eq(schema.assignmentRules.isActive, true)).orderBy(asc(schema.assignmentRules.sortOrder), asc(schema.assignmentRules.createdAt));
  // The classification and its ancestors once, so a rule on the root covers every catalog under it (as a scope item does).
  const match: AssignmentInput = { ...input, categoryIds: input.categoryIds ?? (await ancestorIdsOf(tx, input.categoryId)) };
  for (const rule of rules) {
    if (!matches((rule.conditions ?? {}) as RuleConditions, match)) continue;
    if (!rule.teamId && !rule.userId) continue;
    let userId = rule.userId ?? null;
    let teamId = rule.teamId ?? null;
    if (rule.strategy === 'round_robin' && teamId && !userId) userId = await roundRobin(tx, teamId);
    if (rule.strategy === 'least_loaded' && teamId && !userId) userId = await leastLoaded(tx, teamId);
    if (userId && !teamId) teamId = await teamOfUser(tx, userId);
    return { teamId, userId, ruleId: rule.id, ruleName: rule.name, source: 'rule' };
  }
  if (input.serviceId) {
    const [svc] = await tx.select({ defaultTeamId: schema.services.defaultTeamId }).from(schema.services).where(eq(schema.services.id, input.serviceId)).limit(1);
    if (svc?.defaultTeamId) return { teamId: svc.defaultTeamId, userId: null, ruleId: null, ruleName: null, source: 'service' };
  }
  if (input.contractTeamId) return { teamId: input.contractTeamId, userId: null, ruleId: null, ruleName: null, source: 'contract' };
  const fallback = await fallbackTeam(tx, input.ticketType);
  if (fallback) return { teamId: fallback.id, userId: null, ruleId: null, ruleName: null, source: 'fallback', fallbackTeamKey: fallback.key };
  return { teamId: null, userId: null, ruleId: null, ruleName: null, source: 'none' };
}

/**
 * The active team whose key is `tickets.fallback_team_key`, for the ticket types
 * in `tickets.fallback_ticket_types`; an empty key disables the fallback, and a
 * type outside the list (problems and changes by default) stays unassigned so
 * the problem and change managers triage their own queues.
 */
export async function fallbackTeam(tx: Tx, ticketType: string): Promise<{ id: string; key: string; name: string; teamType: string } | null> {
  const rows = await tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, [FALLBACK_SETTINGS.teamKey.key, FALLBACK_SETTINGS.ticketTypes.key]));
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const keyValue = byKey.get(FALLBACK_SETTINGS.teamKey.key);
  const teamKey = typeof keyValue === 'string' ? keyValue.trim() : byKey.has(FALLBACK_SETTINGS.teamKey.key) ? '' : FALLBACK_SETTINGS.teamKey.default;
  const typesValue = byKey.get(FALLBACK_SETTINGS.ticketTypes.key);
  const types = Array.isArray(typesValue) ? typesValue.map(String) : byKey.has(FALLBACK_SETTINGS.ticketTypes.key) ? [] : [...FALLBACK_SETTINGS.ticketTypes.default];
  if (!teamKey || !types.includes(ticketType)) return null;
  const [team] = await tx.select({ id: schema.teams.id, key: schema.teams.key, name: schema.teams.name, teamType: schema.teams.teamType }).from(schema.teams).where(and(eq(schema.teams.key, teamKey), eq(schema.teams.isActive, true))).limit(1);
  return team ?? null;
}

async function teamMembers(tx: Tx, teamId: string) {
  return tx
    .select({ userId: schema.teamMembers.userId })
    .from(schema.teamMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.teamMembers.userId))
    .where(and(eq(schema.teamMembers.teamId, teamId), eq(schema.users.status, 'active')))
    .orderBy(asc(schema.teamMembers.createdAt), asc(schema.teamMembers.userId));
}

/** Member after the one who received the team's most recently created ticket (the first member when nobody has). */
async function roundRobin(tx: Tx, teamId: string): Promise<string | null> {
  const members = await teamMembers(tx, teamId);
  if (!members.length) return null;
  const [last] = await tx
    .select({ assigneeId: schema.tickets.assigneeId })
    .from(schema.tickets)
    .where(and(eq(schema.tickets.assignedTeamId, teamId), inArray(schema.tickets.assigneeId, members.map((m) => m.userId))))
    .orderBy(desc(schema.tickets.createdAt), desc(schema.tickets.id))
    .limit(1);
  const idx = last?.assigneeId ? members.findIndex((m) => m.userId === last.assigneeId) : -1;
  return members[(idx + 1) % members.length]!.userId;
}

/** Member with the fewest open tickets in the team (statuses in the new, open and pending categories; resolved, closed and cancelled work does not count). */
async function leastLoaded(tx: Tx, teamId: string): Promise<string | null> {
  const members = await teamMembers(tx, teamId);
  if (!members.length) return null;
  const openStatuses = await tx
    .select({ id: schema.configOptions.id })
    .from(schema.configOptions)
    .where(and(eq(schema.configOptions.type, 'ticket_status'), inArray(schema.configOptions.statusCategory, ['new', 'open', 'pending'])));
  const openIds = openStatuses.map((s) => s.id);
  const counts = new Map<string, number>(members.map((m) => [m.userId, 0]));
  if (openIds.length) {
    const rows = await tx
      .select({ assigneeId: schema.tickets.assigneeId })
      .from(schema.tickets)
      .where(and(eq(schema.tickets.assignedTeamId, teamId), inArray(schema.tickets.assigneeId, members.map((m) => m.userId)), inArray(schema.tickets.statusId, openIds)));
    for (const r of rows) if (r.assigneeId && counts.has(r.assigneeId)) counts.set(r.assigneeId, (counts.get(r.assigneeId) ?? 0) + 1);
  }
  // Ties go to the member listed first (membership order), so the pick is stable.
  let best = members[0]!.userId;
  for (const m of members) if ((counts.get(m.userId) ?? 0) < (counts.get(best) ?? 0)) best = m.userId;
  return best;
}

async function teamOfUser(tx: Tx, userId: string): Promise<string | null> {
  const [m] = await tx.select({ teamId: schema.teamMembers.teamId }).from(schema.teamMembers).where(eq(schema.teamMembers.userId, userId)).limit(1);
  return m?.teamId ?? null;
}

/**
 * What the routing would decide for a ticket being typed, for the new-ticket
 * form's Team field: the category's domain, the source and the contract team
 * are resolved as `createTicket` resolves them (a staff form without a source
 * is the `engineer` source, so a rule with a Sources condition matches here as
 * it does on Create), and a round-robin or least-loaded rule names its team
 * only (the engineer is chosen when the ticket is created).
 */
export async function assignmentPreview(tx: Tx, input: { ticketType: string; customerId: string; categoryId?: string | null; subcategoryId?: string | null; serviceId?: string | null; siteId?: string | null; priorityId?: string | null; sourceId?: string | null }) {
  let domain: string | null = null;
  if (input.categoryId) {
    const [cat] = await tx.select({ domain: schema.configOptions.domain }).from(schema.configOptions).where(eq(schema.configOptions.id, input.categoryId)).limit(1);
    domain = cat?.domain ?? null;
  }
  if ((!domain || domain === 'general') && input.serviceId) {
    const [svc] = await tx.select({ domain: schema.services.domain }).from(schema.services).where(eq(schema.services.id, input.serviceId)).limit(1);
    if (svc) domain = svc.domain;
  }
  const sourceId = input.sourceId ?? (await optionByKey(tx, 'ticket_source', 'engineer'))?.id ?? null;
  const contract = await contractForTicket(tx, { customerId: input.customerId, serviceId: input.serviceId, siteId: input.siteId });
  const a = await evaluateAssignment(tx, { ticketType: input.ticketType, categoryId: input.categoryId, subcategoryId: input.subcategoryId, serviceId: input.serviceId, customerId: input.customerId, priorityId: input.priorityId, domain: domain ?? 'general', sourceId, contractTeamId: contract?.teamId ?? null });
  const [team] = a.teamId ? await tx.select({ id: schema.teams.id, name: schema.teams.name, key: schema.teams.key }).from(schema.teams).where(eq(schema.teams.id, a.teamId)).limit(1) : [];
  return { teamId: team?.id ?? null, teamName: team?.name ?? null, teamKey: team?.key ?? null, source: a.source, ruleName: a.ruleName, fallbackTeamKey: a.fallbackTeamKey ?? null };
}
