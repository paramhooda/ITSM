import { eq, inArray } from 'drizzle-orm';
import { withSystem, schema } from '../src/db/client';

/**
 * Test helpers for the lifecycle settings and the SLA policy's pause rule: each
 * one writes the value, runs the body and restores what was there before, so a
 * case that changes a setting never leaks into the next file on the shared
 * database.
 */

/** Runs `fn` with `system_settings[key]` set to `value`, then restores the previous row (or deletes a row that did not exist). */
export async function withSetting<T>(key: string, value: unknown, fn: () => Promise<T>): Promise<T> {
  const [before] = await withSystem((tx) => tx.select({ value: schema.systemSettings.value, description: schema.systemSettings.description }).from(schema.systemSettings).where(eq(schema.systemSettings.key, key)).limit(1));
  await withSystem((tx) => tx.insert(schema.systemSettings).values({ key, value: value as never }).onConflictDoUpdate({ target: schema.systemSettings.key, set: { value: value as never } }));
  try {
    return await fn();
  } finally {
    await withSystem(async (tx) => {
      if (before) await tx.update(schema.systemSettings).set({ value: before.value as never }).where(eq(schema.systemSettings.key, key));
      else await tx.delete(schema.systemSettings).where(eq(schema.systemSettings.key, key));
    });
  }
}

/** Runs `fn` with the policy's pause rule changed (either field), then restores both columns. */
export async function withPolicyPause<T>(policyId: string, rule: { metrics?: string[]; waitingOn?: string[] }, fn: () => Promise<T>): Promise<T> {
  const [before] = await withSystem((tx) => tx.select({ pauseMetrics: schema.slaPolicies.pauseMetrics, pauseWaitingOn: schema.slaPolicies.pauseWaitingOn }).from(schema.slaPolicies).where(eq(schema.slaPolicies.id, policyId)).limit(1));
  if (!before) throw new Error(`policy ${policyId} missing`);
  // An empty rule only restores afterwards (the body writes the columns itself, through the API or the assistant).
  if (rule.metrics || rule.waitingOn) await withSystem((tx) => tx.update(schema.slaPolicies).set({ ...(rule.metrics ? { pauseMetrics: rule.metrics } : {}), ...(rule.waitingOn ? { pauseWaitingOn: rule.waitingOn } : {}) }).where(eq(schema.slaPolicies.id, policyId)));
  try {
    return await fn();
  } finally {
    await withSystem((tx) => tx.update(schema.slaPolicies).set({ pauseMetrics: before.pauseMetrics, pauseWaitingOn: before.pauseWaitingOn }).where(eq(schema.slaPolicies.id, policyId)));
  }
}

// ---------------------------------------------------------------- enforcement rules (file-scoped relaxation)

import { ENFORCEMENT_RULE_LIST, ENFORCEMENT_FLIPPED_DEFAULTS, enforcementRelaxedOf, type EnforcementGroup, type EnforcementKey } from '@itsm/shared';

/**
 * Writes every named `enforcement.*` key at its relaxed value and returns the
 * function that puts the previous rows back (or deletes rows that did not exist).
 * Meant for a file's `beforeAll` / `afterAll` in a suite that tests something else
 * and builds bare tickets; `fileParallelism: false` makes a file-scoped relaxation
 * safe on the shared database. A suite that tests a rule uses `withSetting` per case.
 */
export async function relaxRules(keys: EnforcementKey[]): Promise<() => Promise<void>> {
  const before = await withSystem((tx) => tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, keys)));
  await withSystem(async (tx) => {
    for (const key of keys) {
      const value = enforcementRelaxedOf(key);
      await tx.insert(schema.systemSettings).values({ key, value: value as never }).onConflictDoUpdate({ target: schema.systemSettings.key, set: { value: value as never } });
    }
  });
  return async () => {
    await withSystem(async (tx) => {
      for (const key of keys) {
        const prev = before.find((r) => r.key === key);
        if (prev) await tx.update(schema.systemSettings).set({ value: prev.value as never }).where(eq(schema.systemSettings.key, key));
        else await tx.delete(schema.systemSettings).where(eq(schema.systemSettings.key, key));
      }
    });
  };
}

const keysOf = (group: EnforcementGroup, filter: (enforcedIn: number) => boolean = () => true) => ENFORCEMENT_RULE_LIST.filter((r) => r.group === group && filter(r.enforcedIn)).map((r) => r.key);

/** The ticket creation rules (commit 3): classification, impact and urgency, requester, description, security severity, the minimum length. */
export const relaxCreationRules = () => relaxRules(keysOf('tickets', (c) => c === 3));
/**
 * The per-state rules of the ticket lifecycle (commit 4) and the change approval gate. `except` keeps named rules on: a
 * file whose fixtures run a global sweep (the approvals' reminder and expiry job) keeps the change approval gate, so the
 * sweep's landings on the demo's own changes stay the ones the rules allow (Draft, waiting for approval) for the files
 * that run after it.
 */
export const relaxStateRules = (opts: { except?: EnforcementKey[] } = {}) => relaxRules([...keysOf('tickets', (c) => c === 4), 'enforcement.change_approval_before_scheduled' as EnforcementKey].filter((k) => !opts.except?.includes(k)));
/**
 * Writes the named lifecycle settings at the value they had before their default flipped (`ENFORCEMENT_FLIPPED_DEFAULTS.from`)
 * and returns the function that puts the previous rows back. The same contract as `relaxRules`, for the flips that are not
 * `enforcement.*` rules.
 */
export async function relaxFlippedDefaults(keys: string[]): Promise<() => Promise<void>> {
  const before = await withSystem((tx) => tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, keys)));
  await withSystem(async (tx) => {
    for (const key of keys) {
      const flip = ENFORCEMENT_FLIPPED_DEFAULTS.find((f) => f.key === key);
      if (!flip) throw new Error(`${key} is not a flipped default`);
      await tx.insert(schema.systemSettings).values({ key, value: flip.from as never }).onConflictDoUpdate({ target: schema.systemSettings.key, set: { value: flip.from as never } });
    }
  });
  return async () => {
    await withSystem(async (tx) => {
      for (const key of keys) {
        const prev = before.find((r) => r.key === key);
        if (prev) await tx.update(schema.systemSettings).set({ value: prev.value as never }).where(eq(schema.systemSettings.key, key));
        else await tx.delete(schema.systemSettings).where(eq(schema.systemSettings.key, key));
      }
    });
  };
}

/**
 * The change, problem and approval rules (commit 5), and the two change settings whose default flipped with them
 * (`changes.require_assessment_for_approval`, `changes.block_blackout_scheduling`): a fixture that requests approval on a
 * bare change, or schedules one without looking at the blackout calendar, runs as it did before the flip.
 */
export async function relaxChangeRules(): Promise<() => Promise<void>> {
  const restoreRules = await relaxRules([...keysOf('changes', (c) => c === 5), ...keysOf('problems'), ...keysOf('approvals')]);
  const restoreFlips = await relaxFlippedDefaults(ENFORCEMENT_FLIPPED_DEFAULTS.filter((f) => f.enforcedIn === 5).map((f) => f.key));
  return async () => {
    await restoreFlips();
    await restoreRules();
  };
}
/** The configuration completeness rules (commit 6). */
export const relaxConfigRules = () => relaxRules(keysOf('configuration'));
/** The customer onboarding rules (commit 7). */
export const relaxOnboardingRules = () => relaxRules(keysOf('onboarding'));
/** Every rule of the registry, for the few files that need it. */
export const relaxAll = () => relaxRules(ENFORCEMENT_RULE_LIST.map((r) => r.key));
