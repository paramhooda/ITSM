import { resetWhatsAppSettingsCache, assertWebhookUrl } from '@/modules/notifications/channels';
import { resetNotificationCategoryCache } from '@/modules/notifications/preferences';
import { eq, and, or, asc, sql, inArray, notInArray, lt, lte, gte, isNull, isNotNull, ne, ilike, getTableName } from 'drizzle-orm';
import { OPTION_TYPES, OPTION_PARENT_TYPES, OPTIONAL_PARENT_TYPES, HEAVY_OPTION_TYPES, PORTAL_LOOKUP_OPTION_TYPES, PORTAL_LOOKUP_SETTING_PREFIXES, IMPACT_DIRECTIONS, NOTIFICATION_CATEGORIES, TICKET_TYPES, type OptionType } from '@itsm/shared';
import { workingDayMinutes } from '@/lib/calendar';
import type { Ctx } from '@/core/context';
import { schema } from '@/db/client';
import { NotFoundError, ValidationError, ForbiddenError } from '@/core/errors';
import { diffChanges } from '@/core/audit';
import { encryptSecret, isEncrypted } from '@/lib/crypto';
import { classificationPath, CLASSIFICATION_TYPES, type ClassificationNode } from '@/modules/tickets/classification';
import { tombstone, clearTombstone } from '@/seed/catalog/tombstones';
import { enforcementResetValues, loadEnforcement, refuse, refuseMissing, validateEnforcementSetting, validateOpenListSetting } from '@/modules/config/enforcement';
import { customerHasApproverSql } from '@/modules/customers/approvers';
import { CUSTOMER_LIVE_SQL, CUSTOMER_PROSPECT_SQL, customerHasCoveringContractSql, ticketCustomerNotLiveSql } from '@/modules/customers/onboarding';
import { openTasksSql, pirHeldSql, majorReviewHeldSql, ticketFlagSql } from '@/modules/tickets/closable';
import { programIncompleteSql } from '@/modules/pm/service';
import { ENFORCEMENT_FLIPPED_DEFAULTS, ENFORCEMENT_SHIPPED_THROUGH, enforcementIsDefault, shippedEnforcementRules } from '@itsm/shared';

/**
 * Everything the UI needs to render forms, filters and badges, in one call. The
 * heavy option types (`HEAVY_OPTION_TYPES`: the 1,400-odd classification leaves)
 * are left out; the web reads them per parent through `/config/options/children`,
 * by text through `/config/options/search` and one at a time through
 * `/config/options/:id`.
 */
export async function lookups(ctx: Ctx) {
  if (ctx.user.userType === 'customer') return portalLookups(ctx);
  const [options, teams, ciTypes, relationshipTypes, slaPolicies, calendars, services, settings] = await Promise.all([
    ctx.tx.select().from(schema.configOptions).where(sql`${schema.configOptions.type} NOT IN (${sql.join(HEAVY_OPTION_TYPES.map((t) => sql`${t}`), sql`, `)})`).orderBy(asc(schema.configOptions.type), asc(schema.configOptions.sortOrder), asc(schema.configOptions.label)),
    ctx.tx.select({ id: schema.teams.id, key: schema.teams.key, name: schema.teams.name, teamType: schema.teams.teamType, isActive: schema.teams.isActive }).from(schema.teams).where(eq(schema.teams.isActive, true)).orderBy(asc(schema.teams.name)),
    ctx.tx.select({ id: schema.ciTypes.id, key: schema.ciTypes.key, name: schema.ciTypes.name, icon: schema.ciTypes.icon, color: schema.ciTypes.color, attributeSchema: schema.ciTypes.attributeSchema, parentKey: schema.ciTypes.parentKey }).from(schema.ciTypes).where(eq(schema.ciTypes.isActive, true)).orderBy(asc(schema.ciTypes.sortOrder)),
    ctx.tx.select({ id: schema.ciRelationshipTypes.id, key: schema.ciRelationshipTypes.key, name: schema.ciRelationshipTypes.name, inverseName: schema.ciRelationshipTypes.inverseName, impactDirection: schema.ciRelationshipTypes.impactDirection }).from(schema.ciRelationshipTypes).where(eq(schema.ciRelationshipTypes.isActive, true)).orderBy(asc(schema.ciRelationshipTypes.name)),
    ctx.tx.select({ id: schema.slaPolicies.id, name: schema.slaPolicies.name, isDefault: schema.slaPolicies.isDefault }).from(schema.slaPolicies).where(eq(schema.slaPolicies.isActive, true)).orderBy(asc(schema.slaPolicies.name)),
    ctx.tx.select({ id: schema.businessCalendars.id, name: schema.businessCalendars.name, timezone: schema.businessCalendars.timezone, is24x7: schema.businessCalendars.is24x7, hours: schema.businessCalendars.hours }).from(schema.businessCalendars).orderBy(asc(schema.businessCalendars.name)),
    ctx.tx.select({ id: schema.services.id, key: schema.services.key, name: schema.services.name, domain: schema.services.domain, categoryId: schema.services.categoryId, subcategoryId: schema.services.subcategoryId, isActive: schema.services.isActive }).from(schema.services).where(eq(schema.services.isActive, true)).orderBy(asc(schema.services.name)),
    ctx.tx.select().from(schema.systemSettings),
  ]);
  const grouped: Record<string, typeof options> = {};
  for (const o of options) (grouped[o.type] ??= []).push(o);
  const publicSettings: Record<string, unknown> = {};
  for (const s of settings) if (!s.key.startsWith('security.') && !s.key.startsWith('smtp.')) publicSettings[s.key] = s.value;
  return {
    options: grouped,
    teams,
    ciTypes,
    relationshipTypes,
    slaPolicies,
    // The day length each calendar converts "business day" with (1,440 on 24x7), so the policy drawer reads 2bd in that calendar's minutes.
    calendars: calendars.map(({ hours, ...c }) => ({ ...c, dayMinutes: workingDayMinutes({ is24x7: c.is24x7, hours: hours ?? {} }) })),
    services,
    settings: publicSettings,
  };
}

/**
 * The same shape for a customer principal, fenced to the portal subset: the option
 * lists the portal pages read (`PORTAL_LOOKUP_OPTION_TYPES`, labels only: no
 * description, no metadata) and the settings under `platform.` and `portal.`; the
 * teams, the services, the SLA policies, the calendars and the CI type schemas are
 * empty lists. What the issue form needs beyond this comes from `/portal/options`.
 */
async function portalLookups(ctx: Ctx) {
  const [options, settings] = await Promise.all([
    ctx.tx.select().from(schema.configOptions).where(inArray(schema.configOptions.type, [...PORTAL_LOOKUP_OPTION_TYPES])).orderBy(asc(schema.configOptions.type), asc(schema.configOptions.sortOrder), asc(schema.configOptions.label)),
    ctx.tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings),
  ]);
  const grouped: Record<string, typeof options> = {};
  for (const o of options) (grouped[o.type] ??= []).push({ ...o, description: null, metadata: {} });
  const publicSettings: Record<string, unknown> = {};
  for (const s of settings) if (PORTAL_LOOKUP_SETTING_PREFIXES.some((p) => s.key.startsWith(p))) publicSettings[s.key] = s.value;
  return { options: grouped, teams: [], ciTypes: [], relationshipTypes: [], slaPolicies: [], calendars: [], services: [], settings: publicSettings };
}

// ---------------------------------------------------------------- option lists

export async function listOptions(ctx: Ctx, type?: string, includeInactive = true) {
  const conds = [];
  if (type) conds.push(eq(schema.configOptions.type, type));
  if (!includeInactive) conds.push(eq(schema.configOptions.isActive, true));
  return ctx.tx.select().from(schema.configOptions).where(conds.length ? and(...conds) : undefined).orderBy(asc(schema.configOptions.type), asc(schema.configOptions.sortOrder), asc(schema.configOptions.label));
}

export type OptionInput = Partial<typeof schema.configOptions.$inferInsert> & { type: string; key: string; label: string };

/**
 * Sub-option types (`OPTION_PARENT_TYPES`: a leaf under a category, a category
 * under a classification root, a service subcategory under a service category)
 * must point at an option of their parent type. For the types in
 * `OPTIONAL_PARENT_TYPES` (a `ticket_category`) the parent may be empty: an
 * administrator may keep a flat category without inventing a root, and the
 * picker shows it under "Uncategorised". Returns without checking for types
 * that have no parent type.
 */
export async function assertOptionParent(ctx: Ctx, type: string, parentId: string | null | undefined) {
  const parentType = OPTION_PARENT_TYPES[type as OptionType];
  if (!parentType) return;
  const label = type.replace(/_/g, ' ');
  if (!parentId) {
    if (OPTIONAL_PARENT_TYPES.includes(type as OptionType)) return;
    throw new ValidationError(`A ${label} requires a parent ${parentType.replace(/_/g, ' ')}`);
  }
  const [parent] = await ctx.tx.select({ id: schema.configOptions.id, type: schema.configOptions.type }).from(schema.configOptions).where(eq(schema.configOptions.id, parentId)).limit(1);
  if (!parent || parent.type !== parentType) throw new ValidationError(`The parent of a ${label} must be a ${parentType.replace(/_/g, ' ')} option`);
}

// ---------------------------------------------------------------- the classification tree (children, search, one node)

const appliesToType = (ticketType: string | undefined) => (ticketType ? sql`(cardinality(${schema.configOptions.appliesTo}) = 0 OR ${ticketType} = ANY(${schema.configOptions.appliesTo}))` : undefined);

const assertTicketType = (ticketType: string | undefined) => {
  if (ticketType && !(TICKET_TYPES as readonly string[]).includes(ticketType)) throw new ValidationError(`Unknown ticket type: ${ticketType}`);
};

/**
 * The options of one type under one parent, for the picker's browse columns:
 * the roots (`type=ticket_service_area`, no parent), the categories of a root
 * (`parentId`), the leaves of a category. `parentId` empty on a type with an
 * optional parent returns the parentless rows (the "Uncategorised" group).
 * `ticketType` slices by `appliesTo` (an empty `appliesTo` applies to every
 * type). Active rows only unless `includeInactive`.
 */
export async function optionChildren(ctx: Ctx, input: { type: string; parentId?: string | null; ticketType?: string; includeInactive?: boolean }) {
  if (!(OPTION_TYPES as readonly string[]).includes(input.type)) throw new ValidationError(`Unknown option type: ${input.type}`);
  assertTicketType(input.ticketType);
  const parentType = OPTION_PARENT_TYPES[input.type as OptionType];
  const conds = [eq(schema.configOptions.type, input.type)];
  if (parentType) conds.push(input.parentId ? eq(schema.configOptions.parentId, input.parentId) : isNull(schema.configOptions.parentId));
  if (!input.includeInactive) conds.push(eq(schema.configOptions.isActive, true));
  const slice = appliesToType(input.ticketType);
  if (slice) conds.push(slice);
  return ctx.tx.select().from(schema.configOptions).where(and(...conds)).orderBy(asc(schema.configOptions.sortOrder), asc(schema.configOptions.label));
}

export interface OptionSearchHit {
  id: string;
  type: string;
  key: string;
  label: string;
  parentId: string | null;
  domain: string;
  appliesTo: string[];
  isActive: boolean;
  metadata: Record<string, unknown>;
  /** Ancestors first (root, then category for a leaf). */
  path: { id: string; label: string }[];
  /** "Root › Category › Leaf". */
  pathLabel: string;
}

const toHit = (n: ClassificationNode): OptionSearchHit => ({ id: n.id, type: n.type, key: n.key, label: n.label, parentId: n.parentId, domain: n.domain, appliesTo: n.appliesTo, isActive: n.isActive, metadata: n.metadata, path: n.ancestors.map((a) => ({ id: a.id, label: a.label })), pathLabel: n.pathLabel });

const SEARCH_LIMIT = 25;
const SEARCH_MAX = 100;

/**
 * Text search across the classification tree (roots, categories and leaves, or
 * the `types` given) by label or key, with the parent chain on every hit so a
 * leaf that exists in 38 catalogs ("Performance Issue") is never shown bare.
 * `ticketType` slices by `appliesTo`; `parentId` limits the hits to the rows
 * under that node (its children and grandchildren). Shorter labels rank first
 * among matches that start with the text; active rows first; at most `limit`
 * (25 by default, 100 at most).
 */
export async function searchOptions(ctx: Ctx, input: { q: string; ticketType?: string; types?: string[]; parentId?: string | null; limit?: number; includeInactive?: boolean }): Promise<OptionSearchHit[]> {
  assertTicketType(input.ticketType);
  const types = (input.types?.length ? input.types : [...CLASSIFICATION_TYPES]).filter((t) => (OPTION_TYPES as readonly string[]).includes(t));
  if (!types.length) throw new ValidationError('No searchable option type given');
  const q = input.q.trim();
  if (!q) return [];
  const limit = Math.min(SEARCH_MAX, Math.max(1, input.limit ?? SEARCH_LIMIT));
  const pattern = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const o = schema.configOptions;
  const conds = [inArray(o.type, types), or(ilike(o.label, pattern), ilike(o.key, pattern))!];
  if (!input.includeInactive) conds.push(eq(o.isActive, true));
  const slice = appliesToType(input.ticketType);
  if (slice) conds.push(slice);
  if (input.parentId) conds.push(sql`(${o.parentId} = ${input.parentId}::uuid OR ${o.parentId} IN (SELECT id FROM config_options WHERE parent_id = ${input.parentId}::uuid))`);
  const rows = await ctx.tx
    .select({ id: o.id })
    .from(o)
    .where(and(...conds))
    .orderBy(sql`${o.isActive} DESC`, sql`CASE WHEN lower(${o.label}) = lower(${q}) THEN 0 WHEN ${o.label} ILIKE ${`${q}%`} THEN 1 ELSE 2 END`, sql`length(${o.label})`, asc(o.label), asc(o.sortOrder))
    .limit(limit);
  const nodes = await classificationPath(ctx.tx, rows.map((r) => r.id));
  return rows.map((r) => nodes.get(r.id)).filter((n): n is ClassificationNode => !!n).map(toHit);
}

/** One option by id with its parent chain (the web resolves a leaf id it does not hold in lookups this way). */
export async function getOption(ctx: Ctx, id: string): Promise<OptionSearchHit> {
  const n = (await classificationPath(ctx.tx, [id])).get(id);
  if (!n) throw new NotFoundError('Option');
  return toHit(n);
}

export async function createOption(ctx: Ctx, input: OptionInput) {
  if (!(OPTION_TYPES as readonly string[]).includes(input.type)) throw new ValidationError(`Unknown option type: ${input.type}`);
  if (input.type === 'ticket_status' && !input.statusCategory) throw new ValidationError('Ticket statuses require a status category');
  await assertOptionParent(ctx, input.type, input.parentId);
  const [row] = await ctx.tx.insert(schema.configOptions).values({ ...input, isSystem: false }).returning();
  await ctx.audit({ entityType: 'config_option', entityId: row.id, entityLabel: `${row.type}:${row.key}`, action: 'create', metadata: { type: row.type } });
  return row;
}

export async function updateOption(ctx: Ctx, id: string, patch: Partial<OptionInput>) {
  const [before] = await ctx.tx.select().from(schema.configOptions).where(eq(schema.configOptions.id, id)).limit(1);
  if (!before) throw new NotFoundError('Option');
  const { type: _t, key: _k, ...rest } = patch;
  if (rest.parentId !== undefined) await assertOptionParent(ctx, before.type, rest.parentId);
  if (patch.isDefault) await ctx.tx.update(schema.configOptions).set({ isDefault: false }).where(and(eq(schema.configOptions.type, before.type), sql`${schema.configOptions.appliesTo} = ${before.appliesTo}`));
  const [after] = await ctx.tx.update(schema.configOptions).set({ ...rest, updatedAt: new Date() }).where(eq(schema.configOptions.id, id)).returning();
  await ctx.audit({ entityType: 'config_option', entityId: id, entityLabel: `${after.type}:${after.key}`, action: 'update', changes: diffChanges(before as Record<string, unknown>, rest as Record<string, unknown>) });
  return after;
}

export async function deleteOption(ctx: Ctx, id: string) {
  const [row] = await ctx.tx.select().from(schema.configOptions).where(eq(schema.configOptions.id, id)).limit(1);
  if (!row) throw new NotFoundError('Option');
  if (row.isSystem) {
    // System options are deactivated rather than removed so historical records keep their labels.
    await ctx.tx.update(schema.configOptions).set({ isActive: false, updatedAt: new Date() }).where(eq(schema.configOptions.id, id));
    await ctx.audit({ entityType: 'config_option', entityId: id, entityLabel: `${row.type}:${row.key}`, action: 'deactivate' });
    return { deactivated: true };
  }
  await ctx.tx.delete(schema.configOptions).where(eq(schema.configOptions.id, id));
  await ctx.audit({ entityType: 'config_option', entityId: id, entityLabel: `${row.type}:${row.key}`, action: 'delete' });
  return { deleted: true };
}

/**
 * Renumbers the given options 10, 20, 30… in the order given. The ids must be
 * siblings (one type, one parent), so a move on the Option lists page sends
 * the rows of one group and the statement touches those rows only, never the
 * 1,400 leaves of a type; one `UPDATE … FROM (VALUES …)`.
 */
export async function reorderOptions(ctx: Ctx, ids: string[]) {
  const clean = [...new Set(ids)];
  if (!clean.length) return;
  const rows = await ctx.tx.select({ id: schema.configOptions.id, type: schema.configOptions.type, parentId: schema.configOptions.parentId }).from(schema.configOptions).where(inArray(schema.configOptions.id, clean));
  if (rows.length !== clean.length) throw new NotFoundError('Option');
  const types = new Set(rows.map((r) => r.type));
  const parents = new Set(rows.map((r) => r.parentId ?? ''));
  if (types.size > 1) throw new ValidationError('Reorder one option list at a time');
  if (parents.size > 1) throw new ValidationError('Reorder options within one parent at a time');
  const values = sql.join(clean.map((id, i) => sql`(${id}::uuid, ${(i + 1) * 10}::int)`), sql`, `);
  await ctx.tx.execute(sql`UPDATE config_options AS o SET sort_order = v.sort_order, updated_at = now() FROM (VALUES ${values}) AS v(id, sort_order) WHERE o.id = v.id`);
  await ctx.audit({ entityType: 'config_option', action: 'reorder', metadata: { ids: clean, type: rows[0]!.type, parentId: rows[0]!.parentId } });
}

// ---------------------------------------------------------------- priority matrix

export async function getPriorityMatrix(ctx: Ctx) {
  return ctx.tx.select().from(schema.priorityMatrix);
}

export async function setPriorityMatrix(ctx: Ctx, cells: { impactId: string; urgencyId: string; priorityId: string }[]) {
  await ctx.tx.delete(schema.priorityMatrix);
  if (cells.length) await ctx.tx.insert(schema.priorityMatrix).values(cells);
  await ctx.audit({ entityType: 'priority_matrix', action: 'update', metadata: { cells: cells.length } });
  return cells;
}

// ---------------------------------------------------------------- generic admin CRUD for config tables

type Table = typeof schema.businessCalendars | typeof schema.holidayCalendars | typeof schema.notificationTemplates | typeof schema.notificationRules | typeof schema.notificationCategories | typeof schema.assignmentRules | typeof schema.escalationRules | typeof schema.approvalWorkflows | typeof schema.customFieldDefinitions | typeof schema.ciTypes | typeof schema.ciRelationshipTypes;

export const CONFIG_TABLES: Record<string, { table: Table; label: string; orderBy?: string }> = {
  calendars: { table: schema.businessCalendars, label: 'business_calendar', orderBy: 'name' },
  'holiday-calendars': { table: schema.holidayCalendars, label: 'holiday_calendar', orderBy: 'name' },
  'notification-templates': { table: schema.notificationTemplates, label: 'notification_template', orderBy: 'event' },
  'notification-rules': { table: schema.notificationRules, label: 'notification_rule', orderBy: 'event' },
  'notification-categories': { table: schema.notificationCategories, label: 'notification_category', orderBy: 'sortOrder' },
  'assignment-rules': { table: schema.assignmentRules, label: 'assignment_rule', orderBy: 'sortOrder' },
  'escalation-rules': { table: schema.escalationRules, label: 'escalation_rule', orderBy: 'sortOrder' },
  'approval-workflows': { table: schema.approvalWorkflows, label: 'approval_workflow', orderBy: 'name' },
  'custom-fields': { table: schema.customFieldDefinitions, label: 'custom_field', orderBy: 'entity' },
  'ci-types': { table: schema.ciTypes, label: 'ci_type', orderBy: 'sortOrder' },
  'relationship-types': { table: schema.ciRelationshipTypes, label: 'ci_relationship_type', orderBy: 'name' },
};

function tableOf(kind: string) {
  const def = CONFIG_TABLES[kind];
  if (!def) throw new NotFoundError('Configuration area');
  return def;
}

const RULE_CHANNELS = ['email', 'in_app', 'whatsapp'] as const;
const CATEGORY_SWITCHES = ['emailDefault', 'emailLocked', 'whatsappDefault', 'whatsappLocked'] as const;

const RULE_LIST_CONDITIONS = ['ticketTypes', 'categoryIds', 'subcategoryIds', 'serviceIds', 'customerIds', 'priorityIds', 'domains', 'sourceIds'] as const;
const RULE_STRATEGIES = ['team', 'round_robin', 'least_loaded', 'user'] as const;

/** Field-level validation for config kinds whose columns carry enumerated values. */
function validateConfigInput(kind: string, input: Record<string, unknown>, merged: Record<string, unknown> = input) {
  if (kind === 'assignment-rules') {
    if (input.conditions !== undefined) {
      const c = input.conditions;
      if (!c || typeof c !== 'object' || Array.isArray(c)) throw new ValidationError('conditions must be an object');
      for (const key of RULE_LIST_CONDITIONS) {
        const v = (c as Record<string, unknown>)[key];
        if (v !== undefined && v !== null && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) throw new ValidationError(`conditions.${key} must be a list of ids`);
      }
    }
    if (input.strategy !== undefined && !(RULE_STRATEGIES as readonly unknown[]).includes(input.strategy)) throw new ValidationError(`strategy must be one of: ${RULE_STRATEGIES.join(', ')}`);
    // The named-engineer strategy needs its engineer (`merged` is the row as it will stand: the input on create, before + patch on update).
    if (merged.strategy === 'user' && !merged.userId) throw new ValidationError('A rule that assigns to a specific engineer needs userId');
  }
  if (kind === 'relationship-types' && input.impactDirection !== undefined && !(IMPACT_DIRECTIONS as readonly unknown[]).includes(input.impactDirection)) {
    throw new ValidationError(`impactDirection must be one of: ${IMPACT_DIRECTIONS.join(', ')}`);
  }
  if (kind === 'notification-rules' && input.channels !== undefined) {
    if (!Array.isArray(input.channels)) throw new ValidationError(`channels must be a list of: ${RULE_CHANNELS.join(', ')}`);
    const bad = input.channels.find((c) => !(RULE_CHANNELS as readonly unknown[]).includes(c));
    if (bad !== undefined) throw new ValidationError(`channels: "${String(bad)}" is not a channel (use ${RULE_CHANNELS.join(', ')})`);
  }
  if (kind === 'notification-categories') {
    if (input.key !== undefined || input.sortOrder !== undefined) throw new ValidationError('Categories are defined by the platform');
    for (const field of CATEGORY_SWITCHES) {
      if (input[field] !== undefined && typeof input[field] !== 'boolean') throw new ValidationError(`${field} must be true or false`);
    }
  }
}

/** The SQL of an assignment rule without its target: no team under the team strategies, no engineer under `user` (the counter and the door agree with `assertAssignmentRuleComplete`). */
const assignmentRuleIncompleteSql = sql`((${schema.assignmentRules.strategy} <> 'user' AND ${schema.assignmentRules.teamId} IS NULL) OR (${schema.assignmentRules.strategy} = 'user' AND ${schema.assignmentRules.userId} IS NULL))`;

/**
 * An active assignment rule names where its tickets go (`enforcement.assignment_rule_team_required`): a team, or the
 * engineer under the `user` strategy. A disabled rule may be saved without one (and is counted on Administration →
 * Overview). `merged` is the row as it will stand (the input on create, before + patch on update).
 */
async function assertAssignmentRuleComplete(tx: Ctx['tx'], merged: Record<string, unknown>) {
  if (merged.isActive === false) return;
  const field = merged.strategy === 'user' ? 'userId' : 'teamId';
  if (merged[field]) return;
  const enf = await loadEnforcement(tx);
  if (enf['enforcement.assignment_rule_team_required']) refuseMissing('enforcement.assignment_rule_team_required', [field], { name: String(merged.name ?? 'The rule') });
}

/**
 * An active approval workflow has complete steps (`enforcement.workflow_steps_complete`): at least one, and every step
 * addressed to a user, a team or a role names it. An inactive workflow may be saved half-built. `merged` is the row as
 * it will stand (the input on create, before + patch on update).
 */
async function assertWorkflowStepsComplete(tx: Ctx['tx'], merged: Record<string, unknown>) {
  if (merged.isActive === false) return;
  const enf = await loadEnforcement(tx);
  if (!enf['enforcement.workflow_steps_complete']) return;
  const steps = Array.isArray(merged.steps) ? (merged.steps as { approverType?: string; approverRef?: string | null }[]) : [];
  if (!steps.length) refuse('enforcement.workflow_steps_complete', { count: 1 }, ['name and an addressee'], ['steps']);
  steps.forEach((step, i) => {
    const type = step?.approverType ?? '';
    if (['user', 'team', 'role'].includes(type) && !(typeof step.approverRef === 'string' && step.approverRef.trim())) refuse('enforcement.workflow_steps_complete', { count: i + 1 }, [type], ['steps']);
  });
}

export async function listConfig(ctx: Ctx, kind: string) {
  const def = tableOf(kind);
  const t = def.table as typeof schema.businessCalendars;
  const col = (t as unknown as Record<string, unknown>)[def.orderBy ?? 'name'] as typeof t.name;
  return ctx.tx.select().from(t).orderBy(asc(col));
}

export async function createConfig(ctx: Ctx, kind: string, input: Record<string, unknown>) {
  const def = tableOf(kind);
  if (kind === 'notification-categories') throw new ValidationError('Categories cannot be added');
  validateConfigInput(kind, input);
  if (kind === 'approval-workflows') await assertWorkflowStepsComplete(ctx.tx, input);
  if (kind === 'assignment-rules') await assertAssignmentRuleComplete(ctx.tx, input);
  const [row] = await ctx.tx.insert(def.table as typeof schema.businessCalendars).values(input as never).returning();
  const key = (row as { key?: unknown }).key;
  if (typeof key === 'string' && key) await clearTombstone(ctx.tx, getTableName(def.table), key);
  await ctx.audit({ entityType: def.label, entityId: (row as { id: string }).id, entityLabel: String((row as { name?: string }).name ?? ''), action: 'create' });
  return row;
}

export async function updateConfig(ctx: Ctx, kind: string, id: string, patch: Record<string, unknown>) {
  const def = tableOf(kind);
  const t = def.table as typeof schema.businessCalendars;
  const [before] = await ctx.tx.select().from(t).where(eq(t.id, id)).limit(1);
  if (!before) throw new NotFoundError(def.label);
  const { id: _id, createdAt: _c, isSystem: _s, ...rest } = patch;
  validateConfigInput(kind, rest, { ...(before as Record<string, unknown>), ...rest });
  if (kind === 'approval-workflows') await assertWorkflowStepsComplete(ctx.tx, { ...(before as Record<string, unknown>), ...rest });
  if (kind === 'assignment-rules') await assertAssignmentRuleComplete(ctx.tx, { ...(before as Record<string, unknown>), ...rest });
  if (kind === 'notification-categories') {
    const row = before as unknown as typeof schema.notificationCategories.$inferSelect;
    if (row.key === 'briefing') throw new ValidationError('The daily briefing is chosen by each person on their profile');
    const def = NOTIFICATION_CATEGORIES.find((c) => c.key === row.key);
    if (def && !def.whatsapp && (rest.whatsappDefault !== undefined || rest.whatsappLocked !== undefined)) throw new ValidationError(`${def.label} is not sent over WhatsApp`);
    const merged = { ...row, ...rest } as typeof schema.notificationCategories.$inferSelect;
    if ((merged.emailLocked && !merged.emailDefault) || (merged.whatsappLocked && !merged.whatsappDefault)) throw new ValidationError('A locked channel must be on by default');
  }
  if (kind === 'calendars' && patch.isDefault) await ctx.tx.update(schema.businessCalendars).set({ isDefault: false });
  const [after] = await ctx.tx.update(t).set({ ...(rest as object), updatedAt: new Date() } as never).where(eq(t.id, id)).returning();
  if (kind === 'notification-categories') resetNotificationCategoryCache();
  await ctx.audit({ entityType: def.label, entityId: id, entityLabel: String((after as { name?: string; key?: string }).name ?? (after as { key?: string }).key ?? ''), action: 'update', changes: diffChanges(before as Record<string, unknown>, rest) });
  return after;
}

export async function deleteConfig(ctx: Ctx, kind: string, id: string) {
  const def = tableOf(kind);
  const t = def.table as typeof schema.businessCalendars;
  const [row] = await ctx.tx.select().from(t).where(eq(t.id, id)).limit(1);
  if (!row) throw new NotFoundError(def.label);
  if ((row as { isSystem?: boolean }).isSystem) throw new ValidationError('System entries cannot be deleted; deactivate them instead');
  await ctx.tx.delete(t).where(eq(t.id, id));
  // A keyed row the seed knows (a calendar, an approval workflow loaded as a default) stays deleted: the tombstone makes the keyed insert-if-missing skip it on the next start.
  const key = (row as { key?: unknown }).key;
  if (typeof key === 'string' && key) await tombstone(ctx.tx, getTableName(def.table), key, { deletedBy: ctx.user.id });
  await ctx.audit({ entityType: def.label, entityId: id, entityLabel: String((row as { name?: string }).name ?? ''), action: 'delete' });
}

// ---------------------------------------------------------------- holidays

export async function listHolidays(ctx: Ctx, calendarId: string) {
  return ctx.tx.select().from(schema.holidays).where(eq(schema.holidays.calendarId, calendarId)).orderBy(asc(schema.holidays.date));
}

export async function setHolidays(ctx: Ctx, calendarId: string, items: { date: string; name: string }[]) {
  await ctx.tx.delete(schema.holidays).where(eq(schema.holidays.calendarId, calendarId));
  if (items.length) await ctx.tx.insert(schema.holidays).values(items.map((h) => ({ calendarId, date: h.date, name: h.name })));
  await ctx.audit({ entityType: 'holiday_calendar', entityId: calendarId, action: 'holidays.update', metadata: { count: items.length } });
  return listHolidays(ctx, calendarId);
}

// ---------------------------------------------------------------- settings

export async function listSettings(ctx: Ctx) {
  const rows = await ctx.tx.select().from(schema.systemSettings).orderBy(asc(schema.systemSettings.key));
  return rows.map((r) => ({ ...r, value: isEncrypted(r.value) ? '********' : r.value }));
}

export async function updateSettings(ctx: Ctx, patch: Record<string, unknown>) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === '********') continue;
    if (key === 'whatsapp.webhook_url') assertWebhookUrl(value);
    // The enforcement rules, the lifecycle keys and the portal issue form's rules are read at every creation and move: a value outside
    // its kind is refused ("Allowed values: …") rather than silently falling back to the default.
    validateEnforcementSetting(key, value);
    await validateOpenListSetting(ctx.tx, key, value);
    const stored = key.endsWith('.password') || key.endsWith('.secret') || key.endsWith('.api_key') ? encryptSecret(String(value)) : value;
    await ctx.tx
      .insert(schema.systemSettings)
      .values({ key, value: stored as never, updatedBy: ctx.user.id })
      .onConflictDoUpdate({ target: schema.systemSettings.key, set: { value: stored as never, updatedBy: ctx.user.id, updatedAt: new Date() } });
  }
  if (Object.keys(patch).some((k) => k.startsWith('whatsapp.'))) resetWhatsAppSettingsCache();
  await ctx.audit({ entityType: 'system_settings', action: 'update', metadata: { keys: Object.keys(patch) } });
  return listSettings(ctx);
}

/**
 * "Use the shipped defaults" for a settings group (`enforcement` is the only one in
 * this batch): writes every shipped enforcement rule at its default and the flipped
 * lifecycle keys at their shipped value, with the registry descriptions, over the
 * stored rows; `keys` names a subset (a row's "Shipped default" link). Audited as
 * `system_settings.reset` with the keys written.
 */
export async function resetSettings(ctx: Ctx, group: 'enforcement', keys?: string[]) {
  const rows = enforcementResetValues(group, keys);
  for (const row of rows) {
    await ctx.tx
      .insert(schema.systemSettings)
      .values({ key: row.key, value: row.value as never, description: row.description ?? undefined, updatedBy: ctx.user.id })
      .onConflictDoUpdate({ target: schema.systemSettings.key, set: { value: row.value as never, updatedBy: ctx.user.id, updatedAt: new Date(), ...(row.description ? { description: row.description } : {}) } });
  }
  await ctx.audit({ entityType: 'system_settings', action: 'reset', metadata: { group, keys: rows.map((r) => r.key) } });
  return listSettings(ctx);
}

/**
 * How many shipped enforcement rules (and flipped lifecycle keys) are stored at a
 * value other than the shipped default: an upgraded installation receives every
 * new rule relaxed, so this is the door Administration → Overview shows until "Use
 * the shipped defaults" is clicked. A missing row reads as the default.
 */
export async function enforcementRelaxedCount(tx: Ctx['tx']): Promise<number> {
  const rules = shippedEnforcementRules();
  const flips = ENFORCEMENT_FLIPPED_DEFAULTS.filter((f) => f.enforcedIn <= ENFORCEMENT_SHIPPED_THROUGH);
  const keys = [...rules.map((r) => r.key as string), ...flips.map((f) => f.key)];
  const rows = await tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, keys));
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  let n = 0;
  for (const r of rules) if (stored.has(r.key) && !enforcementIsDefault(r.key, stored.get(r.key))) n++;
  for (const f of flips) if (stored.has(f.key) && stored.get(f.key) !== f.to) n++;
  return n;
}

export async function getSetting<T = unknown>(ctx: Ctx, key: string, fallback: T): Promise<T> {
  const [row] = await ctx.tx.select().from(schema.systemSettings).where(eq(schema.systemSettings.key, key)).limit(1);
  return (row?.value as T) ?? fallback;
}

export async function optionsByIds(ctx: Ctx, ids: (string | null | undefined)[]) {
  const clean = [...new Set(ids.filter((x): x is string => !!x))];
  if (!clean.length) return new Map<string, typeof schema.configOptions.$inferSelect>();
  const rows = await ctx.tx.select().from(schema.configOptions).where(inArray(schema.configOptions.id, clean));
  return new Map(rows.map((r) => [r.id, r]));
}

// ---------------------------------------------------------------- admin attention

export interface AttentionItem {
  key: string;
  label: string;
  count: number;
  tone: 'bad' | 'warn' | 'info';
  /** Where to act on it in the web app. */
  to: string;
}

/**
 * What an administrator should look at now: delivery failures, silent
 * integrations, expiring access, findings to review and configuration gaps.
 * Only items with a count above zero are returned.
 */
/**
 * Active, non-default SLA policies nothing points at: no contract, no contract
 * service, no service default and no catalog item. Suppressed (0) while the
 * installation has no contract at all, so a database that has only the shipped
 * defaults (Gold 24x7, Silver 24x7, Gold 9x5 beside the default Standard 9x5)
 * does not report them as a problem on day one; once the first contract exists,
 * the item lists the policies still waiting to be sold or retired.
 */
export async function unusedSlaPolicyCount(tx: Ctx['tx']): Promise<number> {
  const [anyContract] = await tx.select({ id: schema.contracts.id }).from(schema.contracts).limit(1);
  if (!anyContract) return 0;
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.slaPolicies)
    .where(
      and(
        eq(schema.slaPolicies.isActive, true),
        eq(schema.slaPolicies.isDefault, false),
        sql`not exists (select 1 from ${schema.contracts} where ${schema.contracts.slaPolicyId} = ${schema.slaPolicies.id})`,
        sql`not exists (select 1 from ${schema.contractServices} where ${schema.contractServices.slaPolicyId} = ${schema.slaPolicies.id})`,
        sql`not exists (select 1 from ${schema.services} where ${schema.services.defaultSlaPolicyId} = ${schema.slaPolicies.id})`,
        sql`not exists (select 1 from ${schema.catalogItems} where ${schema.catalogItems.slaPolicyId} = ${schema.slaPolicies.id})`,
      ),
    );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Resolved tickets the auto-close job skips because a person could not close them either: open or in-progress tasks
 * while `enforcement.open_tasks_block_resolve` is on (the post-implementation review has its own count, `resolvedPirMissingCount`). Zero while the rule
 * is relaxed: the job then closes them.
 */
export async function resolvedNotClosableCount(ctx: Ctx): Promise<number> {
  const tx = ctx.tx;
  const enf = await loadEnforcement(tx);
  if (!enf['enforcement.open_tasks_block_resolve']) return 0;
  // The list's SOC fence (`visibilityConds`): the count reproduces on the door's list and never reveals SOC tickets to a viewer without soc:read.
  const fence = ctx.can('soc:read') ? [] : [ne(schema.tickets.domain, 'soc')];
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.tickets)
    .where(and(...fence, sql`${schema.tickets.statusId} in (select id from ${schema.configOptions} where ${schema.configOptions.type} = 'ticket_status' and ${schema.configOptions.statusCategory} = 'resolved')`, openTasksSql(schema.tickets.id)));
  return Number(rows[0]?.n ?? 0);
}

/**
 * Resolved changes the auto-close job skips because the post-implementation review is missing (`enforcement.change_pir_required`:
 * every non-standard change under `all`, high-risk ones under `high_risk`). Zero while the rule is relaxed to `none`.
 */
export async function resolvedPirMissingCount(ctx: Ctx): Promise<{ count: number; highRiskOnly: boolean }> {
  const tx = ctx.tx;
  const enf = await loadEnforcement(tx);
  const held = pirHeldSql(enf, schema.tickets.id, schema.tickets.type);
  if (!held) return { count: 0, highRiskOnly: false };
  const fence = ctx.can('soc:read') ? [] : [ne(schema.tickets.domain, 'soc')];
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.tickets)
    .where(and(...fence, sql`${schema.tickets.statusId} in (select id from ${schema.configOptions} where ${schema.configOptions.type} = 'ticket_status' and ${schema.configOptions.statusCategory} = 'resolved')`, held));
  return { count: Number(rows[0]?.n ?? 0), highRiskOnly: enf['enforcement.change_pir_required'] === 'high_risk' };
}

/**
 * Active, live customers with no configuration item and no asset: `enforcement.ci_before_resolve` passes their incidents, so the gap
 * is shown here rather than hidden. Zero while the rule is relaxed. A customer still being set up (or a prospect) is left to its
 * Setup strip, like every other gap of a customer that is not live yet; the door filters the same way (`onboarding=complete`).
 */
export async function customersWithoutCmdbCount(tx: Ctx['tx']): Promise<number> {
  const enf = await loadEnforcement(tx);
  if (enf['enforcement.ci_before_resolve'] === 'none') return 0;
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.customers)
    .where(and(eq(schema.customers.isActive, true), CUSTOMER_LIVE_SQL, sql`not exists (select 1 from ${schema.cis} c where c.customer_id = ${schema.customers.id})`, sql`not exists (select 1 from ${schema.assets} a where a.customer_id = ${schema.customers.id})`));
  return Number(rows[0]?.n ?? 0);
}

/**
 * Active, live customers with nobody who may approve: a staff request for their approval is refused with the remedy under
 * `enforcement.approval_customer_approver_required`, and a catalog request falls back to the staff workflow with a note,
 * so the gap is shown here. Zero while the rule is relaxed. The same predicate as `canApproveFor`. A customer still being
 * set up shows the gap on its Setup strip instead (the go-live item of `enforcement.customer_approver_required`).
 */
export async function customersWithoutApproverCount(tx: Ctx['tx']): Promise<number> {
  const enf = await loadEnforcement(tx);
  if (!enf['enforcement.approval_customer_approver_required']) return 0;
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.customers)
    .where(and(eq(schema.customers.isActive, true), CUSTOMER_LIVE_SQL, sql`not ${customerHasApproverSql(schema.customers.id)}`));
  return Number(rows[0]?.n ?? 0);
}

/**
 * Resolved major incidents the auto-close job skips because the post-incident review is not complete
 * (`enforcement.major_review_before_close`). Zero while the rule is relaxed.
 */
export async function resolvedMajorReviewMissingCount(ctx: Ctx): Promise<number> {
  const tx = ctx.tx;
  const enf = await loadEnforcement(tx);
  const held = majorReviewHeldSql(enf, schema.tickets.id, schema.tickets.isMajor);
  if (!held) return 0;
  const fence = ctx.can('soc:read') ? [] : [ne(schema.tickets.domain, 'soc')];
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.tickets)
    .where(and(...fence, sql`${schema.tickets.statusId} in (select id from ${schema.configOptions} where ${schema.configOptions.type} = 'ticket_status' and ${schema.configOptions.statusCategory} = 'resolved')`, held));
  return Number(rows[0]?.n ?? 0);
}

/** The ids of the ticket sources an integration writes (monitoring, the SIEM, the API): the alert tickets of the door below. */
async function alertSourceIds(tx: Ctx['tx']): Promise<string[]> {
  const rows = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_source'), inArray(schema.configOptions.key, ['monitoring', 'siem', 'api'])));
  return rows.map((r) => r.id);
}

/**
 * The configuration completeness counters of commit 6 (Administration → Overview): what the configuration rules
 * (`enforcement.catalog_item_team_required` … `enforcement.msp_user_team_required`) would refuse if the row were saved
 * today, plus the gaps the rules exempt and leave to be seen here (discovered configuration items without an owner,
 * seeded teams without a manager, alert tickets without a classification) and the deferred ones no rule guards yet (SLA
 * policies without targets, programmes without a site or checklist, escalation rules without an action, published
 * articles without a category). A counter guarded by a rule reads zero while that rule is relaxed, like the others;
 * every number is a door whose list filter reproduces it.
 */
export async function configurationCounts(ctx: Ctx) {
  const tx = ctx.tx;
  const enf = await loadEnforcement(tx);
  const n = sql<number>`count(*)::int`;
  const count = async (q: PromiseLike<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
  const teamRoles = enf['enforcement.msp_user_team_roles'];
  const sources = await alertSourceIds(tx);
  // SIEM alerts are SOC tickets: the list's SOC fence applies, so the count reproduces on the door for a viewer without soc:read.
  const socFence = ctx.can('soc:read') ? [] : [ne(schema.tickets.domain, 'soc')];
  const [catalogItemsWithoutTeam, catalogItemsWithoutCategory, servicesWithoutTeam, cisWithoutOwner, cisDiscoveredUnowned, usersWithoutRole, staffWithoutTeam, teamsWithoutManager, assignmentRulesWithoutTeam, slaPoliciesWithoutTargets, programsIncomplete, escalationRulesWithoutAction, articlesUncategorised, alertTicketsUnclassified] = await Promise.all([
    enf['enforcement.catalog_item_team_required'] ? count(tx.select({ n }).from(schema.catalogItems).where(isNull(schema.catalogItems.teamId))) : 0,
    enf['enforcement.catalog_item_category_required'] ? count(tx.select({ n }).from(schema.catalogItems).where(isNull(schema.catalogItems.ticketCategoryId))) : 0,
    enf['enforcement.service_team_required'] ? count(tx.select({ n }).from(schema.services).where(and(eq(schema.services.isActive, true), isNull(schema.services.defaultTeamId)))) : 0,
    enf['enforcement.ci_owner_required'] ? count(tx.select({ n }).from(schema.cis).where(and(isNull(schema.cis.ownerTeamId), isNull(schema.cis.discoverySource), ne(schema.cis.status, 'retired')))) : 0,
    enf['enforcement.ci_owner_required'] ? count(tx.select({ n }).from(schema.cis).where(and(isNull(schema.cis.ownerTeamId), isNotNull(schema.cis.discoverySource), ne(schema.cis.status, 'retired')))) : 0,
    enf['enforcement.user_role_required'] ? count(tx.select({ n }).from(schema.users).where(and(eq(schema.users.status, 'active'), sql`not exists (select 1 from ${schema.userRoles} ur where ur.user_id = ${schema.users.id})`))) : 0,
    enf['enforcement.msp_user_team_required'] && teamRoles.length
      ? count(tx.select({ n }).from(schema.users).where(and(eq(schema.users.status, 'active'), eq(schema.users.userType, 'msp'), sql`exists (select 1 from ${schema.userRoles} ur join ${schema.roles} r on r.id = ur.role_id where ur.user_id = ${schema.users.id} and r.key in (${sql.join(teamRoles.map((k) => sql`${k}`), sql`, `)}))`, sql`not exists (select 1 from ${schema.teamMembers} tm where tm.user_id = ${schema.users.id})`)))
      : 0,
    enf['enforcement.team_manager_required'] ? count(tx.select({ n }).from(schema.teams).where(and(eq(schema.teams.isActive, true), isNull(schema.teams.managerUserId)))) : 0,
    enf['enforcement.assignment_rule_team_required'] ? count(tx.select({ n }).from(schema.assignmentRules).where(and(eq(schema.assignmentRules.isActive, true), assignmentRuleIncompleteSql))) : 0,
    count(tx.select({ n }).from(schema.slaPolicies).where(and(eq(schema.slaPolicies.isActive, true), sql`not exists (select 1 from ${schema.slaTargets} t where t.policy_id = ${schema.slaPolicies.id})`))),
    count(tx.select({ n }).from(schema.pmPrograms).where(and(eq(schema.pmPrograms.isActive, true), programIncompleteSql))),
    count(tx.select({ n }).from(schema.escalationRules).where(and(eq(schema.escalationRules.isActive, true), escalationRuleWithoutActionSql))),
    count(tx.select({ n }).from(schema.kbArticles).where(and(eq(schema.kbArticles.status, 'published'), isNull(schema.kbArticles.categoryId)))),
    sources.length ? count(tx.select({ n }).from(schema.tickets).where(and(...socFence, inArray(schema.tickets.sourceId, sources), sql`${schema.tickets.statusId} in (select id from ${schema.configOptions} where ${schema.configOptions.type} = 'ticket_status' and ${schema.configOptions.statusCategory} in ('new', 'open', 'pending'))`, or(isNull(schema.tickets.categoryId), sql`${schema.tickets.categoryId} in (select id from ${schema.configOptions} where ${schema.configOptions.type} = 'ticket_service_area')`)))) : 0,
  ]);
  return { catalogItemsWithoutTeam, catalogItemsWithoutCategory, servicesWithoutTeam, cisWithoutOwner, cisDiscoveredUnowned, usersWithoutRole, staffWithoutTeam, teamRoles, teamsWithoutManager, assignmentRulesWithoutTeam, slaPoliciesWithoutTargets, programsIncomplete, escalationRulesWithoutAction, articlesUncategorised, alertTicketsUnclassified, alertSourceIds: sources };
}

/**
 * The onboarding counters of commit 7 (Administration → Overview): the customers still being set up, the live customers with
 * no active contract, and the tickets the two ticket guards flagged instead of refusing (`customer_live_before_tickets` under
 * `portal`, `customer_contract_before_tickets` under `warn`, and the integration exemption of both). Open tickets only (a
 * closed flagged ticket is history); the alert tickets are split out like the classification counter, so the staff number and
 * the alert number are disjoint and each reproduces on its door. A counter whose rule is relaxed to `none` reads zero.
 */
export async function onboardingCounts(ctx: Ctx) {
  const tx = ctx.tx;
  const enf = await loadEnforcement(tx);
  const n = sql<number>`count(*)::int`;
  const count = async (q: PromiseLike<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
  const alerts = await alertSourceIds(tx);
  const staffSources = (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_source'), alerts.length ? notInArray(schema.configOptions.id, alerts) : sql`true`))).map((r) => r.id);
  const socFence = ctx.can('soc:read') ? [] : [ne(schema.tickets.domain, 'soc')];
  const open = sql`${schema.tickets.statusId} in (select id from ${schema.configOptions} where ${schema.configOptions.type} = 'ticket_status' and ${schema.configOptions.statusCategory} in ('new', 'open', 'pending'))`;
  const liveOn = enf['enforcement.customer_live_before_tickets'] !== 'none';
  const contractOn = enf['enforcement.customer_contract_before_tickets'] !== 'none';
  const [customersOnboarding, customersWithoutContract, ticketsOnOnboardingCustomers, ticketsWithoutContract, alertTicketsWithoutContract] = await Promise.all([
    count(tx.select({ n }).from(schema.customers).where(and(eq(schema.customers.isActive, true), isNull(schema.customers.onboardingCompletedAt), sql`not ${CUSTOMER_PROSPECT_SQL}`))),
    contractOn ? count(tx.select({ n }).from(schema.customers).where(and(eq(schema.customers.isActive, true), CUSTOMER_LIVE_SQL, sql`not ${customerHasCoveringContractSql(schema.customers.id)}`))) : 0,
    // Only while the customer is still not live: go-live takes its tickets off the counter (and off the door's list).
    liveOn ? count(tx.select({ n }).from(schema.tickets).where(and(...socFence, open, ticketFlagSql(schema.tickets.customFields, 'onboarding'), ticketCustomerNotLiveSql(schema.tickets.customerId)))) : 0,
    contractOn && staffSources.length ? count(tx.select({ n }).from(schema.tickets).where(and(...socFence, open, ticketFlagSql(schema.tickets.customFields, 'noCoveringContract'), inArray(schema.tickets.sourceId, staffSources)))) : 0,
    contractOn && alerts.length ? count(tx.select({ n }).from(schema.tickets).where(and(...socFence, open, ticketFlagSql(schema.tickets.customFields, 'noCoveringContract'), inArray(schema.tickets.sourceId, alerts)))) : 0,
  ]);
  return { customersOnboarding, customersWithoutContract, ticketsOnOnboardingCustomers, ticketsWithoutContract, alertTicketsWithoutContract, staffSourceIds: staffSources, alertSourceIds: alerts };
}

/** An escalation rule whose `actions` carry nothing that is on: every value false, null, empty text, an empty list or an empty object. */
const escalationRuleWithoutActionSql = sql`not exists (select 1 from jsonb_each(coalesce(${schema.escalationRules.actions}, '{}'::jsonb)) e where e.value not in ('false'::jsonb, 'null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb))`;

export async function attention(ctx: Ctx): Promise<{ items: AttentionItem[] }> {
  if (!ctx.can('admin:config') && !ctx.can('admin:system')) throw new ForbiddenError('Missing permission: admin:config or admin:system');
  const now = Date.now();
  const dayAgo = new Date(now - 24 * 3_600_000);
  const in14Days = new Date(now + 14 * 86_400_000);
  const n = sql<number>`count(*)::int`;
  const count = async (q: PromiseLike<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
  const [outboxFailed, integrationsSilent, keysExpiring, findingsPending, policiesUnused, usersInvited, usersLocked, assignmentOff, escalationOff, enforcementRelaxed, resolvedNotClosable, pirMissing, customersWithoutCmdb, customersWithoutApprover, majorReviewMissing, cfg, onb] = await Promise.all([
    count(ctx.tx.select({ n }).from(schema.notificationOutbox).where(and(eq(schema.notificationOutbox.status, 'failed'), gte(schema.notificationOutbox.createdAt, dayAgo)))),
    count(ctx.tx.select({ n }).from(schema.integrations).where(and(eq(schema.integrations.isActive, true), or(lt(schema.integrations.lastEventAt, dayAgo), and(isNull(schema.integrations.lastEventAt), lt(schema.integrations.createdAt, dayAgo)))))),
    count(ctx.tx.select({ n }).from(schema.apiKeys).where(and(isNull(schema.apiKeys.revokedAt), isNotNull(schema.apiKeys.expiresAt), lte(schema.apiKeys.expiresAt, in14Days)))),
    count(ctx.tx.select({ n }).from(schema.discoveryFindings).where(eq(schema.discoveryFindings.status, 'pending'))),
    unusedSlaPolicyCount(ctx.tx),
    count(ctx.tx.select({ n }).from(schema.users).where(eq(schema.users.status, 'invited'))),
    count(ctx.tx.select({ n }).from(schema.users).where(eq(schema.users.status, 'locked'))),
    count(ctx.tx.select({ n }).from(schema.assignmentRules).where(eq(schema.assignmentRules.isActive, false))),
    count(ctx.tx.select({ n }).from(schema.escalationRules).where(eq(schema.escalationRules.isActive, false))),
    enforcementRelaxedCount(ctx.tx),
    resolvedNotClosableCount(ctx),
    resolvedPirMissingCount(ctx),
    customersWithoutCmdbCount(ctx.tx),
    customersWithoutApproverCount(ctx.tx),
    resolvedMajorReviewMissingCount(ctx),
    configurationCounts(ctx),
    onboardingCounts(ctx),
  ]);
  const all: AttentionItem[] = [
    { key: 'enforcement_relaxed', label: 'Enforcement rules relaxed from the shipped defaults', count: enforcementRelaxed, tone: 'warn', to: '/admin/settings?group=enforcement&view=changed' },
    { key: 'resolved_not_closable', label: 'Resolved tickets automatic closure cannot close (open tasks)', count: resolvedNotClosable, tone: 'warn', to: '/tickets?statusCategory=resolved&openTasks=true' },
    { key: 'resolved_pir_missing', label: 'Resolved changes automatic closure cannot close (no post-implementation review)', count: pirMissing.count, tone: 'warn', to: `/tickets?statusCategory=resolved&type=change&pirMissing=true${pirMissing.highRiskOnly ? '&riskLevel=high' : ''}` },
    { key: 'resolved_major_review_missing', label: 'Resolved major incidents automatic closure cannot close (no post-incident review)', count: majorReviewMissing, tone: 'warn', to: '/tickets?statusCategory=resolved&type=incident&majorReviewMissing=true' },
    { key: 'customers_without_cmdb', label: 'Customers with no configuration items and no assets (the CI rule passes them)', count: customersWithoutCmdb, tone: 'info', to: '/customers/accounts?cmdb=none&onboarding=complete' },
    { key: 'customers_without_approver', label: 'Customers whose approvals fall back to staff (nobody there may approve)', count: customersWithoutApprover, tone: 'info', to: '/customers/accounts?approver=none&onboarding=complete' },
    { key: 'outbox_failed', label: 'Notification deliveries failed in the last 24 hours', count: outboxFailed, tone: 'bad', to: '/admin/outbox' },
    { key: 'integrations_silent', label: 'Active integrations with no events in the last 24 hours', count: integrationsSilent, tone: 'warn', to: '/admin/integrations?tab=integrations' },
    { key: 'api_keys_expiring', label: 'API keys expired or expiring within 14 days', count: keysExpiring, tone: 'warn', to: '/admin/api-keys' },
    { key: 'discovery_findings_pending', label: 'Discovery findings waiting for review', count: findingsPending, tone: 'info', to: '/cmdb/discovery/findings?status=pending' },
    { key: 'sla_policies_unused', label: 'SLA policies no contract, service or catalog item uses', count: policiesUnused, tone: 'info', to: '/admin/sla' },
    { key: 'users_invited', label: 'Invited users who have not signed in yet', count: usersInvited, tone: 'info', to: '/admin/users?status=invited' },
    { key: 'users_locked', label: 'Locked user accounts', count: usersLocked, tone: 'warn', to: '/admin/users?status=locked' },
    { key: 'assignment_rules_disabled', label: 'Assignment rules disabled', count: assignmentOff, tone: 'info', to: '/admin/assignment-rules' },
    { key: 'escalation_rules_disabled', label: 'Escalation rules disabled', count: escalationOff, tone: 'info', to: '/admin/escalation-rules' },
    // Configuration completeness (commit 6): what the configuration rules refuse on save, the gaps they exempt and the deferred ones.
    { key: 'catalog_items_without_team', label: 'Catalog items without a fulfilment team', count: cfg.catalogItemsWithoutTeam, tone: 'warn', to: '/admin/catalog?withoutTeam=true&inactive=true' },
    { key: 'catalog_items_without_category', label: 'Catalog items without a ticket category', count: cfg.catalogItemsWithoutCategory, tone: 'warn', to: '/admin/catalog?withoutCategory=true&inactive=true' },
    { key: 'services_without_team', label: 'Active services without a default team', count: cfg.servicesWithoutTeam, tone: 'warn', to: '/admin/services?withoutTeam=true' },
    { key: 'cis_without_owner', label: 'Configuration items made by hand without an owner team', count: cfg.cisWithoutOwner, tone: 'warn', to: '/cmdb/cis?unowned=true&discovered=false&live=true' },
    { key: 'cis_discovered_unowned', label: 'Discovered configuration items without an owner team', count: cfg.cisDiscoveredUnowned, tone: 'info', to: '/cmdb/cis?unowned=true&discovered=true&live=true' },
    { key: 'users_without_role', label: 'Active users with no role', count: cfg.usersWithoutRole, tone: 'warn', to: '/admin/users?status=active&withoutRole=true' },
    { key: 'staff_without_team', label: 'Staff in a queue role who belong to no team', count: cfg.staffWithoutTeam, tone: 'warn', to: `/admin/users?userType=msp&status=active&withoutTeam=true&roleKey=${encodeURIComponent(cfg.teamRoles.join(','))}` },
    { key: 'teams_without_manager', label: 'Active teams without a manager', count: cfg.teamsWithoutManager, tone: 'warn', to: '/admin/teams?withoutManager=true' },
    { key: 'assignment_rules_without_team', label: 'Active assignment rules without a team or engineer', count: cfg.assignmentRulesWithoutTeam, tone: 'warn', to: '/admin/assignment-rules?withoutTeam=true' },
    { key: 'sla_policies_without_targets', label: 'Active SLA policies with no targets', count: cfg.slaPoliciesWithoutTargets, tone: 'warn', to: '/admin/sla?withoutTargets=true' },
    { key: 'programs_without_site_or_checklist', label: 'Maintenance programmes without a site or a checklist', count: cfg.programsIncomplete, tone: 'warn', to: '/maintenance?tab=programs&isActive=true&incomplete=true' },
    { key: 'escalation_rules_without_action', label: 'Active escalation rules that do nothing', count: cfg.escalationRulesWithoutAction, tone: 'warn', to: '/admin/escalation-rules?withoutAction=true' },
    { key: 'articles_published_uncategorised', label: 'Published articles without a category', count: cfg.articlesUncategorised, tone: 'info', to: '/knowledge/articles?status=published&withoutCategory=true' },
    { key: 'alert_tickets_without_classification', label: 'Open alert tickets without a classification', count: cfg.alertTicketsUnclassified, tone: 'info', to: `/tickets?statusCategory=new,open,pending&unclassified=true&sourceId=${cfg.alertSourceIds.join(',')}` },
    // Commit 7: onboarding.
    { key: 'customers_onboarding', label: 'Customers still being set up', count: onb.customersOnboarding, tone: 'info', to: '/customers/accounts?onboarding=incomplete' },
    { key: 'customers_without_contract', label: 'Live customers with no active contract', count: onb.customersWithoutContract, tone: 'warn', to: '/customers/accounts?contract=none&onboarding=complete' },
    { key: 'tickets_on_onboarding_customers', label: 'Open tickets raised for customers still being set up', count: onb.ticketsOnOnboardingCustomers, tone: 'info', to: '/tickets?statusCategory=new,open,pending&onboarding=true' },
    { key: 'tickets_without_contract', label: 'Open incidents and requests raised with no covering contract', count: onb.ticketsWithoutContract, tone: 'warn', to: `/tickets?statusCategory=new,open,pending&noCoveringContract=true&sourceId=${onb.staffSourceIds.join(',')}` },
    { key: 'alert_tickets_without_contract', label: 'Open alert tickets with no covering contract (integrations are exempt from the rule)', count: onb.alertTicketsWithoutContract, tone: 'info', to: `/tickets?statusCategory=new,open,pending&noCoveringContract=true&sourceId=${onb.alertSourceIds.join(',')}` },
  ];
  return { items: all.filter((i) => i.count > 0) };
}
