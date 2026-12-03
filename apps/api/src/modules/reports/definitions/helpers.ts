import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '@/core/context';
import { isCustomerUser, MAX_REPORT_ROWS, type ReportParams, type ReportColumn } from '../registry';

/** Runs a raw query under the caller's tenant transaction (RLS applies). */
export async function rows<T = Record<string, unknown>>(ctx: Ctx, query: SQL): Promise<T[]> {
  const res = await ctx.tx.execute(query);
  return res.rows as T[];
}

export const EMPTY = sql``;

/** `AND <col> = customer` when a customer is selected. */
export const customerCond = (customerId: string | null | undefined, col: SQL = sql`t.customer_id`) => (customerId ? sql`AND ${col} = ${customerId}::uuid` : EMPTY);

/** `AND <col> within [from, to]` (inclusive days). */
export const rangeCond = (col: SQL, from: string, to: string) => sql`AND ${col} >= ${from}::date AND ${col} < ${to}::date + interval '1 day'`;

/** SOC tickets are hidden from MSP users without soc:read; customer users see their own via RLS. */
export const socCond = (ctx: Ctx, col: SQL = sql`t.domain`) => (!isCustomerUser(ctx) && !ctx.can('soc:read') ? sql`AND ${col} <> 'soc'` : EMPTY);

export const OPEN_STATUS = sql`(SELECT id FROM config_options WHERE type = 'ticket_status' AND status_category IN ('new', 'open', 'pending'))`;
export const openCond = (col: SQL = sql`t.status_id`) => sql`AND ${col} IN ${OPEN_STATUS}`;

export const limitSql = (n = MAX_REPORT_ROWS) => sql`LIMIT ${n}`;

export const pct = (num: number, den: number, digits = 1) => (den > 0 ? Math.round((num / den) * 10 ** digits * 100) / 10 ** digits : null);
export const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
export const round1 = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

export const col = (key: string, label: string, type?: ReportColumn['type']): ReportColumn => ({ key, label, type });

/** The same columns with a summed totals row declared on `keys` (printed in HTML and PDF; never inferred). */
export const totals = (cols: ReportColumn[], keys: string[], avgKeys: string[] = []): ReportColumn[] => cols.map((c) => (keys.includes(c.key) ? { ...c, total: 'sum' as const } : avgKeys.includes(c.key) ? { ...c, total: 'avg' as const } : c));

/** Fixed row and column order of the arrival heatmap (weekdays by hour of day). */
export const weekdayHours = { rows: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], cols: Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0')) };

/** Age buckets of the backlog ageing chart, oldest last. */
export const AGE_ORDER = ['< 1 day', '1-3 days', '3-7 days', '7-30 days', '> 30 days'];

/** Status-category keys as the words a reader expects. */
export const STATUS_CATEGORY_LABEL: Record<string, string> = { new: 'New', open: 'Open', pending: 'Pending', resolved: 'Resolved', closed: 'Closed', cancelled: 'Cancelled' };

/** A category-count list as donut or bar data. */
export const countsOf = (list: Record<string, unknown>[], key: string, fallback = 'Unspecified', labels?: Record<string, string>) => {
  const m = new Map<string, number>();
  for (const r of list) {
    const raw = String(r[key] ?? fallback);
    const label = labels?.[raw] ?? raw;
    m.set(label, (m.get(label) ?? 0) + 1);
  }
  return [...m].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
};

/** Reads a string[] parameter (multiselect) tolerating CSV strings. */
export function listParam(params: ReportParams, key: string): string[] {
  const v = params[key];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}
export const strParam = (params: ReportParams, key: string): string | null => {
  const v = params[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};
export const boolParam = (params: ReportParams, key: string, fallback = false): boolean => {
  const v = params[key];
  if (v === undefined || v === null || v === '') return fallback;
  return v === true || v === 'true' || v === '1' || v === 1;
};
export const numParam = (params: ReportParams, key: string, fallback: number, min = 0, max = 3650): number => {
  const v = Number(params[key]);
  if (isNaN(v) || params[key] === '' || params[key] === undefined || params[key] === null) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
};

/** `AND col = ANY(uuid[])` when ids are present. */
export const inUuids = (col: SQL, ids: string[]) => (ids.length ? sql`AND ${col} = ANY(ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}])` : EMPTY);

/** Standard ticket label joins (aliases: pr, st, cat, root, cu, sv, asg, tm); `root` is the category's classification root. */
export const ticketJoins = sql`
  LEFT JOIN config_options pr ON pr.id = t.priority_id
  LEFT JOIN config_options st ON st.id = t.status_id
  LEFT JOIN config_options cat ON cat.id = t.category_id
  LEFT JOIN config_options root ON root.id = cat.parent_id
  LEFT JOIN customers cu ON cu.id = t.customer_id
  LEFT JOIN services sv ON sv.id = t.service_id
  LEFT JOIN users asg ON asg.id = t.assignee_id
  LEFT JOIN teams tm ON tm.id = t.assigned_team_id`;

/** "Root › Category" over the `cat` and `root` aliases (null without a category), so two catalogs of one name never read alike in a report. */
export const CATEGORY_PATH = sql`CASE WHEN cat.id IS NULL THEN NULL ELSE concat_ws(' › ', root.label, cat.label) END`;
/** The classification root's label (the category's own when it has no parent), the default grouping of every "by category" chart. */
export const ROOT_LABEL = sql`coalesce(root.label, cat.label)`;
/** Reports that break tickets down by classification offer the root (default) or the category. */
export const classificationLevelParam = { key: 'classificationLevel', label: 'Classification level', type: 'select' as const, options: [{ value: 'root', label: 'Service area' }, { value: 'category', label: 'Category' }], default: 'root' };
export const classificationLevel = (p: ReportParams): 'root' | 'category' => (strParam(p, 'classificationLevel') === 'category' ? 'category' : 'root');

export const minutesBetween = (a: SQL, b: SQL) => sql`round((EXTRACT(EPOCH FROM (${a} - ${b})) / 60)::numeric, 1)`;

/** Bucketed count helper for charts: [{label, count}] -> chart data. */
export const chartData = (list: { label: string; count: number }[]) => list.map((r) => ({ label: r.label, count: Number(r.count) }));

export const dateRangeParam = { key: 'dateRange', label: 'Period', type: 'daterange' as const, required: true };
export const customerParam = { key: 'customerId', label: 'Customer', type: 'customer' as const };
