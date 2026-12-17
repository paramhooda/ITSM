import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and, inArray, desc } from 'drizzle-orm';
import {
  ENFORCEMENT_FLIPPED_DEFAULTS,
  ENFORCEMENT_FOLLOW_UPS,
  ENFORCEMENT_GROUP_KEYS,
  ENFORCEMENT_KINDS,
  ENFORCEMENT_MESSAGE_VARS,
  ENFORCEMENT_PORTAL_KEYS,
  ENFORCEMENT_RULES,
  ENFORCEMENT_RULE_LIST,
  ENFORCEMENT_SHIPPED_THROUGH,
  STATE_RULES,
  enforcementDefaults,
  enforcementExample,
  enforcementInvalid,
  enforcementIsDefault,
  enforcementMessage,
  enforcementOf,
  enforcementRelaxedOf,
  enforcementValueError,
  lifecycleSettingsOf,
  shippedEnforcementRules,
  type EnforcementKey,
  type EnforcementRule,
} from '@itsm/shared';
import { withSystem, closeDb, schema } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { ValidationError } from '../src/core/errors';
import { ISSUE_FORM_SETTING_KEYS } from '../src/modules/portal/issue-form';
import { seedSystemSettings } from '../src/seed/defaults';
import { attention, lookups, resetSettings, updateSettings } from '../src/modules/config/service';
import { enforcementResetValues } from '../src/modules/config/enforcement';
import * as iam from '../src/modules/iam/service';
import { loadEnforcement } from '../src/modules/config/enforcement';
import { toolByName } from '../src/modules/ai/tools';
import { withSetting } from './_settings';
import { createPairFixture, dropPairFixture, pairsFor, type PairFixture } from './_enforcement-pairs';

/**
 * The guard of the enforcement registry (plan §3.1): the registry's invariants,
 * the seeded rows (fresh and upgraded), a refusal / relaxed pair per shipped key,
 * the keys reserved for later commits, the settings validation and reset, and the
 * lookups fence. The UI-mark check lives in the web workspace
 * (`apps/web/src/enforcement-marks.test.ts`), so a moved component fails there.
 */
const suffix = Math.random().toString(36).slice(2, 8);
const shipped = shippedEnforcementRules();
const later = ENFORCEMENT_RULE_LIST.filter((r) => r.enforcedIn > ENFORCEMENT_SHIPPED_THROUGH);
const shippedFlips = ENFORCEMENT_FLIPPED_DEFAULTS.filter((f) => f.enforcedIn <= ENFORCEMENT_SHIPPED_THROUGH);
const creationKeys: EnforcementKey[] = ['enforcement.ticket_classification_required', 'enforcement.ticket_impact_urgency_required', 'enforcement.ticket_requester_required', 'enforcement.ticket_description_required', 'enforcement.security_severity_required'];
/** The per-state rows in table order: the commit 4 rows, the change and problem rows of commit 5 between them, and the major incident row of commit 6 last. */
const stateKeys: EnforcementKey[] = [
  'enforcement.team_before_work',
  'enforcement.resolution_code_required',
  'enforcement.resolution_notes_required',
  'enforcement.change_implementation_notes_required',
  'enforcement.close_code_required',
  'enforcement.classification_before_resolve',
  'enforcement.ci_before_resolve',
  'enforcement.assignee_before_resolve',
  'enforcement.problem_fix_before_resolve',
  'enforcement.open_tasks_block_resolve',
  'enforcement.change_pir_required',
  'enforcement.change_plans_required',
  'enforcement.change_window_before_scheduled',
  'enforcement.change_approval_before_scheduled',
  'enforcement.change_cab_before_implementing',
  'enforcement.problem_root_cause_required',
  'enforcement.problem_workaround_required',
  'enforcement.major_review_before_close',
];
const stateKeysOf4: EnforcementKey[] = ['enforcement.team_before_work', 'enforcement.resolution_code_required', 'enforcement.resolution_notes_required', 'enforcement.close_code_required', 'enforcement.classification_before_resolve', 'enforcement.ci_before_resolve', 'enforcement.assignee_before_resolve', 'enforcement.open_tasks_block_resolve', 'enforcement.change_approval_before_scheduled'];
/** The commit 5 rules enforced outside the status core: the approvals planner, the CAB, the decision, the workflow editor. */
const approvalKeys: EnforcementKey[] = ['enforcement.change_assessment_required', 'enforcement.approval_purpose_required', 'enforcement.approval_customer_approver_required', 'enforcement.workflow_steps_complete', 'enforcement.approve_on_behalf_note_required'];
/** The commit 6 rules enforced on the configuration services (the review-before-close row sits in the state table): the catalog, services, the CMDB, field visits, programmes, the major incident panel, users, teams, assignment rules. */
const onboardingKeys: EnforcementKey[] = ['enforcement.customer_account_manager_required', 'enforcement.customer_site_required', 'enforcement.customer_contact_required', 'enforcement.customer_live_before_tickets', 'enforcement.customer_contract_before_tickets', 'enforcement.customer_approver_required', 'enforcement.contract_services_required', 'enforcement.contract_sla_required', 'enforcement.customer_team_required', 'enforcement.customer_contract_required', 'enforcement.contract_support_hours_required'];
const configurationKeys: EnforcementKey[] = ['enforcement.catalog_item_team_required', 'enforcement.catalog_item_category_required', 'enforcement.service_team_required', 'enforcement.ci_owner_required', 'enforcement.visit_checklist_complete', 'enforcement.pm_program_site_required', 'enforcement.major_commander_required', 'enforcement.user_role_required', 'enforcement.team_manager_required', 'enforcement.assignment_rule_team_required', 'enforcement.msp_user_team_required', 'enforcement.msp_user_team_roles'];

let fx: PairFixture;
let portal: Principal;
let portalUserId = '';
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(fx.admin, { requestId: `enforcement-guard-${suffix}` }, fn);
const asPortal = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portal, { requestId: `enforcement-guard-${suffix}` }, fn);

const rows = () => withSystem((tx) => tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value, description: schema.systemSettings.description }).from(schema.systemSettings));
const valueOf = (all: Awaited<ReturnType<typeof rows>>, key: string) => all.find((r) => r.key === key)?.value;

beforeAll(async () => {
  fx = await createPairFixture(suffix);
  await withSystem(async (tx) => {
    const [u] = await tx.insert(schema.users).values({ email: `enf.portal.${suffix}@example.test`, name: 'Guard Portal User', userType: 'customer', customerId: fx.customerId, status: 'active' }).returning();
    const [role] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_user')).limit(1);
    await tx.insert(schema.userRoles).values({ userId: u.id, roleId: role!.id, customerId: fx.customerId });
    portalUserId = u.id;
  });
  invalidatePrincipal(portalUserId);
  portal = (await loadPrincipal(portalUserId))!;
});

afterAll(async () => {
  await withSystem((tx) => tx.delete(schema.users).where(eq(schema.users.id, portalUserId)));
  await dropPairFixture(fx);
  await closeDb();
});

// ---------------------------------------------------------------- 1. registry invariants

describe('enforcement registry: invariants', () => {
  it('every key is enforcement.*, unique, of a known kind, in a known group, with a commit between 3 and 7', () => {
    const keys = ENFORCEMENT_RULE_LIST.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of ENFORCEMENT_RULE_LIST) {
      expect(r.key.startsWith('enforcement.'), r.key).toBe(true);
      expect(ENFORCEMENT_KINDS).toContain(r.kind);
      expect(ENFORCEMENT_GROUP_KEYS).toContain(r.group);
      expect(r.enforcedIn).toBeGreaterThanOrEqual(3);
      expect(r.enforcedIn).toBeLessThanOrEqual(7);
      expect(r.label.length, r.key).toBeGreaterThan(0);
      expect(r.description.length, r.key).toBeGreaterThan(20);
    }
    expect(ENFORCEMENT_RULE_LIST.length).toBe(52);
    expect(shipped.map((r) => r.key).sort()).toEqual([...creationKeys, 'enforcement.ticket_description_min_chars', ...stateKeys, ...approvalKeys, ...configurationKeys, ...onboardingKeys].sort());
    for (const key of stateKeys) {
      expect(ENFORCEMENT_RULES[key].enforcedIn).toBe(stateKeysOf4.includes(key) ? 4 : key === 'enforcement.major_review_before_close' ? 6 : 5);
      expect(STATE_RULES.some((r) => r.key === key), `${key} in STATE_RULES`).toBe(true);
    }
    for (const key of approvalKeys) expect(ENFORCEMENT_RULES[key].enforcedIn).toBe(5);
    for (const key of configurationKeys) expect(ENFORCEMENT_RULES[key].enforcedIn).toBe(6);
    for (const key of onboardingKeys) expect(ENFORCEMENT_RULES[key].enforcedIn).toBe(7);
    expect(STATE_RULES.map((r) => r.key)).toEqual(stateKeys);
  });

  it('the default is enforced and differs from the relaxed value; enum and list defaults sit in their values; a number default sits in its range', () => {
    for (const r of ENFORCEMENT_RULE_LIST) {
      expect(JSON.stringify(r.default), r.key).not.toBe(JSON.stringify(r.relaxed));
      if (r.kind === 'boolean') {
        expect(r.default).toBe(true);
        expect(r.relaxed).toBe(false);
      } else if (r.kind === 'enum') {
        expect(r.values, r.key).toBeDefined();
        expect(r.values).toContain(r.default);
        expect(r.relaxed).toBe('none');
        expect(r.values![0]).toBe('none');
      } else if (r.kind === 'list') {
        expect(Array.isArray(r.default)).toBe(true);
        expect((r.default as readonly string[]).length).toBeGreaterThan(0);
        for (const v of r.default as readonly string[]) expect(r.values).toContain(v);
        expect(r.relaxed).toEqual([]);
      } else {
        expect(typeof r.default).toBe('number');
        expect(r.default as number).toBeGreaterThanOrEqual(r.min!);
        expect(r.default as number).toBeLessThanOrEqual(r.max!);
        expect(r.relaxed).toBe(0);
      }
    }
  });

  it('every {var} of a message is one of the six; a creation rule uses {what} and never {number}; a companion has no message of its own and names its rule', () => {
    for (const r of ENFORCEMENT_RULE_LIST) {
      const vars = [...r.message.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
      for (const v of vars) expect(ENFORCEMENT_MESSAGE_VARS, `${r.key} uses {${v}}`).toContain(v);
      if (r.companionOf) {
        expect(r.message).toBe('');
        expect(ENFORCEMENT_RULES[r.companionOf as EnforcementKey], r.key).toBeDefined();
        expect(enforcementExample(r.key)).toBe('');
      } else {
        expect(r.message.length, r.key).toBeGreaterThan(0);
        expect(r.fields.length, r.key).toBeGreaterThan(0);
        expect(enforcementExample(r.key)).not.toMatch(/\{\w+\}/);
      }
    }
    for (const key of creationKeys) {
      const r = ENFORCEMENT_RULES[key];
      expect(r.message).toContain('{what}');
      expect(r.message).not.toContain('{number}');
      expect(r.enforcedIn).toBe(3);
    }
    expect(enforcementMessage('enforcement.ticket_classification_required', { what: 'this incident', fields: 'classification' })).toBe('Classify this incident before creating it: classification');
    expect(enforcementExample('enforcement.ticket_requester_required')).toBe('Name the requester of this incident (a contact or a portal user)');
    expect(enforcementExample('enforcement.change_pir_required')).toBe('Complete the post-implementation review of CHG-000123 before closing it');
  });

  it('the follow-ups never collide with the registry, the portal keys are the issue form\'s, and every flipped key has a seeded row', async () => {
    const keys = new Set(ENFORCEMENT_RULE_LIST.map((r) => r.key as string));
    for (const f of ENFORCEMENT_FOLLOW_UPS) {
      expect(keys.has(f.key), f.key).toBe(false);
      expect(f.key.startsWith('enforcement.')).toBe(true);
    }
    expect([...ENFORCEMENT_PORTAL_KEYS].sort()).toEqual([...ISSUE_FORM_SETTING_KEYS].sort());
    const all = await rows();
    for (const f of ENFORCEMENT_FLIPPED_DEFAULTS) expect(all.some((r) => r.key === f.key), f.key).toBe(true);
    expect(ENFORCEMENT_FLIPPED_DEFAULTS.filter((f) => f.enforcedIn === 3).map((f) => f.key)).toEqual(['tickets.transition_rules', 'tickets.pending_reason_required', 'tickets.cancel_comment_required', 'tickets.reopen_comment_required', 'approvals.rejection_note_required']);
  });

  it('the parsers read a missing or malformed value as the default and the lifecycle defaults are the strict ones', () => {
    const d = enforcementDefaults();
    expect(d['enforcement.ticket_classification_required']).toBe('category');
    expect(d['enforcement.ticket_impact_urgency_required']).toBe('incidents_requests');
    expect(d['enforcement.ticket_description_min_chars']).toBe(10);
    const parsed = enforcementOf({ 'enforcement.ticket_requester_required': 'false', 'enforcement.ticket_classification_required': 'whatever', 'enforcement.ticket_description_min_chars': '25', 'enforcement.msp_user_team_roles': ['engineer', 'Not a key!'] });
    expect(parsed['enforcement.ticket_requester_required']).toBe(false);
    expect(parsed['enforcement.ticket_classification_required']).toBe('category');
    expect(parsed['enforcement.ticket_description_min_chars']).toBe(25);
    expect(parsed['enforcement.msp_user_team_roles']).toEqual(['engineer']);
    // The "invalid" mark and the effective value agree: a numeric string or an out-of-range number is read (and clamped), so it is not flagged; what falls back to the default is.
    expect(enforcementInvalid({ 'enforcement.ticket_description_min_chars': '25', 'enforcement.ticket_requester_required': 'false', 'enforcement.ticket_description_min_chars_x': 'ignored' })).toEqual([]);
    expect(enforcementInvalid({ 'enforcement.ticket_description_min_chars': 5000 })).toEqual([]);
    expect(enforcementOf({ 'enforcement.ticket_description_min_chars': 5000 })['enforcement.ticket_description_min_chars']).toBe(1000);
    expect(enforcementInvalid({ 'enforcement.ticket_description_min_chars': 'abc', 'enforcement.ticket_classification_required': 'whatever', 'enforcement.ticket_requester_required': 'yes', 'enforcement.msp_user_team_roles': 'engineer' })).toEqual(['enforcement.ticket_classification_required', 'enforcement.ticket_requester_required', 'enforcement.ticket_description_min_chars', 'enforcement.msp_user_team_roles']);
    expect(enforcementValueError('enforcement.ticket_requester_required', 'yes')).toMatch(/true or false/);
    expect(enforcementValueError('enforcement.ticket_classification_required', 'Strict')).toMatch(/Allowed values: none, category, leaf/);
    expect(enforcementValueError('enforcement.ticket_description_min_chars', 5000)).toMatch(/whole number between 0 and 1000/);
    expect(enforcementValueError('tickets.transition_rules', 'Strict')).toMatch(/Allowed values: strict, standard, loose/);
    expect(enforcementValueError('tickets.transition_rules', 'strict')).toBeNull();
    expect(enforcementValueError('something.else', 'x')).toBeNull();
    expect(lifecycleSettingsOf(undefined)).toEqual({ transitionRules: 'strict', pendingReasonRequired: 'always', cancelCommentRequired: true, reopenCommentRequired: true, rejectedChange: 'return', rejectionNoteRequired: 'all' });
    expect(lifecycleSettingsOf({ 'tickets.transition_rules': 'Strict', 'tickets.cancel_comment_required': 'false' })).toMatchObject({ transitionRules: 'strict', cancelCommentRequired: false });
  });
});

// ---------------------------------------------------------------- 2. seeded rows

describe('enforcement registry: seeded rows', () => {
  it('every shipped key has a row at its default with the registry description; later commits have none; a second seed inserts nothing', async () => {
    const before = await rows();
    for (const r of shipped) {
      const row = before.find((x) => x.key === r.key);
      expect(row, r.key).toBeDefined();
      expect(row!.value).toEqual(r.default);
      expect(row!.description).toBe(r.description);
    }
    for (const r of later) expect(before.some((x) => x.key === r.key), r.key).toBe(false);
    for (const f of shippedFlips) expect(valueOf(before, f.key), f.key).toEqual(f.to);
    await withSystem((tx) => seedSystemSettings(tx));
    const after = await rows();
    expect(after.length).toBe(before.length);
    expect(after.map((r) => [r.key, JSON.stringify(r.value)]).sort()).toEqual(before.map((r) => [r.key, JSON.stringify(r.value)]).sort());
  });

  it('the upgrade case: re-seeding a populated database inserts a missing rule relaxed, keeps the lifecycle values, counts it on the overview, and the reset restores the defaults', async () => {
    const keys = shipped.map((r) => r.key);
    const lifecycleBefore = (await rows()).filter((r) => shippedFlips.some((f) => f.key === r.key));
    await withSystem((tx) => tx.delete(schema.systemSettings).where(inArray(schema.systemSettings.key, keys)));
    try {
      await withSystem((tx) => seedSystemSettings(tx));
      const all = await rows();
      for (const r of shipped) {
        expect(valueOf(all, r.key), r.key).toEqual(r.relaxed);
        expect(all.find((x) => x.key === r.key)!.description).toBe(r.description);
      }
      for (const l of lifecycleBefore) expect(valueOf(all, l.key), l.key).toEqual(l.value);
      const att = await asAdmin((ctx) => attention(ctx));
      const item = att.items.find((i) => i.key === 'enforcement_relaxed');
      expect(item).toBeDefined();
      expect(item!.count).toBe(shipped.length);
      expect(item!.to).toBe('/admin/settings?group=enforcement&view=changed');
    } finally {
      await asAdmin((ctx) => resetSettings(ctx, 'enforcement'));
    }
    const restored = await rows();
    for (const r of shipped) expect(valueOf(restored, r.key), r.key).toEqual(r.default);
    const att = await asAdmin((ctx) => attention(ctx));
    expect(att.items.find((i) => i.key === 'enforcement_relaxed')).toBeUndefined();
  });
});

// ---------------------------------------------------------------- 3. refusal / relaxed pairs

describe('enforcement registry: a refusal and a relaxed pass per shipped key', () => {
  for (const rule of shipped) {
    it(`${rule.key} (${rule.label}; ${rule.apiPoint})`, async () => {
      const pair = pairsFor(fx)[rule.key];
      if (!pair) throw new Error(`no refusal/relaxed pair registered for ${rule.key} (test/_enforcement-pairs.ts)`);
      const expectedRule = (rule.companionOf as EnforcementKey | undefined) ?? rule.key;
      const run = async () => {
        let caught: unknown;
        try {
          await pair.refuse();
        } catch (e) {
          caught = e;
        }
        expect(caught, `${rule.key} did not refuse`).toBeInstanceOf(ValidationError);
        const err = caught as ValidationError;
        expect(err.statusCode).toBe(422);
        const details = err.details as { rule: string; missing: string[]; fields: string[] };
        expect(details.rule).toBe(expectedRule);
        expect(details.missing).toEqual(pair.expectMissing);
        expect(details.fields.length).toBeGreaterThan(0);
        // The message is the rule's template filled with this case's words (the form prints the same line).
        expect(err.message.startsWith(enforcementMessage(expectedRule, { what: 'this incident', fields: pair.expectMissing.join(', '), ...(pair.messageVars?.() ?? {}) })), err.message).toBe(true);
      };
      if (pair.under !== undefined) await withSetting(rule.key, pair.under, run);
      else await run();
      await withSetting(rule.key, enforcementRelaxedOf(rule.key), async () => {
        await expect(pair.relaxed()).resolves.toBeDefined();
      });
    });
  }
  it('every shipped key is registered in the pairs and no pair names an unshipped or unknown key', () => {
    const pairs = pairsFor(fx);
    for (const key of Object.keys(pairs)) {
      expect(ENFORCEMENT_RULES[key as EnforcementKey], key).toBeDefined();
      expect(ENFORCEMENT_RULES[key as EnforcementKey].enforcedIn).toBeLessThanOrEqual(ENFORCEMENT_SHIPPED_THROUGH);
    }
  });
});

// ---------------------------------------------------------------- 5. later commits

for (const n of ([4, 5, 6, 7] as const).filter((c) => c > ENFORCEMENT_SHIPPED_THROUGH)) {
  const reserved = later.filter((r) => r.enforcedIn === n);
  describe.skip(`reserved for commit ${n}: ${reserved.map((r) => r.key.replace('enforcement.', '')).join(', ')}`, () => {
    for (const r of reserved) it(`${r.key} (${r.apiPoint})`, () => undefined);
  });
}

// ---------------------------------------------------------------- 6. settings validation and reset

describe('enforcement registry: settings validation and reset', () => {
  const wrong = (r: EnforcementRule): unknown => (r.kind === 'boolean' ? 'yes' : r.kind === 'enum' ? 'Strict' : r.kind === 'list' ? ['nobody'] : 99999);

  it('PUT /config/settings refuses a wrong kind per shipped key, accepts the default and the relaxed value, and refuses Strict for the transition rules', async () => {
    for (const r of shipped) {
      await expect(asAdmin((ctx) => updateSettings(ctx, { [r.key]: wrong(r) })), r.key).rejects.toMatchObject({ statusCode: 422, message: r.kind === 'boolean' ? /true or false/ : r.kind === 'number' ? /whole number between/ : r.kind === 'list' ? /list of/ : /Allowed values/ });
    }
    for (const r of shipped) {
      await withSetting(r.key, r.default, async () => {
        await asAdmin((ctx) => updateSettings(ctx, { [r.key]: r.relaxed }));
        expect(valueOf(await rows(), r.key)).toEqual(r.relaxed);
        await asAdmin((ctx) => updateSettings(ctx, { [r.key]: r.default }));
        expect(valueOf(await rows(), r.key)).toEqual(r.default);
      });
    }
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'tickets.transition_rules': 'Strict' }))).rejects.toMatchObject({ statusCode: 422, message: /Allowed values: strict, standard, loose/ });
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'tickets.cancel_comment_required': 'true' }))).rejects.toMatchObject({ statusCode: 422, message: /true or false/ });
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'approvals.rejection_note_required': 'staff' }))).rejects.toMatchObject({ statusCode: 422, message: /Allowed values: none, portal, all/ });
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'changes.block_blackout_scheduling': 1 }))).rejects.toMatchObject({ statusCode: 422, message: /true or false/ });
    await expect(asAdmin((ctx) => updateSettings(ctx, { 'portal.issue_form.details_min_chars': -1 }))).rejects.toMatchObject({ statusCode: 422 });
    expect(valueOf(await rows(), 'tickets.transition_rules')).toBe('strict');
  });

  it('57. the team-roles list is open: a staff role an administrator adds can be chosen and is read back; a key that names no staff role is refused', async () => {
    const key = `c6_role_${Math.random().toString(36).slice(2, 8)}`;
    const role = await asAdmin((ctx) => iam.createRole(ctx, { key, name: `C6 role ${key}`, userType: 'msp', permissions: ['tickets:read'] }));
    try {
      await withSetting('enforcement.msp_user_team_roles', ENFORCEMENT_RULES['enforcement.msp_user_team_roles'].default, async () => {
        await asAdmin((ctx) => updateSettings(ctx, { 'enforcement.msp_user_team_roles': ['engineer', key] }));
        expect((await withSystem((tx) => loadEnforcement(tx)))['enforcement.msp_user_team_roles']).toEqual(['engineer', key]);
        await expect(asAdmin((ctx) => updateSettings(ctx, { 'enforcement.msp_user_team_roles': ['engineer', 'portal_user_x'] }))).rejects.toMatchObject({ statusCode: 422, message: /not a staff role: portal_user_x/ });
      });
    } finally {
      await withSystem((tx) => tx.delete(schema.roles).where(eq(schema.roles.id, role.id)));
    }
  });

  it('the reset writes every shipped default and the flipped lifecycle values over relaxed rows, never a later commit\'s key, and audits the keys; a per-key reset touches that key alone', async () => {
    const planned = enforcementResetValues('enforcement');
    expect(planned.map((r) => r.key).sort()).toEqual([...shipped.map((r) => r.key), ...shippedFlips.map((f) => f.key)].sort());
    // The two change flips shipped with commit 5; every rule ships by commit 7, so only a key outside the registry is refused.
    expect(planned.some((r) => r.key === 'changes.require_assessment_for_approval' && r.value === true)).toBe(true);
    expect(planned.some((r) => r.key === 'changes.block_blackout_scheduling' && r.value === true)).toBe(true);
    expect(planned.some((r) => r.key === 'enforcement.customer_live_before_tickets' && r.value === 'portal')).toBe(true);
    expect(() => enforcementResetValues('enforcement', ['enforcement.not_a_rule'])).toThrow(/Not a shipped enforcement setting/);
    const relaxedAll = Object.fromEntries(shipped.map((r) => [r.key, r.relaxed]));
    await asAdmin((ctx) => updateSettings(ctx, { ...relaxedAll, 'tickets.transition_rules': 'standard' }));
    const relaxedRows = await rows();
    for (const r of shipped) expect(enforcementIsDefault(r.key, valueOf(relaxedRows, r.key)), r.key).toBe(false);
    // One row back first.
    await asAdmin((ctx) => resetSettings(ctx, 'enforcement', ['enforcement.ticket_requester_required']));
    const oneBack = await rows();
    expect(valueOf(oneBack, 'enforcement.ticket_requester_required')).toBe(true);
    expect(valueOf(oneBack, 'enforcement.ticket_description_required')).toBe(false);
    expect(valueOf(oneBack, 'tickets.transition_rules')).toBe('standard');
    // Then the group.
    const list = await asAdmin((ctx) => resetSettings(ctx, 'enforcement'));
    expect(Array.isArray(list)).toBe(true);
    const restored = await rows();
    for (const r of shipped) {
      expect(valueOf(restored, r.key), r.key).toEqual(r.default);
      expect(restored.find((x) => x.key === r.key)!.description).toBe(r.description);
    }
    for (const f of shippedFlips) expect(valueOf(restored, f.key), f.key).toEqual(f.to);
    const [audit] = await withSystem((tx) => tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.entityType, 'system_settings'), eq(schema.auditLog.action, 'reset'))).orderBy(desc(schema.auditLog.occurredAt)).limit(1));
    expect(audit).toBeDefined();
    expect((audit!.metadata as { keys: string[] }).keys.sort()).toEqual(planned.map((r) => r.key).sort());
  });

  it('the assistant\'s update_setting accepts the relaxed value of an enforcement key and refuses a value outside its kind', async () => {
    const tool = toolByName('update_setting')!;
    await expect(asAdmin((ctx) => tool.preview!(ctx, { key: 'enforcement.ticket_classification_required', value: 'Strict' }))).rejects.toThrow(/Allowed values: none, category, leaf/);
    await expect(asAdmin((ctx) => tool.preview!(ctx, { key: 'enforcement.ticket_requester_required', value: 'no' }))).rejects.toThrow(/true or false/);
    await expect(asAdmin((ctx) => tool.preview!(ctx, { key: 'enforcement.ticket_description_min_chars', value: 2000 }))).rejects.toThrow(/whole number between 0 and 1000/);
    expect(await asAdmin((ctx) => tool.preview!(ctx, { key: 'enforcement.ticket_classification_required', value: 'none' }))).toMatch(/from "category" to "none"/);
    await withSetting('enforcement.ticket_requester_required', true, async () => {
      await asAdmin((ctx) => tool.run(ctx, { key: 'enforcement.ticket_requester_required', value: false }));
      expect(valueOf(await rows(), 'enforcement.ticket_requester_required')).toBe(false);
    });
  });
});

// ---------------------------------------------------------------- 7. lookups

describe('enforcement registry: lookups', () => {
  it('/config/lookups carries every enforcement.* key for a staff principal and none for a customer principal', async () => {
    const staff = await asAdmin((ctx) => lookups(ctx));
    for (const r of shipped) expect(Object.keys(staff.settings), r.key).toContain(r.key);
    for (const f of shippedFlips) expect(staff.settings[f.key]).toEqual(f.to);
    const customer = await asPortal((ctx) => lookups(ctx));
    expect(Object.keys(customer.settings).filter((k) => k.startsWith('enforcement.'))).toEqual([]);
    expect(Object.keys(customer.settings).filter((k) => k.startsWith('portal.issue_form.')).length).toBe(ENFORCEMENT_PORTAL_KEYS.length);
  });
});
