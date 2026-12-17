import { eq, and, asc, sql, inArray, isNull, getTableColumns, type SQL } from 'drizzle-orm';
import { enforcementFieldLabels } from '@itsm/shared';
import { alias } from 'drizzle-orm/pg-core';
import type { Ctx } from '@/core/context';
import { schema } from '@/db/client';
import { NotFoundError, ValidationError, ConflictError, ForbiddenError } from '@/core/errors';
import { loadEnforcement, refuseRules } from '@/modules/config/enforcement';
import { diffChanges } from '@/core/audit';
import { isCustomerUser } from '@/core/authz';
import { tombstone, clearTombstone } from '@/seed/catalog/tombstones';
import { classificationPath } from '@/modules/tickets/classification';

/**
 * Service request catalog: request types with their own forms, approvals, SLA
 * and fulfilment team. Customer users see only active, portal-visible items
 * that are either global or explicitly offered to their organization.
 */

export const FORM_FIELD_TYPES = ['text', 'textarea', 'number', 'select', 'date', 'boolean', 'email'] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export interface FormField {
  key: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
  options?: string[];
  helpText?: string;
  placeholder?: string;
}

export interface CatalogItemInput {
  key: string;
  name: string;
  description?: string | null;
  categoryId?: string | null;
  icon?: string | null;
  formSchema?: FormField[];
  slaPolicyId?: string | null;
  teamId?: string | null;
  approvalWorkflowId?: string | null;
  ticketCategoryId?: string | null;
  defaultPriorityId?: string | null;
  serviceId?: string | null;
  fulfilmentInstructions?: string | null;
  /** A `fulfilment_class` option (F1 to F4): the request's resolution clock inside the customer's policy. Null leaves the policy's request row. */
  fulfilmentClassId?: string | null;
  /** Provenance and administration notes (`sourceId`, `assignmentGroup`, `fulfilmentClass` of a loaded default); `system` is the seed's and never written by a client. */
  metadata?: Record<string, unknown>;
  customerIds?: string[];
  portalVisible?: boolean;
  isActive?: boolean;
  sortOrder?: number;
}

/** The most a client may store in `metadata` (a handful of provenance keys; the loaded defaults are well under 1 KB). */
export const METADATA_MAX_BYTES = 4096;

/**
 * The metadata a write stores: the client's record with `system` taken from the
 * row as it was (true on a loaded default, absent on an administrator's own
 * row), so a client can neither lock a row it made nor unlock a seeded key.
 */
export function mergeMetadata(input: Record<string, unknown> | undefined, before: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('metadata must be an object');
  const { system: _client, ...rest } = input;
  const size = Buffer.byteLength(JSON.stringify(rest), 'utf8');
  if (size > METADATA_MAX_BYTES) throw new ValidationError(`metadata is ${size} bytes; at most ${METADATA_MAX_BYTES} are stored`);
  const system = (before as { system?: unknown } | null | undefined)?.system === true;
  return system ? { ...rest, system: true } : rest;
}

export interface ListFilters {
  portal?: boolean;
  customerId?: string;
  categoryId?: string;
  /** Items whose ticket category (the activity sub) sits under this classification root (`ticket_service_area`). */
  rootId?: string;
  /** Items whose ticket category is this sub. */
  ticketCategoryId?: string;
  /** The assignment group of the request master the item was loaded from (`metadata.assignmentGroup`), the Source group pill. */
  sourceGroup?: string;
  teamId?: string;
  /** Items without a fulfilment team / without a ticket category (the doors of Administration → Overview). */
  withoutTeam?: boolean;
  withoutCategory?: boolean;
  active?: boolean;
  q?: string;
  /** Only these rows (the portal's item route narrows the fenced list to the one picked); an empty array matches nothing. */
  ids?: string[];
}

/**
 * The one field every form-less item asks (N17): a request never arrives with
 * only a summary. Shown by the portal and the staff form whenever an item's
 * `formSchema` is empty, and required by `validateFormData` through
 * `effectiveFormSchema`; an administrator who wants other fields gives the
 * item a form of its own, which replaces it.
 */
export const DETAILS_FIELD: FormField = { key: 'details', label: 'Details', type: 'textarea', required: true, helpText: 'What exactly is needed, for which system, user or site, and by when' };

/** The fields a request on this item must fill: the item's own form, or the implicit Details field when it has none. */
export function effectiveFormSchema(fields: unknown): FormField[] {
  const own = Array.isArray(fields) ? (fields as FormField[]) : [];
  return own.length ? own : [DETAILS_FIELD];
}

const KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

/** Validates a request form definition: key format, types, select options, uniqueness. */
export function validateFormSchema(fields: unknown): FormField[] {
  if (fields === undefined || fields === null) return [];
  if (!Array.isArray(fields)) throw new ValidationError('formSchema must be an array of fields');
  const seen = new Set<string>();
  const out: FormField[] = [];
  fields.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new ValidationError(`Form field #${i + 1} is invalid`);
    const f = raw as Record<string, unknown>;
    const key = String(f.key ?? '').trim();
    const label = String(f.label ?? '').trim();
    const type = String(f.type ?? 'text') as FormFieldType;
    if (!KEY_RE.test(key)) throw new ValidationError(`Form field #${i + 1}: key "${key}" must start with a letter and contain only letters, digits and underscores`);
    if (!label) throw new ValidationError(`Form field "${key}" needs a label`);
    if (!(FORM_FIELD_TYPES as readonly string[]).includes(type)) throw new ValidationError(`Form field "${key}": unsupported type "${type}"`);
    if (seen.has(key.toLowerCase())) throw new ValidationError(`Form field key "${key}" is used more than once`);
    seen.add(key.toLowerCase());
    const field: FormField = { key, label, type, required: !!f.required };
    if (type === 'select') {
      const options = Array.isArray(f.options) ? f.options.map((o) => String(o).trim()).filter(Boolean) : [];
      if (!options.length) throw new ValidationError(`Select field "${key}" needs at least one option`);
      if (new Set(options).size !== options.length) throw new ValidationError(`Select field "${key}" has duplicate options`);
      field.options = options;
    }
    if (typeof f.helpText === 'string' && f.helpText.trim()) field.helpText = f.helpText.trim();
    if (typeof f.placeholder === 'string' && f.placeholder.trim()) field.placeholder = f.placeholder.trim();
    out.push(field);
  });
  return out;
}

async function assertOption(ctx: Ctx, id: string | null | undefined, type: string, what: string) {
  if (!id) return;
  const [row] = await ctx.tx.select({ type: schema.configOptions.type }).from(schema.configOptions).where(eq(schema.configOptions.id, id)).limit(1);
  if (!row || row.type !== type) throw new ValidationError(`${what} must reference a ${type.replace(/_/g, ' ')} option`);
}

async function assertRefs(ctx: Ctx, input: Partial<CatalogItemInput>) {
  await assertOption(ctx, input.categoryId, 'service_category', 'Catalog category');
  await assertOption(ctx, input.ticketCategoryId, 'ticket_category', 'Ticket category');
  await assertOption(ctx, input.defaultPriorityId, 'ticket_priority', 'Default priority');
  await assertOption(ctx, input.fulfilmentClassId, 'fulfilment_class', 'Fulfilment class');
  if (input.slaPolicyId) {
    const [p] = await ctx.tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.id, input.slaPolicyId)).limit(1);
    if (!p) throw new ValidationError('SLA policy not found');
  }
  if (input.teamId) {
    const [t] = await ctx.tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.id, input.teamId)).limit(1);
    if (!t) throw new ValidationError('Team not found');
  }
  if (input.approvalWorkflowId) {
    const [w] = await ctx.tx.select({ id: schema.approvalWorkflows.id }).from(schema.approvalWorkflows).where(eq(schema.approvalWorkflows.id, input.approvalWorkflowId)).limit(1);
    if (!w) throw new ValidationError('Approval workflow not found');
  }
  if (input.serviceId) {
    const [s] = await ctx.tx.select({ id: schema.services.id }).from(schema.services).where(eq(schema.services.id, input.serviceId)).limit(1);
    if (!s) throw new ValidationError('Service not found');
  }
  if (input.customerIds?.length) {
    const ids = [...new Set(input.customerIds)];
    const rows = await ctx.tx.select({ id: schema.customers.id }).from(schema.customers).where(inArray(schema.customers.id, ids));
    if (rows.length !== ids.length) throw new ValidationError('One or more customers were not found');
  }
}

/**
 * An active item is complete (`enforcement.catalog_item_team_required`, `enforcement.catalog_item_category_required`): a
 * fulfilment team and a ticket category, which satisfies the classification rule for every request raised from it. An
 * inactive item may be saved half-built (and is counted on Administration → Overview). `merged` is the row as it will
 * stand: the input on create, before + patch on update. Both rules are reported in one refusal.
 */
async function assertActiveItemComplete(tx: Ctx['tx'], merged: { name: string; isActive?: boolean | null; teamId?: string | null; ticketCategoryId?: string | null }) {
  if (merged.isActive === false) return;
  const enf = await loadEnforcement(tx);
  const missing: Parameters<typeof refuseRules>[0] = [];
  if (enf['enforcement.catalog_item_team_required'] && !merged.teamId) missing.push({ rule: 'enforcement.catalog_item_team_required', fields: ['teamId'], labels: enforcementFieldLabels(['teamId']) });
  if (enf['enforcement.catalog_item_category_required'] && !merged.ticketCategoryId) missing.push({ rule: 'enforcement.catalog_item_category_required', fields: ['ticketCategoryId'], labels: enforcementFieldLabels(['ticketCategoryId']) });
  refuseRules(missing, { name: merged.name });
}

/** The ticket category (activity sub) joined for the root filter and the path. */
const ticketCategory = alias(schema.configOptions, 'ticket_category_option');
/** The sub's service area (Main), joined for the list's order: Main › Sub › item in the masters' order, so the Workplace nine sit together under End User Computing instead of interleaving with the firewall items by bare sort order. */
const rootArea = alias(schema.configOptions, 'root_area_option');

const itemColumns = () => ({
  ...getTableColumns(schema.catalogItems),
  categoryLabel: schema.configOptions.label,
  slaPolicyName: schema.slaPolicies.name,
  teamName: schema.teams.name,
  approvalWorkflowName: schema.approvalWorkflows.name,
  serviceName: schema.services.name,
  ticketCount: sql<number>`(select count(*)::int from ${schema.tickets} t where t.catalog_item_id = ${schema.catalogItems.id})`,
});

function baseQuery(ctx: Ctx) {
  return ctx.tx
    .select(itemColumns())
    .from(schema.catalogItems)
    .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.catalogItems.categoryId))
    .leftJoin(ticketCategory, eq(ticketCategory.id, schema.catalogItems.ticketCategoryId))
    .leftJoin(rootArea, eq(rootArea.id, ticketCategory.parentId))
    .leftJoin(schema.slaPolicies, eq(schema.slaPolicies.id, schema.catalogItems.slaPolicyId))
    .leftJoin(schema.teams, eq(schema.teams.id, schema.catalogItems.teamId))
    .leftJoin(schema.approvalWorkflows, eq(schema.approvalWorkflows.id, schema.catalogItems.approvalWorkflowId))
    .leftJoin(schema.services, eq(schema.services.id, schema.catalogItems.serviceId));
}

const offeredTo = (customerId: string) => sql`(cardinality(${schema.catalogItems.customerIds}) = 0 OR ${customerId}::uuid = ANY(${schema.catalogItems.customerIds}))`;

type LabelledRow = { ticketCategoryId: string | null; defaultPriorityId: string | null; fulfilmentClassId: string | null; formSchema: Record<string, unknown>[]; metadata: Record<string, unknown> | null };

interface ItemLabels {
  options: Map<string, string>;
  /** The ticket category's chain: `[rootLabel, subLabel]`, or `[subLabel]` for a parentless category. */
  paths: Map<string, { rootId: string | null; rootLabel: string | null; path: string[] }>;
}

async function loadOptionLabels(ctx: Ctx, rows: LabelledRow[]): Promise<ItemLabels> {
  const ids = [...new Set(rows.flatMap((r) => [r.defaultPriorityId, r.fulfilmentClassId]).filter((x): x is string => !!x))];
  const opts = ids.length ? await ctx.tx.select({ id: schema.configOptions.id, label: schema.configOptions.label }).from(schema.configOptions).where(inArray(schema.configOptions.id, ids)) : [];
  const chain = await classificationPath(ctx.tx, rows.map((r) => r.ticketCategoryId));
  const paths = new Map<string, { rootId: string | null; rootLabel: string | null; path: string[] }>();
  for (const [id, node] of chain) {
    const root = node.ancestors[0] ?? null;
    paths.set(id, { rootId: root?.id ?? null, rootLabel: root?.label ?? null, path: [...node.ancestors.map((a) => a.label), node.label] });
  }
  return { options: new Map(opts.map((o) => [o.id, o.label])), paths };
}

/**
 * What a row carries beyond its columns: the option labels (ticket category,
 * default priority, fulfilment class), the ticket category's path as
 * `[rootLabel, subLabel]` with the root id (the Main and Category columns and
 * the portal's grouping), the source group of a loaded default, and the form a
 * request on it must fill (the item's own or the implicit Details field).
 */
function withLabels<T extends LabelledRow>(r: T, labels: ItemLabels) {
  const chain = r.ticketCategoryId ? labels.paths.get(r.ticketCategoryId) : undefined;
  return {
    ...r,
    ticketCategoryLabel: chain ? chain.path[chain.path.length - 1] ?? null : null,
    ticketCategoryPath: chain?.path ?? null,
    rootId: chain?.rootId ?? null,
    rootLabel: chain?.rootLabel ?? null,
    defaultPriorityLabel: r.defaultPriorityId ? labels.options.get(r.defaultPriorityId) ?? null : null,
    fulfilmentClassLabel: r.fulfilmentClassId ? labels.options.get(r.fulfilmentClassId) ?? null : null,
    sourceGroup: typeof r.metadata?.assignmentGroup === 'string' ? (r.metadata.assignmentGroup as string) : null,
    effectiveFormSchema: effectiveFormSchema(r.formSchema),
  };
}

/** The WHERE of a list: the viewer's fence and the filters; shared by the list and the bulk team action so both see the same rows. */
function listConditions(ctx: Ctx, f: ListFilters): SQL[] {
  const conds: SQL[] = [];
  const customerUser = isCustomerUser(ctx.user);
  if (customerUser) {
    if (!ctx.user.customerId) throw new ForbiddenError('Customer context required');
    conds.push(eq(schema.catalogItems.isActive, true), eq(schema.catalogItems.portalVisible, true), offeredTo(ctx.user.customerId));
  } else {
    if (f.portal) conds.push(eq(schema.catalogItems.isActive, true), eq(schema.catalogItems.portalVisible, true));
    if (f.customerId) {
      ctx.requireCustomer(f.customerId);
      conds.push(offeredTo(f.customerId));
    }
    if (f.active !== undefined) conds.push(eq(schema.catalogItems.isActive, f.active));
  }
  if (f.categoryId) conds.push(eq(schema.catalogItems.categoryId, f.categoryId));
  if (f.ticketCategoryId) conds.push(eq(schema.catalogItems.ticketCategoryId, f.ticketCategoryId));
  // A root names every sub under it; a parentless category is its own root.
  if (f.rootId) conds.push(sql`(${ticketCategory.parentId} = ${f.rootId}::uuid OR (${ticketCategory.parentId} IS NULL AND ${ticketCategory.id} = ${f.rootId}::uuid))`);
  if (f.teamId) conds.push(eq(schema.catalogItems.teamId, f.teamId));
  // The doors of Administration → Overview: items without a fulfilment team, items without a ticket category.
  if (f.withoutTeam) conds.push(isNull(schema.catalogItems.teamId));
  if (f.withoutCategory) conds.push(isNull(schema.catalogItems.ticketCategoryId));
  if (f.ids) conds.push(f.ids.length ? inArray(schema.catalogItems.id, f.ids) : sql`false`);
  if (f.sourceGroup?.trim()) conds.push(sql`${schema.catalogItems.metadata}->>'assignmentGroup' = ${f.sourceGroup.trim()}`);
  if (f.q?.trim()) {
    const pattern = `%${f.q.trim().replace(/[%_]/g, (m) => `\\${m}`)}%`;
    // The description is the Main › Sub › Child path of a loaded item; the class code (F2) and the source group are searchable too.
    conds.push(sql`(${schema.catalogItems.name} ILIKE ${pattern} OR ${schema.catalogItems.description} ILIKE ${pattern} OR ${schema.catalogItems.key} ILIKE ${pattern} OR ${schema.catalogItems.metadata}->>'fulfilmentClass' ILIKE ${pattern} OR ${schema.catalogItems.metadata}->>'assignmentGroup' ILIKE ${pattern})`);
  }
  return conds;
}

export async function listItems(ctx: Ctx, f: ListFilters = {}) {
  const customerUser = isCustomerUser(ctx.user);
  const conds = listConditions(ctx, f);
  const rows = await baseQuery(ctx)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(rootArea.sortOrder), asc(rootArea.label), asc(ticketCategory.sortOrder), asc(ticketCategory.label), asc(schema.catalogItems.sortOrder), asc(schema.catalogItems.name));
  const labels = await loadOptionLabels(ctx, rows);
  const items = rows.map((r) => withLabels(r, labels));
  // Customer users never see internal fulfilment details, nor the provenance notes in `metadata`.
  return { items: customerUser ? items.map(({ fulfilmentInstructions: _f, customerIds: _c, ticketCount: _t, metadata: _m, sourceGroup: _g, ...rest }) => rest) : items };
}

/**
 * How many items the filters match, and how many of those are active and
 * portal-visible: the Overview tile's number, under the fence and the filters of
 * the list so it reproduces on the Catalog page without downloading the rows.
 */
export async function countItems(ctx: Ctx, f: ListFilters = {}) {
  const conds = listConditions(ctx, f);
  const [row] = await ctx.tx
    .select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${schema.catalogItems.isActive})::int`,
      portalVisible: sql<number>`count(*) FILTER (WHERE ${schema.catalogItems.isActive} AND ${schema.catalogItems.portalVisible})::int`,
    })
    .from(schema.catalogItems)
    .leftJoin(ticketCategory, eq(ticketCategory.id, schema.catalogItems.ticketCategoryId))
    .where(conds.length ? and(...conds) : undefined);
  return { total: row?.total ?? 0, active: row?.active ?? 0, portalVisible: row?.portalVisible ?? 0 };
}

export async function getItem(ctx: Ctx, id: string) {
  const [row] = await baseQuery(ctx).where(eq(schema.catalogItems.id, id)).limit(1);
  if (!row) throw new NotFoundError('Catalog item');
  if (isCustomerUser(ctx.user)) {
    const visible = row.isActive && row.portalVisible && (!row.customerIds.length || (ctx.user.customerId ? row.customerIds.includes(ctx.user.customerId) : false));
    if (!visible) throw new NotFoundError('Catalog item');
    const { fulfilmentInstructions: _f, customerIds: _c, ticketCount: _t, sourceGroup: _g, metadata: _m, ...rest } = withLabels(row, await loadOptionLabels(ctx, [row]));
    return rest;
  }
  return withLabels(row, await loadOptionLabels(ctx, [row]));
}

/**
 * Sets the fulfilment team on every item the filter matches (the toolbar's
 * *Set team for the filtered items*): splitting a folded assignment group onto a
 * team of its own is a Source group filter and one call. A team id must name an
 * active team; null clears the team so the assignment rules decide. One
 * statement, one audit entry with the count and the filter; the ids are
 * returned so the page can say which rows moved. `onlyIds` narrows the filter to
 * the rows the page shows: the Catalog page filters client-side over columns
 * the list query cannot express (a team's name, the portal flag), so it sends
 * the ids of its view with the conditions, and only rows in both move.
 */
export async function bulkSetTeam(ctx: Ctx, filter: ListFilters, teamId: string | null, onlyIds?: string[]) {
  if (isCustomerUser(ctx.user)) throw new ForbiddenError('Customer users cannot change the catalog');
  let teamName: string | null = null;
  if (teamId) {
    const [t] = await ctx.tx.select({ id: schema.teams.id, name: schema.teams.name, isActive: schema.teams.isActive }).from(schema.teams).where(eq(schema.teams.id, teamId)).limit(1);
    if (!t) throw new ValidationError('Team not found');
    if (!t.isActive) throw new ValidationError(`${t.name} is inactive; pick an active team`);
    teamName = t.name;
  }
  const { portal: _p, customerId: _c, ...scope } = filter;
  const conds = listConditions(ctx, scope);
  if (onlyIds) {
    if (!onlyIds.length) return { updated: 0, ids: [], teamId, teamName };
    conds.push(inArray(schema.catalogItems.id, [...new Set(onlyIds)]));
  }
  const matched = await ctx.tx
    .select({ id: schema.catalogItems.id })
    .from(schema.catalogItems)
    .leftJoin(ticketCategory, eq(ticketCategory.id, schema.catalogItems.ticketCategoryId))
    .where(conds.length ? and(...conds) : undefined);
  const ids = matched.map((r) => r.id);
  if (!ids.length) return { updated: 0, ids, teamId, teamName };
  if (!teamId) {
    // 30. Clearing the team leaves an active item without a fulfilment team: refused with the first such item's name (deactivate them first, or relax the rule).
    const enf = await loadEnforcement(ctx.tx);
    if (enf['enforcement.catalog_item_team_required']) {
      const [active] = await ctx.tx.select({ name: schema.catalogItems.name }).from(schema.catalogItems).where(and(inArray(schema.catalogItems.id, ids), eq(schema.catalogItems.isActive, true))).orderBy(asc(schema.catalogItems.name)).limit(1);
      if (active) refuseRules([{ rule: 'enforcement.catalog_item_team_required', fields: ['teamId'], labels: enforcementFieldLabels(['teamId']) }], { name: active.name });
    }
  }
  const rows = await ctx.tx.update(schema.catalogItems).set({ teamId, updatedAt: new Date() }).where(inArray(schema.catalogItems.id, ids)).returning({ id: schema.catalogItems.id });
  await ctx.audit({ entityType: 'catalog_item', action: 'bulk_set_team', entityLabel: teamName ?? 'No team', metadata: { teamId, teamName, count: rows.length, filter: scope, ...(onlyIds ? { requested: onlyIds.length } : {}), ids: rows.map((r) => r.id) } });
  return { updated: rows.length, ids: rows.map((r) => r.id), teamId, teamName };
}

const KEY_FORMAT = /^[a-z0-9_]+$/;

export async function createItem(ctx: Ctx, input: CatalogItemInput) {
  const key = input.key.trim().toLowerCase();
  if (!KEY_FORMAT.test(key)) throw new ValidationError('Key may contain only lowercase letters, digits and underscores');
  const [exists] = await ctx.tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, key)).limit(1);
  if (exists) throw new ConflictError(`A catalog item with key "${key}" already exists`);
  const formSchema = validateFormSchema(input.formSchema);
  await assertRefs(ctx, input);
  await assertActiveItemComplete(ctx.tx, { name: input.name.trim(), isActive: input.isActive ?? true, teamId: input.teamId, ticketCategoryId: input.ticketCategoryId });
  // Re-creating a deleted default by hand (same key) lifts its tombstone, so the seed treats the row as the administrator's.
  await clearTombstone(ctx.tx, 'catalog_items', key);
  const [row] = await ctx.tx
    .insert(schema.catalogItems)
    .values({
      key,
      name: input.name.trim(),
      description: input.description ?? null,
      categoryId: input.categoryId ?? null,
      icon: input.icon ?? null,
      formSchema: formSchema as unknown as Record<string, unknown>[],
      slaPolicyId: input.slaPolicyId ?? null,
      teamId: input.teamId ?? null,
      approvalWorkflowId: input.approvalWorkflowId ?? null,
      ticketCategoryId: input.ticketCategoryId ?? null,
      defaultPriorityId: input.defaultPriorityId ?? null,
      serviceId: input.serviceId ?? null,
      fulfilmentInstructions: input.fulfilmentInstructions ?? null,
      fulfilmentClassId: input.fulfilmentClassId ?? null,
      // An administrator's own row: whatever provenance it carries, never the seed's `system` lock.
      metadata: mergeMetadata(input.metadata, null) ?? {},
      customerIds: [...new Set(input.customerIds ?? [])],
      portalVisible: input.portalVisible ?? true,
      isActive: input.isActive ?? true,
      sortOrder: input.sortOrder ?? 0,
    })
    .returning();
  await ctx.audit({ entityType: 'catalog_item', entityId: row.id, entityLabel: row.name, action: 'create', metadata: { key: row.key, fields: formSchema.length } });
  return getItem(ctx, row.id);
}

export async function updateItem(ctx: Ctx, id: string, patch: Partial<CatalogItemInput>) {
  const [before] = await ctx.tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.id, id)).limit(1);
  if (!before) throw new NotFoundError('Catalog item');
  const values: Partial<typeof schema.catalogItems.$inferInsert> = { updatedAt: new Date() };
  if (patch.key !== undefined) {
    const key = patch.key.trim().toLowerCase();
    if (!KEY_FORMAT.test(key)) throw new ValidationError('Key may contain only lowercase letters, digits and underscores');
    if (key !== before.key) {
      // A loaded default's key is what the seed finds it by: renaming it would let the next start insert the default again beside it.
      if ((before.metadata as { system?: unknown } | null)?.system === true) throw new ValidationError('The key of a loaded default cannot be changed; everything else can');
      const [exists] = await ctx.tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, key)).limit(1);
      if (exists) throw new ConflictError(`A catalog item with key "${key}" already exists`);
    }
    values.key = key;
  }
  if (patch.name !== undefined) values.name = patch.name.trim();
  if (patch.formSchema !== undefined) values.formSchema = validateFormSchema(patch.formSchema) as unknown as Record<string, unknown>[];
  await assertRefs(ctx, patch);
  for (const k of ['description', 'categoryId', 'icon', 'slaPolicyId', 'teamId', 'approvalWorkflowId', 'ticketCategoryId', 'defaultPriorityId', 'serviceId', 'fulfilmentInstructions', 'fulfilmentClassId', 'portalVisible', 'isActive', 'sortOrder'] as const) {
    if (patch[k] !== undefined) (values as Record<string, unknown>)[k] = patch[k];
  }
  await assertActiveItemComplete(ctx.tx, { name: values.name ?? before.name, isActive: values.isActive ?? before.isActive, teamId: values.teamId !== undefined ? values.teamId : before.teamId, ticketCategoryId: values.ticketCategoryId !== undefined ? values.ticketCategoryId : before.ticketCategoryId });
  // `system` stays what the row had: a loaded default keeps its lock, an administrator's row never gains one.
  const metadata = mergeMetadata(patch.metadata, before.metadata as Record<string, unknown> | null);
  if (metadata !== undefined) values.metadata = metadata;
  if (patch.customerIds !== undefined) values.customerIds = [...new Set(patch.customerIds)];
  const [after] = await ctx.tx.update(schema.catalogItems).set(values).where(eq(schema.catalogItems.id, id)).returning();
  await ctx.audit({ entityType: 'catalog_item', entityId: id, entityLabel: after.name, action: 'update', changes: diffChanges(before as Record<string, unknown>, values as Record<string, unknown>) });
  return getItem(ctx, id);
}

export async function deleteItem(ctx: Ctx, id: string) {
  const [row] = await ctx.tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.id, id)).limit(1);
  if (!row) throw new NotFoundError('Catalog item');
  const [{ count }] = await ctx.tx.select({ count: sql<number>`count(*)::int` }).from(schema.tickets).where(eq(schema.tickets.catalogItemId, id));
  if (count > 0) throw new ConflictError(`${count} ticket(s) were raised from this catalog item. Deactivate it instead of deleting it.`);
  await ctx.tx.delete(schema.catalogItems).where(eq(schema.catalogItems.id, id));
  // Deleted defaults do not return: the tombstone makes the seed's insert-if-missing skip this key on every later start.
  await tombstone(ctx.tx, 'catalog_items', row.key, { deletedBy: ctx.user.id, name: row.name });
  await ctx.audit({ entityType: 'catalog_item', entityId: id, entityLabel: row.name, action: 'delete', metadata: { key: row.key, tombstoned: true } });
  return { deleted: true };
}

export async function cloneItem(ctx: Ctx, id: string, opts: { key?: string; name?: string } = {}) {
  const [row] = await ctx.tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.id, id)).limit(1);
  if (!row) throw new NotFoundError('Catalog item');
  let key = opts.key?.trim().toLowerCase() || `${row.key}_copy`;
  if (!KEY_FORMAT.test(key)) throw new ValidationError('Key may contain only lowercase letters, digits and underscores');
  for (let i = 2; i < 100; i++) {
    const [exists] = await ctx.tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, key)).limit(1);
    if (!exists) break;
    if (opts.key) throw new ConflictError(`A catalog item with key "${key}" already exists`);
    key = `${row.key}_copy${i}`;
  }
  const { id: _id, createdAt: _c, updatedAt: _u, metadata, ...rest } = row;
  const { system: _system, ...copiedMetadata } = (metadata ?? {}) as Record<string, unknown>;
  await clearTombstone(ctx.tx, 'catalog_items', key);
  const [copy] = await ctx.tx
    .insert(schema.catalogItems)
    // A copy is the administrator's own row: it keeps the source's provenance but not the `system` lock on its key.
    .values({ ...rest, metadata: copiedMetadata, key, name: opts.name?.trim() || `Copy of ${row.name}`, isActive: false })
    .returning();
  await ctx.audit({ entityType: 'catalog_item', entityId: copy.id, entityLabel: copy.name, action: 'clone', metadata: { sourceId: id } });
  return getItem(ctx, copy.id);
}

export async function reorderItems(ctx: Ctx, ids: string[]) {
  for (let i = 0; i < ids.length; i++) await ctx.tx.update(schema.catalogItems).set({ sortOrder: (i + 1) * 10, updatedAt: new Date() }).where(eq(schema.catalogItems.id, ids[i]));
  await ctx.audit({ entityType: 'catalog_item', action: 'reorder', metadata: { ids } });
  return { ok: true };
}

/** Validates submitted form data against an item's form schema (used by ticket/portal creation). */
export function validateFormData(fields: FormField[], data: Record<string, unknown>) {
  const errors: Record<string, string> = {};
  const clean: Record<string, unknown> = {};
  for (const f of fields) {
    const v = data[f.key];
    const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
    if (f.required && empty && f.type !== 'boolean') {
      errors[f.key] = `${f.label} is required`;
      continue;
    }
    if (empty) {
      if (f.type === 'boolean') clean[f.key] = false;
      continue;
    }
    switch (f.type) {
      case 'number': {
        const n = Number(v);
        if (isNaN(n)) errors[f.key] = `${f.label} must be a number`;
        else clean[f.key] = n;
        break;
      }
      case 'boolean':
        clean[f.key] = v === true || v === 'true' || v === 1 || v === '1';
        break;
      case 'select':
        if (!f.options?.includes(String(v))) errors[f.key] = `${f.label} must be one of: ${f.options?.join(', ')}`;
        else clean[f.key] = String(v);
        break;
      case 'email':
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v))) errors[f.key] = `${f.label} must be an email address`;
        else clean[f.key] = String(v).trim();
        break;
      case 'date':
        if (isNaN(new Date(String(v)).getTime())) errors[f.key] = `${f.label} must be a date`;
        else clean[f.key] = String(v);
        break;
      default:
        clean[f.key] = String(v);
    }
  }
  if (Object.keys(errors).length) throw new ValidationError('Request form is incomplete', errors);
  return clean;
}
