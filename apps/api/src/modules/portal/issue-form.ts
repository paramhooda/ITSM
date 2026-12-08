import { inArray } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { ValidationError } from '@/core/errors';
import { PORTAL_SITE_REQUIRED_MODES, type PortalSiteRequiredMode } from '@itsm/shared';

/**
 * The portal issue form's rules (`portal.issue_form.*`): what the requester must
 * give before "Report an issue" is accepted. The form reads them through
 * `GET /portal/options` to draw the required marks and keep Submit disabled; the
 * server reads them again in `createPortalTicket`, so a stale or scripted client
 * meets the same refusal with the same words. Every rule is a setting an
 * administrator edits under Administration → Settings → Portal; the defaults are
 * the shipped values of `seed/defaults.ts`.
 */

export const ISSUE_FORM_PREFIX = 'portal.issue_form.';

export type SiteRequired = PortalSiteRequiredMode;
export const SITE_REQUIRED_VALUES: readonly SiteRequired[] = PORTAL_SITE_REQUIRED_MODES;

export interface IssueFormSettings {
  areaRequired: boolean;
  categoryRequired: boolean;
  detailsRequired: boolean;
  detailsMinChars: number;
  impactUrgencyRequired: boolean;
  siteRequired: SiteRequired;
  deviceRequired: boolean;
  askAffectedUsers: boolean;
  askContactPhone: boolean;
  showOutOfScope: boolean;
}

type Spec = { key: keyof IssueFormSettings; kind: 'boolean' } | { key: keyof IssueFormSettings; kind: 'number'; min: number; max: number } | { key: keyof IssueFormSettings; kind: 'enum'; values: readonly string[] };

/** One row per setting: its key, the field it fills and how a written value is checked (`validateIssueFormSetting`). */
export const ISSUE_FORM_SETTINGS: Record<string, Spec> = {
  'portal.issue_form.area_required': { key: 'areaRequired', kind: 'boolean' },
  'portal.issue_form.category_required': { key: 'categoryRequired', kind: 'boolean' },
  'portal.issue_form.details_required': { key: 'detailsRequired', kind: 'boolean' },
  'portal.issue_form.details_min_chars': { key: 'detailsMinChars', kind: 'number', min: 0, max: 1000 },
  'portal.issue_form.impact_urgency_required': { key: 'impactUrgencyRequired', kind: 'boolean' },
  'portal.issue_form.site_required': { key: 'siteRequired', kind: 'enum', values: SITE_REQUIRED_VALUES },
  'portal.issue_form.device_required': { key: 'deviceRequired', kind: 'boolean' },
  'portal.issue_form.ask_affected_users': { key: 'askAffectedUsers', kind: 'boolean' },
  'portal.issue_form.ask_contact_phone': { key: 'askContactPhone', kind: 'boolean' },
  'portal.issue_form.show_out_of_scope': { key: 'showOutOfScope', kind: 'boolean' },
};
export const ISSUE_FORM_SETTING_KEYS = Object.keys(ISSUE_FORM_SETTINGS);

/** The shipped values (also what a missing row means on a database seeded before the keys existed). */
export const DEFAULT_ISSUE_FORM_SETTINGS: IssueFormSettings = {
  areaRequired: true,
  categoryRequired: false,
  detailsRequired: true,
  detailsMinChars: 10,
  impactUrgencyRequired: true,
  siteRequired: 'multi',
  deviceRequired: false,
  askAffectedUsers: true,
  askContactPhone: true,
  showOutOfScope: true,
};

/** Customers see the team handling their ticket by name (off: the service stands in, for providers that keep team names private). */
export const SHOW_ASSIGNED_TEAM_KEY = 'portal.show_assigned_team';

const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : typeof v === 'string' && (v === 'true' || v === 'false') ? v === 'true' : fallback);

export function parseIssueFormSettings(rows: { key: string; value: unknown }[]): IssueFormSettings {
  const out: IssueFormSettings = { ...DEFAULT_ISSUE_FORM_SETTINGS };
  for (const [key, spec] of Object.entries(ISSUE_FORM_SETTINGS)) {
    const row = rows.find((r) => r.key === key);
    if (!row) continue;
    const v = row.value;
    if (spec.kind === 'boolean') (out as unknown as Record<string, unknown>)[spec.key] = bool(v, out[spec.key] as boolean);
    else if (spec.kind === 'number') {
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
      if (Number.isFinite(n)) (out as unknown as Record<string, unknown>)[spec.key] = Math.min(spec.max, Math.max(spec.min, Math.round(n)));
    } else if (typeof v === 'string' && spec.values.includes(v)) (out as unknown as Record<string, unknown>)[spec.key] = v;
  }
  return out;
}

export async function loadIssueFormSettings(tx: Tx): Promise<IssueFormSettings> {
  const rows = await tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, ISSUE_FORM_SETTING_KEYS));
  return parseIssueFormSettings(rows);
}

/** The group keyed as settings, for `/portal/options` (the form reads the very values the server enforces; a missing row reads as its shipped default). */
export const issueFormSettingsAsRows = (parsed: IssueFormSettings): Record<string, unknown> => Object.fromEntries(Object.entries(ISSUE_FORM_SETTINGS).map(([key, spec]) => [key, parsed[spec.key]]));

/** Refuses a written value that would break the form (a non-boolean switch, a site rule outside its three words, a negative minimum). */
export function validateIssueFormSetting(key: string, value: unknown) {
  const spec = ISSUE_FORM_SETTINGS[key];
  if (!spec) return;
  if (spec.kind === 'boolean' && typeof value !== 'boolean') throw new ValidationError(`${key} must be true or false`);
  if (spec.kind === 'number' && !(typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max)) throw new ValidationError(`${key} must be a whole number between ${spec.min} and ${spec.max}`);
  if (spec.kind === 'enum' && !(typeof value === 'string' && spec.values.includes(value))) throw new ValidationError(`${key} must be one of ${spec.values.join(', ')}`);
}

/** The customer labels of the required fields, in the order the form shows them; what `createPortalTicket` names in its refusal and the form prints under Submit. */
export const ISSUE_FORM_FIELD_LABELS = {
  area: 'what it is about',
  category: 'more precisely',
  summary: 'a summary',
  details: 'what happened',
  impact: 'who is affected',
  urgency: 'how urgent',
  site: 'the site',
  device: 'the affected device or system',
} as const;
export type IssueFormField = keyof typeof ISSUE_FORM_FIELD_LABELS;

export interface IssueFormDraft {
  title?: string | null;
  description?: string | null;
  /** The chosen root or category (validated separately); null with `areaOther` for "Something else". */
  categoryId?: string | null;
  /** True when the chosen node is a root (the area alone). */
  categoryIsRoot?: boolean;
  areaOther?: boolean;
  impactId?: string | null;
  urgencyId?: string | null;
  siteId?: string | null;
  ciId?: string | null;
  assetId?: string | null;
}

/**
 * Which required fields a draft still lacks, under the settings and the organisation's
 * site count (the site rule: `multi` asks for it only with more than one active site;
 * `always` asks whenever the organisation has a site at all). "Something else" counts
 * as an area and leaves no category to ask for. The summary is the schema's business
 * on create; the preview names it so the assistant can say what is missing.
 */
export function issueFormMissing(draft: IssueFormDraft, settings: IssueFormSettings, siteCount: number, opts: { includeSummary?: boolean } = {}): IssueFormField[] {
  const missing: IssueFormField[] = [];
  const other = !!draft.areaOther && !draft.categoryId;
  if (settings.areaRequired && !draft.categoryId && !other) missing.push('area');
  if (settings.categoryRequired && !other && (!draft.categoryId || draft.categoryIsRoot)) missing.push('category');
  if (opts.includeSummary && (draft.title ?? '').trim().length < 3) missing.push('summary');
  if (settings.detailsRequired && (draft.description ?? '').trim().length < Math.max(1, settings.detailsMinChars)) missing.push('details');
  if (settings.impactUrgencyRequired) {
    if (!draft.impactId) missing.push('impact');
    if (!draft.urgencyId) missing.push('urgency');
  }
  const siteNeeded = settings.siteRequired === 'always' ? siteCount > 0 : settings.siteRequired === 'multi' ? siteCount > 1 : false;
  if (siteNeeded && !draft.siteId) missing.push('site');
  if (settings.deviceRequired && !draft.ciId && !draft.assetId) missing.push('device');
  return missing;
}

/** The words of a missing list ("what it is about, how urgent"), for the refusal, the preview line and the assistant. */
export const missingWords = (fields: IssueFormField[]) => fields.map((f) => ISSUE_FORM_FIELD_LABELS[f]);

/** Whether the request path asks for a site under the same rule (the issue path's other rules do not apply to a catalog request). */
export const siteRequiredFor = (settings: IssueFormSettings, siteCount: number) => (settings.siteRequired === 'always' ? siteCount > 0 : settings.siteRequired === 'multi' ? siteCount > 1 : false);
