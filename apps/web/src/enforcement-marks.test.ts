import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ENFORCEMENT_RULES, ENFORCEMENT_SHIPPED_THROUGH, isEnforcementKey, shippedEnforcementRules, type EnforcementKey } from '@itsm/shared';

/**
 * The UI-mark registration check (plan §3.1, guard part 4): every enforcement rule the current build enforces has a
 * mark in the web, written as `rule="enforcement.…"` on a `Field`, `rule: 'enforcement.…'` on a `FieldSpec`, a
 * `data-rule` attribute, or a row of the state rules table in `nextAction.ts`; and no mark names a key the registry
 * does not hold. It lives in the web workspace, so a moved or renamed component fails `test:web`, not the API suite.
 * A companion key (a threshold or a vocabulary for another rule) has no mark of its own and is exempt.
 */

const src = join(import.meta.dirname);
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx$/.test(name) || /nextAction\.ts$/.test(name)) files.push(p);
  }
};
walk(src);

/** Every `enforcement.*` key a source names as a mark, with where. */
const MARK_RE = /(?:\brule=["']|\brule:\s*["']|data-rule=["']|\bRULE:\s*["']|\brule:\s*["'])(enforcement\.[a-z0-9_]+)["']/g;
const marks = new Map<string, string[]>();
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(MARK_RE)) {
    const key = m[1]!;
    marks.set(key, [...(marks.get(key) ?? []), relative(src, f)]);
  }
  // The state rules table (commit 4 onwards): `STATE_RULES` rows name their key as a string literal.
  if (/nextAction\.ts$/.test(f)) {
    const table = text.match(/STATE_RULES[\s\S]*?\n\];/);
    if (table) for (const m of table[0].matchAll(/['"](enforcement\.[a-z0-9_]+)['"]/g)) marks.set(m[1]!, [...(marks.get(m[1]!) ?? []), relative(src, f)]);
  }
}

const shipped = shippedEnforcementRules(ENFORCEMENT_SHIPPED_THROUGH);
const needsMark = (key: EnforcementKey) => !ENFORCEMENT_RULES[key].companionOf;

describe(`enforcement marks in the web (shipped through commit ${ENFORCEMENT_SHIPPED_THROUGH})`, () => {
  it('finds the source files to walk', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => /pages\/tickets\/TicketCreatePage\.tsx$/.test(f))).toBe(true);
  });
  for (const rule of shipped.filter((r) => needsMark(r.key))) {
    it(`${rule.key} has a mark (${rule.uiPoint})`, () => {
      expect(marks.get(rule.key), `no Field rule=, FieldSpec rule:, data-rule or STATE_RULES row names ${rule.key}`).toBeTruthy();
    });
  }
  for (const rule of shipped.filter((r) => !needsMark(r.key))) {
    it(`${rule.key} is a companion of ${rule.companionOf} and carries no mark of its own`, () => {
      expect(rule.companionOf && isEnforcementKey(rule.companionOf)).toBe(true);
    });
  }
  it('no mark names a key the registry does not hold', () => {
    const unregistered = [...marks.keys()].filter((k) => !isEnforcementKey(k));
    expect(unregistered, `unregistered rule: ${unregistered.map((k) => `${k} (${marks.get(k)!.join(', ')})`).join('; ')}`).toEqual([]);
  });
  it('no mark names a rule of a commit not yet shipped (its form arrives with its gate)', () => {
    const early = [...marks.keys()].filter((k) => isEnforcementKey(k) && ENFORCEMENT_RULES[k].enforcedIn > ENFORCEMENT_SHIPPED_THROUGH);
    expect(early).toEqual([]);
  });
});
