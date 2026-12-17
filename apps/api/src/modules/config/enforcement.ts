import { and, eq, inArray } from 'drizzle-orm';
import {
  ENFORCEMENT_COMPANION_SPECS,
  ENFORCEMENT_FLIPPED_DEFAULTS,
  ENFORCEMENT_KEYS,
  ENFORCEMENT_RULES,
  ENFORCEMENT_SHIPPED_THROUGH,
  enforcementFieldLabels,
  enforcementMessage,
  enforcementOf,
  enforcementValueError,
  isEnforcementKey,
  missingLine,
  shippedEnforcementRules,
  type Enforcement,
  type EnforcementKey,
  type EnforcementValue,
} from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { ValidationError } from '@/core/errors';
import { validateIssueFormSetting, ISSUE_FORM_SETTINGS } from '@/modules/portal/issue-form';

/**
 * The API side of the enforcement registry (`packages/shared/src/enforcement.ts`):
 * one select reads every `enforcement.*` row and parses it with the registry's own
 * tolerant parser, so a caller loads once per request and passes the result down
 * (`createTicket`, the status core, the approvals planner, the configuration
 * services). A refusal is one `ValidationError` whose message is the rule's
 * template filled with this case's words and whose `details` carry
 * `{ rule, missing, fields }`, which the web prints under the form.
 */

export type { Enforcement, EnforcementKey };

/** Every registry key, parsed; a missing or malformed row reads as the default (before the first start after an upgrade only: the seed writes every shipped key). */
export async function loadEnforcement(tx: Tx): Promise<Enforcement> {
  const rows = await tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, ENFORCEMENT_KEYS));
  return enforcementOf(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

export interface EnforcementRefusalDetails {
  rule: EnforcementKey;
  /** The words of the missing fields ("classification", "a requester"), in rule order. */
  missing: string[];
  /** The record fields the rule found empty. */
  fields: string[];
}

/** Throws the rule's refusal: the template filled with `vars`, the missing words and fields in `details`. */
export function refuse(key: EnforcementKey, vars: Record<string, string | number>, missing: string[], fields: string[]): never {
  const details: EnforcementRefusalDetails = { rule: key, missing, fields };
  throw new ValidationError(enforcementMessage(key, { ...vars, fields: missing.join(', ') }), details);
}

/** The common case: the missing words come from the shared field labels. */
export function refuseMissing(key: EnforcementKey, fields: string[], vars: Record<string, string | number> = {}): never {
  return refuse(key, vars, enforcementFieldLabels(fields), fields);
}

/** The refusal of several rules at once: `rule`, `missing` and `fields` are the first rule's (the toast), `rules` carries every failing rule, `allMissing` the whole missing line. */
export interface EnforcementRulesRefusalDetails extends EnforcementRefusalDetails {
  rules: EnforcementRefusalDetails[];
  allMissing: string[];
}

/**
 * Refuses the first failing rule with the registry's words and every missing
 * field of every failing rule in `details.rules`, so the form can print the whole
 * missing line from one refusal (the message gains ". Missing: …" when several
 * rules fail). A rule that counts something passes its `count` for `{count}`.
 * Returns when the list is empty.
 */
export function refuseRules(missing: { rule: EnforcementKey; fields: string[]; labels: string[]; count?: number }[], vars: Record<string, string | number>): void {
  const first = missing[0];
  if (!first) return;
  const allLabels = [...new Set(missing.flatMap((m) => m.labels))];
  const firstVars = { ...vars, ...(first.count !== undefined ? { count: first.count } : {}), fields: first.labels.join(', ') };
  const message = missing.length === 1 ? enforcementMessage(first.rule, firstVars) : `${enforcementMessage(first.rule, firstVars)}. ${missingLine(allLabels)}`;
  throw new ValidationError(message, { rule: first.rule, missing: first.labels, fields: first.fields, rules: missing.map((m) => ({ rule: m.rule, missing: m.labels, fields: m.fields })), allMissing: allLabels } satisfies EnforcementRulesRefusalDetails);
}

/** The creation rules' refusal (`createTicket`): `refuseRules` under its older name. */
export const refuseCreation = refuseRules;

/**
 * Refuses a written setting value outside its kind: every registry key (a number as
 * "a whole number between min and max", a list by its vocabulary), the seven flipped
 * lifecycle and change keys, the lifecycle companion and the portal issue form's
 * keys (delegated). Wired into `updateSettings` so `Strict` can no longer relax the
 * lifecycle to its default unseen.
 */
export function validateEnforcementSetting(key: string, value: unknown) {
  if (ISSUE_FORM_SETTINGS[key]) return validateIssueFormSetting(key, value);
  const err = enforcementValueError(key, value);
  if (err) throw new ValidationError(err);
}

/**
 * An open list (`enforcement.msp_user_team_roles`) names the installation's own staff roles: each member must be a staff
 * role in the roles table, so a role an administrator added can be chosen and a key that names nothing is refused.
 */
export async function validateOpenListSetting(tx: Tx, key: string, value: unknown) {
  if (!isEnforcementKey(key) || !ENFORCEMENT_RULES[key].openList || !Array.isArray(value) || !value.length) return;
  const known = await tx.select({ key: schema.roles.key }).from(schema.roles).where(and(eq(schema.roles.userType, 'msp'), inArray(schema.roles.key, value as string[])));
  const unknown = (value as string[]).filter((k) => !known.some((r) => r.key === k));
  if (unknown.length) throw new ValidationError(`${key} must be a list of staff roles; not a staff role: ${unknown.join(', ')}`);
}

/** Whether `updateSettings` validates this key (the registry, the flips, the lifecycle companion, the portal form). */
export const isValidatedSettingKey = (key: string) => isEnforcementKey(key) || !!ISSUE_FORM_SETTINGS[key] || ENFORCEMENT_FLIPPED_DEFAULTS.some((f) => f.key === key) || ENFORCEMENT_COMPANION_SPECS.some((f) => f.key === key);

export interface EnforcementResetRow {
  key: string;
  value: EnforcementValue;
  description: string | null;
}

/**
 * The rows `POST /config/settings/reset { group: 'enforcement', keys? }` writes:
 * every registry key whose commit has shipped at its default plus the flipped keys
 * whose commit has shipped at their shipped value (so the button never switches
 * on a rule whose gates and forms are not built yet). `keys` names a subset for the
 * per-row "Shipped default" link; a key outside the group is refused.
 */
export function enforcementResetValues(group: 'enforcement', keys?: string[]): EnforcementResetRow[] {
  if (group !== 'enforcement') throw new ValidationError(`Unknown settings group "${group}"`);
  const rules = shippedEnforcementRules().map((r) => ({ key: r.key as string, value: (Array.isArray(r.default) ? [...r.default] : r.default) as EnforcementValue, description: r.description }));
  const flips = ENFORCEMENT_FLIPPED_DEFAULTS.filter((f) => f.enforcedIn <= ENFORCEMENT_SHIPPED_THROUGH).map((f) => ({ key: f.key, value: f.to as EnforcementValue, description: null }));
  const all = [...rules, ...flips];
  if (!keys) return all;
  const wanted = new Set(keys);
  const unknown = keys.filter((k) => !all.some((r) => r.key === k));
  if (unknown.length) throw new ValidationError(`Not a shipped enforcement setting: ${unknown.join(', ')}`);
  return all.filter((r) => wanted.has(r.key));
}

/** The registry rule of a key, for callers that need the label or the kind. */
export const enforcementRule = (key: EnforcementKey) => ENFORCEMENT_RULES[key];
