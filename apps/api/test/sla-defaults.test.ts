import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withSystem, closeDb, schema } from '../src/db/client';
import { seedDefaults } from '../src/seed/defaults';
import { POLICY_SPECS, CALENDAR_SPECS, WORKFLOW_SPECS, LEGACY_POLICY_KEYS, CATALOG_KEYS_STAMP, LEGACY_POLICIES_STAMP, applyCatalogKeysUpgrade, applyLegacyPoliciesUpgrade, seedCalendarsByKey } from '../src/seed/catalog/sla';
import { OPTION_SEEDS } from '../src/seed/options';
import { INDIA_HOLIDAY_CALENDAR } from '../src/seed/holidays';
import { hasStamp } from '../src/seed/catalog/stamps';
import { SLA_DEFAULTS, FULFILMENT_CLASSES } from '../scripts/catalog/sla-defaults-doc.mjs';

/**
 * The SLA defaults (seed/catalog/sla.ts): four policies, three calendars and
 * three approval workflows by key, the exact target tables of the specs, one
 * default, idempotence, an administrator's edit surviving a re-seed, the
 * default flag left where an administrator put it, the legacy back-fill on an
 * upgraded installation and the four fulfilment classes. Runs on the test
 * database after the default seed; seeds once more itself to prove idempotence.
 * Run with the dev environment sourced: npx vitest run test/sla-defaults.test.ts
 */

const S = Math.random().toString(36).slice(2, 8);
const counts = () =>
  withSystem(async (tx) => {
    const n = sql<number>`count(*)::int`;
    const one = async (q: Promise<{ n: number }[]>) => (await q)[0]!.n;
    return {
      policies: await one(tx.select({ n }).from(schema.slaPolicies)),
      targets: await one(tx.select({ n }).from(schema.slaTargets)),
      calendars: await one(tx.select({ n }).from(schema.businessCalendars)),
      workflows: await one(tx.select({ n }).from(schema.approvalWorkflows)),
      classes: await one(tx.select({ n }).from(schema.configOptions).where(eq(schema.configOptions.type, 'fulfilment_class'))),
      stamps: await one(tx.select({ n }).from(schema.seedStamps)),
      holidays: await one(tx.select({ n }).from(schema.holidays)),
    };
  });
const policyByKey = (key: string) => withSystem(async (tx) => (await tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.key, key)).limit(1))[0]);
const targetsOf = (policyId: string) =>
  withSystem((tx) =>
    tx
      .select({ ticketType: schema.slaTargets.ticketType, priority: schema.configOptions.key, metric: schema.slaTargets.metric, minutes: schema.slaTargets.minutes, warnPct: schema.slaTargets.warnPct, calendarTime: schema.slaTargets.calendarTime })
      .from(schema.slaTargets)
      .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.slaTargets.priorityId))
      .where(eq(schema.slaTargets.policyId, policyId)),
  );
const sortRows = <T extends { ticketType: string; priority: string | null; metric: string }>(rows: T[]) => [...rows].sort((a, b) => `${a.ticketType}|${a.priority ?? ''}|${a.metric}`.localeCompare(`${b.ticketType}|${b.priority ?? ''}|${b.metric}`));

let before: Awaited<ReturnType<typeof counts>>;
let after: Awaited<ReturnType<typeof counts>>;

beforeAll(async () => {
  before = await counts();
  await withSystem((tx) => seedDefaults(tx));
  after = await counts();
}, 120_000);

afterAll(async () => {
  await closeDb();
});

describe('SLA defaults by key', () => {
  it('seeds the four policies with exactly the target tables of the specs, every minute a working minute on the policy calendar, 24x7 on the Gold and Silver 24x7 pair', async () => {
    expect(POLICY_SPECS.map((p) => p.key)).toEqual(['gold_24x7', 'silver_24x7', 'gold_9x5', 'standard_9x5']);
    for (const spec of POLICY_SPECS) {
      const policy = await policyByKey(spec.key);
      expect(policy, spec.key).toBeTruthy();
      expect(policy.name).toBe(spec.name);
      expect(policy.description).toBe(spec.description);
      expect(policy.isActive).toBe(true);
      const rows = await targetsOf(policy.id);
      const expected = spec.targets.map((t) => ({ ticketType: t.ticketType, priority: t.priority, metric: t.metric, minutes: t.minutes, warnPct: t.warnPct ?? 75, calendarTime: spec.calendarTime }));
      expect(sortRows(rows), spec.key).toEqual(sortRows(expected));
      // No ticket is clock-less: incidents P1 to P5, an any-priority request row and an any-priority problem row; changes carry no clocks.
      expect(new Set(rows.filter((r) => r.ticketType === 'incident').map((r) => r.priority))).toEqual(new Set(['p1', 'p2', 'p3', 'p4', 'p5']));
      expect(rows.filter((r) => r.ticketType === 'request').every((r) => r.priority === null)).toBe(true);
      expect(rows.filter((r) => r.ticketType === 'problem').every((r) => r.priority === null)).toBe(true);
      expect(rows.some((r) => r.ticketType === 'change')).toBe(false);
    }
  });

  it('pins the figures the IT team will check first: Gold 24x7 P1 15/120/240 warn 60, Standard 9x5 P1 30/60/240/480 in business hours, Gold 9x5 P3 3 bd, request response 60 on both 9x5 policies', async () => {
    const gold = sortRows(await targetsOf((await policyByKey('gold_24x7')).id));
    expect(gold.find((r) => r.priority === 'p1' && r.metric === 'response')).toMatchObject({ minutes: 15, calendarTime: true, warnPct: 75 });
    expect(gold.find((r) => r.priority === 'p1' && r.metric === 'restoration')).toMatchObject({ minutes: 120, calendarTime: true });
    expect(gold.find((r) => r.priority === 'p1' && r.metric === 'resolution')).toMatchObject({ minutes: 240, calendarTime: true, warnPct: 60 });
    expect(gold.find((r) => r.priority === 'p2' && r.metric === 'resolution')).toMatchObject({ minutes: 480, warnPct: 60 });
    const silver = await targetsOf((await policyByKey('silver_24x7')).id);
    expect(silver.find((r) => r.priority === 'p1' && r.metric === 'resolution')).toMatchObject({ minutes: 480, warnPct: 70, calendarTime: true });
    const standard = await targetsOf((await policyByKey('standard_9x5')).id);
    expect(standard.find((r) => r.priority === 'p1' && r.metric === 'acknowledgement')).toMatchObject({ minutes: 30, calendarTime: false });
    expect(standard.find((r) => r.priority === 'p1' && r.metric === 'response')).toMatchObject({ minutes: 60, calendarTime: false });
    expect(standard.find((r) => r.priority === 'p1' && r.metric === 'restoration')).toMatchObject({ minutes: 240, calendarTime: false });
    expect(standard.find((r) => r.priority === 'p1' && r.metric === 'resolution')).toMatchObject({ minutes: 480, calendarTime: false, warnPct: 75 });
    expect(standard.find((r) => r.ticketType === 'request' && r.metric === 'response')?.minutes).toBe(60);
    expect(standard.find((r) => r.ticketType === 'request' && r.metric === 'resolution')?.minutes).toBe(2700);
    const gold9 = await targetsOf((await policyByKey('gold_9x5')).id);
    expect(gold9.find((r) => r.priority === 'p3' && r.metric === 'resolution')).toMatchObject({ minutes: 1620, calendarTime: false });
    expect(gold9.find((r) => r.ticketType === 'request' && r.metric === 'response')?.minutes).toBe(60);
    expect(gold9.find((r) => r.ticketType === 'request' && r.metric === 'resolution')?.minutes).toBe(1080);
    expect(gold9.find((r) => r.ticketType === 'problem' && r.metric === 'resolution')?.minutes).toBe(16200);
  });

  it('puts the 24x7 pair on the 24x7 calendar without a holiday calendar and the 9x5 pair on the business calendar with India Public Holidays, all four on the shipped pause rule', async () => {
    const cals = await withSystem((tx) => tx.select().from(schema.businessCalendars).where(inArray(schema.businessCalendars.key, CALENDAR_SPECS.map((c) => c.key))));
    const cal = (key: string) => cals.find((c) => c.key === key)!;
    const [india] = await withSystem((tx) => tx.select().from(schema.holidayCalendars).where(eq(schema.holidayCalendars.name, INDIA_HOLIDAY_CALENDAR)).limit(1));
    expect(india).toBeTruthy();
    for (const spec of POLICY_SPECS) {
      const policy = await policyByKey(spec.key);
      expect(policy.calendarId, spec.key).toBe(cal(spec.calendarKey).id);
      expect(policy.holidayCalendarId, spec.key).toBe(spec.holidayCalendar ? india.id : null);
      expect(policy.pauseMetrics).toEqual(['resolution', 'restoration']);
      expect(policy.pauseWaitingOn).toEqual(['customer', 'vendor', 'change', 'agreement']);
    }
    expect(cal('cal_24x7')).toMatchObject({ is24x7: true, name: '24x7' });
    expect(cal('cal_business_9x5')).toMatchObject({ is24x7: false, holidayCalendarId: india.id });
    expect(cal('cal_business_9x5').hours.mon).toEqual([['09:00', '18:00']]);
    expect(cal('cal_extended').hours.sat).toEqual([['08:00', '20:00']]);
  });

  it('has exactly one default policy, Standard 9x5, and on a fresh database no legacy policy, nothing inactive and three calendars', async () => {
    const policies = await withSystem((tx) => tx.select().from(schema.slaPolicies));
    const defaults = policies.filter((p) => p.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]!.key).toBe('standard_9x5');
    expect(defaults[0]!.isActive).toBe(true);
    expect(policies.filter((p) => p.key && LEGACY_POLICY_KEYS.includes(p.key))).toEqual([]);
    expect(policies.filter((p) => p.key && !p.isActive)).toEqual([]);
    const seeded = policies.filter((p) => p.key);
    expect(seeded.map((p) => p.key).sort()).toEqual(POLICY_SPECS.map((p) => p.key).sort());
    const calendars = await withSystem((tx) => tx.select().from(schema.businessCalendars));
    const seededCalendarKeys = CALENDAR_SPECS.map((c) => c.key).sort();
    expect(calendars.filter((c) => c.key && seededCalendarKeys.includes(c.key)).map((c) => c.key).sort()).toEqual(seededCalendarKeys);
    expect(calendars.filter((c) => c.isDefault).map((c) => c.key)).toEqual(['cal_24x7']);
    // The demo adds its UK calendar under its own key (`cal_uk_business`, apps/api/src/seed/demo/state.ts); until a customer exists nothing but the three seeded calendars is there.
    const [anyCustomer] = await withSystem((tx) => tx.select({ id: schema.customers.id }).from(schema.customers).limit(1));
    const otherKeys = calendars.filter((c) => c.key && !seededCalendarKeys.includes(c.key)).map((c) => c.key);
    expect(otherKeys).toEqual(anyCustomer ? ['cal_uk_business'] : []);
    if (!anyCustomer) expect(calendars).toHaveLength(3);
    // Both stamps ran and found nothing legacy.
    expect(await withSystem((tx) => hasStamp(tx, CATALOG_KEYS_STAMP))).toBe(true);
    expect(await withSystem((tx) => hasStamp(tx, LEGACY_POLICIES_STAMP))).toBe(true);
  });

  it('seeds the three approval workflows by key', async () => {
    const rows = await withSystem((tx) => tx.select().from(schema.approvalWorkflows).where(inArray(schema.approvalWorkflows.key, WORKFLOW_SPECS.map((w) => w.key))));
    expect(rows.map((r) => r.key).sort()).toEqual(['cab_approval', 'customer_approval', 'service_manager_approval']);
    for (const spec of WORKFLOW_SPECS) {
      const row = rows.find((r) => r.key === spec.key)!;
      expect(row.name).toBe(spec.name);
      expect(row.steps).toEqual(spec.steps);
      expect(row.isActive).toBe(true);
    }
  });

  it('seeds the four fulfilment classes as editable system options with hours and days in metadata', async () => {
    const rows = await withSystem((tx) => tx.select().from(schema.configOptions).where(eq(schema.configOptions.type, 'fulfilment_class')).orderBy(schema.configOptions.sortOrder));
    expect(rows.map((r) => r.key)).toEqual(['f1', 'f2', 'f3', 'f4']);
    expect(rows.map((r) => r.metadata)).toEqual([{ hours: 4 }, { days: 2 }, { days: 5 }, { days: 10, agreedDate: true }]);
    expect(rows.every((r) => r.isSystem && r.isActive)).toBe(true);
    expect(rows[1]!.label).toBe('F2 · 2 business days');
    expect(rows[3]!.label).toBe('F4 · 10 business days / agreed date');
    expect(OPTION_SEEDS.fulfilment_class).toHaveLength(4);
  });

  it('the documentation tables (scripts/catalog/sla-defaults-doc.mjs, rendered into docs/CATALOG-DEFAULTS.md) match the specs minute for minute', () => {
    const cell = (text: string): number | null => (text === '—' ? null : Number(text.replace(/,/g, '').split(' ')[0]));
    const metrics = ['acknowledgement', 'response', 'restoration', 'resolution'] as const;
    expect(SLA_DEFAULTS.map((d) => d.key)).toEqual(POLICY_SPECS.map((p) => p.key));
    for (const doc of SLA_DEFAULTS) {
      const spec = POLICY_SPECS.find((p) => p.key === doc.key)!;
      expect(doc.name).toBe(spec.name);
      expect(doc.isDefault).toBe(spec.platformDefault);
      expect(doc.clock).toBe(spec.calendarTime ? 'calendar time on every target' : 'working minutes');
      const documented: { ticketType: string; priority: string | null; metric: string; minutes: number }[] = [];
      for (const [row, ...cells] of doc.rows) {
        const m = /^P([1-5])$/.exec(row);
        const ticketType = m ? 'incident' : row.split(' · ')[0]!;
        const priority = m ? `p${m[1]}` : null;
        cells.forEach((text, i) => {
          const minutes = cell(text);
          if (minutes !== null) documented.push({ ticketType, priority, metric: metrics[i]!, minutes });
        });
      }
      const sort = (a: { ticketType: string; priority: string | null; metric: string }, b: typeof a) => `${a.ticketType}|${a.priority}|${a.metric}`.localeCompare(`${b.ticketType}|${b.priority}|${b.metric}`);
      expect(documented.sort(sort)).toEqual(spec.targets.map((t) => ({ ticketType: t.ticketType, priority: t.priority, metric: t.metric, minutes: t.minutes })).sort(sort));
      // The warning sentence names the lowered thresholds the Gold and Silver specs carry.
      const lowered = new Set(spec.targets.map((t) => t.warnPct).filter((w): w is number => w !== undefined && w !== 75));
      for (const w of lowered) expect(doc.warn).toContain(`${w} %`);
      if (!lowered.size) expect(doc.warn).toBe('75 %');
    }
    expect(FULFILMENT_CLASSES.map((c) => c[0])).toEqual(OPTION_SEEDS.fulfilment_class.map((c) => c.key));
    for (const [key, label, metadata] of FULFILMENT_CLASSES) {
      const seed = OPTION_SEEDS.fulfilment_class.find((c) => c.key === key)!;
      expect(label).toBe(seed.label);
      // "`{ days: 10, agreedDate: true }`" printed from the seed's metadata object.
      expect(metadata).toBe(`\`{ ${Object.entries(seed.metadata ?? {}).map(([k, v]) => `${k}: ${v}`).join(', ')} }\``);
    }
  });

  it('is idempotent: a second seed inserts nothing and re-applies no stamp', async () => {
    expect(after).toEqual(before);
    const again = await withSystem(async (tx) => {
      await seedDefaults(tx);
      return counts();
    });
    expect(again).toEqual(before);
  });

  it('never updates an existing row: an edited target and a renamed policy survive a re-seed', async () => {
    const gold = await policyByKey('gold_9x5');
    const [p3] = await withSystem((tx) => tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_priority'), eq(schema.configOptions.key, 'p3'))));
    const where = and(eq(schema.slaTargets.policyId, gold.id), eq(schema.slaTargets.priorityId, p3!.id), eq(schema.slaTargets.metric, 'resolution'));
    try {
      await withSystem((tx) => tx.update(schema.slaTargets).set({ minutes: 1621 }).where(where));
      await withSystem((tx) => tx.update(schema.slaPolicies).set({ name: `Gold 9x5 (edited ${S})` }).where(eq(schema.slaPolicies.id, gold.id)));
      await withSystem((tx) => seedDefaults(tx));
      const [t] = await withSystem((tx) => tx.select({ minutes: schema.slaTargets.minutes }).from(schema.slaTargets).where(where));
      expect(t!.minutes).toBe(1621);
      expect((await policyByKey('gold_9x5')).name).toBe(`Gold 9x5 (edited ${S})`);
    } finally {
      await withSystem((tx) => tx.update(schema.slaTargets).set({ minutes: 1620 }).where(where));
      await withSystem((tx) => tx.update(schema.slaPolicies).set({ name: 'Gold 9x5' }).where(eq(schema.slaPolicies.id, gold.id)));
    }
  });

  it("leaves the default flag where an administrator put it: a missing policy is inserted without it while another active default exists", async () => {
    // Hold two seeded keys aside (renaming the key makes the seed see them as missing without deleting rows other tables may reference).
    const standard = await policyByKey('standard_9x5');
    const gold = await policyByKey('gold_9x5');
    let adminPolicyId: string | null = null;
    const inserted: string[] = [];
    try {
      await withSystem(async (tx) => {
        await tx.update(schema.slaPolicies).set({ key: `held_standard_${S}` }).where(eq(schema.slaPolicies.id, standard.id));
        await tx.update(schema.slaPolicies).set({ key: `held_gold_${S}` }).where(eq(schema.slaPolicies.id, gold.id));
        await tx.update(schema.slaPolicies).set({ isDefault: false }).where(eq(schema.slaPolicies.isDefault, true));
        const [admin] = await tx.insert(schema.slaPolicies).values({ name: `Admin default ${S}`, isDefault: true, isActive: true }).returning({ id: schema.slaPolicies.id });
        adminPolicyId = admin!.id;
      });
      await withSystem((tx) => seedDefaults(tx));
      const newStandard = await policyByKey('standard_9x5');
      const newGold = await policyByKey('gold_9x5');
      expect(newStandard).toBeTruthy();
      expect(newGold).toBeTruthy();
      inserted.push(newStandard.id, newGold.id);
      expect(newStandard.isDefault).toBe(false);
      expect(newGold.isDefault).toBe(false);
      const defaults = await withSystem((tx) => tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.isDefault, true)));
      expect(defaults.map((d) => d.id)).toEqual([adminPolicyId]);
      expect((await targetsOf(newStandard.id)).length).toBe(POLICY_SPECS.find((p) => p.key === 'standard_9x5')!.targets.length);
    } finally {
      await withSystem(async (tx) => {
        if (inserted.length) await tx.delete(schema.slaPolicies).where(inArray(schema.slaPolicies.id, inserted));
        if (adminPolicyId) await tx.delete(schema.slaPolicies).where(eq(schema.slaPolicies.id, adminPolicyId));
        await tx.update(schema.slaPolicies).set({ key: 'standard_9x5', isDefault: true }).where(eq(schema.slaPolicies.id, standard.id));
        await tx.update(schema.slaPolicies).set({ key: 'gold_9x5' }).where(eq(schema.slaPolicies.id, gold.id));
      });
    }
    // When no active default exists at all, the re-seeded Standard 9x5 takes it.
    try {
      await withSystem(async (tx) => {
        await tx.update(schema.slaPolicies).set({ key: `held_standard_${S}`, isDefault: false }).where(eq(schema.slaPolicies.id, standard.id));
      });
      await withSystem((tx) => seedDefaults(tx));
      const fresh = await policyByKey('standard_9x5');
      expect(fresh.isDefault).toBe(true);
      await withSystem((tx) => tx.delete(schema.slaPolicies).where(eq(schema.slaPolicies.id, fresh.id)));
    } finally {
      await withSystem((tx) => tx.update(schema.slaPolicies).set({ key: 'standard_9x5', isDefault: true }).where(eq(schema.slaPolicies.id, standard.id)));
    }
    const defaults = await withSystem((tx) => tx.select({ key: schema.slaPolicies.key }).from(schema.slaPolicies).where(eq(schema.slaPolicies.isDefault, true)));
    expect(defaults.map((d) => d.key)).toEqual(['standard_9x5']);
  });

  it('upgraded installation whose administrator moved the default calendar: the unkeyed 24x7 calendar is still keyed by name, so no second 24x7 calendar is inserted', async () => {
    const [cal24] = await withSystem((tx) => tx.select().from(schema.businessCalendars).where(eq(schema.businessCalendars.key, 'cal_24x7')));
    const [business] = await withSystem((tx) => tx.select().from(schema.businessCalendars).where(eq(schema.businessCalendars.key, 'cal_business_9x5')));
    expect(cal24).toBeDefined();
    expect(business).toBeDefined();
    const before = await counts();
    try {
      await withSystem(async (tx) => {
        await tx.update(schema.businessCalendars).set({ key: null, isDefault: false }).where(eq(schema.businessCalendars.id, cal24!.id));
        await tx.update(schema.businessCalendars).set({ isDefault: true }).where(eq(schema.businessCalendars.id, business!.id));
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, CATALOG_KEYS_STAMP));
      });
      const keys = await withSystem((tx) => applyCatalogKeysUpgrade(tx));
      expect(keys.applied).toBe(true);
      expect(keys.detail?.set).toEqual(['cal_24x7']);
      expect((await withSystem((tx) => tx.select({ key: schema.businessCalendars.key }).from(schema.businessCalendars).where(eq(schema.businessCalendars.id, cal24!.id))))[0]!.key).toBe('cal_24x7');
      const seeded = await withSystem((tx) => seedCalendarsByKey(tx));
      expect(seeded.inserted).toEqual([]);
      expect((await counts()).calendars).toBe(before.calendars);
    } finally {
      await withSystem(async (tx) => {
        await tx.update(schema.businessCalendars).set({ isDefault: false }).where(eq(schema.businessCalendars.id, business!.id));
        await tx.update(schema.businessCalendars).set({ key: 'cal_24x7', isDefault: true }).where(eq(schema.businessCalendars.id, cal24!.id));
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, CATALOG_KEYS_STAMP));
        await tx.insert(schema.seedStamps).values({ name: CATALOG_KEYS_STAMP, detail: { set: [], ambiguous: [], alreadyKeyed: [] } }).onConflictDoNothing();
      });
    }
    expect(await counts()).toEqual(before);
  });

  it('upgraded installation: the back-fill keys one legacy row by name, skips and logs a name two rows share, and the legacy stamp deactivates an unused legacy policy but never deletes it', async () => {
    const created: string[] = [];
    try {
      await withSystem(async (tx) => {
        const rows = await tx
          .insert(schema.slaPolicies)
          .values([
            { name: 'Premium 24x7 SLA', description: `legacy ${S}`, isDefault: false, isActive: true },
            { name: 'Standard SLA', description: `legacy dup a ${S}`, isDefault: false, isActive: true },
            { name: 'Standard SLA', description: `legacy dup b ${S}`, isDefault: false, isActive: true },
          ])
          .returning({ id: schema.slaPolicies.id });
        created.push(...rows.map((r) => r.id));
        await tx.delete(schema.seedStamps).where(inArray(schema.seedStamps.name, [CATALOG_KEYS_STAMP, LEGACY_POLICIES_STAMP]));
      });
      const keys = await withSystem((tx) => applyCatalogKeysUpgrade(tx));
      expect(keys.applied).toBe(true);
      expect(keys.detail?.set).toEqual(['premium_24x7_sla']);
      expect(keys.detail?.ambiguous).toEqual(['standard_sla']);
      // The keys the fresh seed already placed are reported, not touched.
      expect(keys.detail?.alreadyKeyed).toEqual(['cal_24x7', 'cal_business_9x5', 'cal_extended', 'customer_approval', 'service_manager_approval', 'cab_approval']);
      const rows = await withSystem((tx) => tx.select({ id: schema.slaPolicies.id, key: schema.slaPolicies.key, name: schema.slaPolicies.name }).from(schema.slaPolicies).where(inArray(schema.slaPolicies.id, created)));
      expect(rows.find((r) => r.name === 'Premium 24x7 SLA')?.key).toBe('premium_24x7_sla');
      expect(rows.filter((r) => r.name === 'Standard SLA').every((r) => r.key === null)).toBe(true);
      // Running again is a no-op: the stamp is in place.
      expect((await withSystem((tx) => applyCatalogKeysUpgrade(tx))).applied).toBe(false);
      // The seed sees the keyed legacy policy, keeps the four defaults as they are and deactivates the unused legacy one.
      const beforeSeed = await counts();
      await withSystem((tx) => seedDefaults(tx));
      expect(await counts()).toEqual({ ...beforeSeed, stamps: beforeSeed.stamps + 1 });
      const [premium] = await withSystem((tx) => tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.key, 'premium_24x7_sla')));
      expect(premium!.isActive).toBe(false);
      expect(premium!.isDefault).toBe(false);
      const [stamp] = await withSystem((tx) => tx.select().from(schema.seedStamps).where(eq(schema.seedStamps.name, LEGACY_POLICIES_STAMP)));
      expect(stamp!.detail).toEqual({ deactivated: ['premium_24x7_sla'], kept: [] });
      // A legacy policy still in use is kept active: re-run the stamp with a contract on it.
      await withSystem(async (tx) => {
        await tx.update(schema.slaPolicies).set({ isActive: true }).where(eq(schema.slaPolicies.id, premium!.id));
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, LEGACY_POLICIES_STAMP));
      });
      let customerId: string | null = null;
      try {
        await withSystem(async (tx) => {
          const [c] = await tx.insert(schema.customers).values({ code: `LG${S}`.toUpperCase(), name: `Legacy ${S}` }).returning({ id: schema.customers.id });
          customerId = c!.id;
          const d = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
          await tx.insert(schema.contracts).values({ customerId: c!.id, number: `LG-${S}`, name: `Legacy contract ${S}`, status: 'active', startDate: d(-10), endDate: d(355), slaPolicyId: premium!.id });
        });
        const legacy = await withSystem((tx) => applyLegacyPoliciesUpgrade(tx));
        expect(legacy.applied).toBe(true);
        expect(legacy.detail).toEqual({ deactivated: [], kept: [{ key: 'premium_24x7_sla', reason: '1 contracts' }] });
        expect((await withSystem((tx) => tx.select({ isActive: schema.slaPolicies.isActive }).from(schema.slaPolicies).where(eq(schema.slaPolicies.id, premium!.id))))[0]!.isActive).toBe(true);
      } finally {
        if (customerId) await withSystem((tx) => tx.delete(schema.customers).where(eq(schema.customers.id, customerId!)));
      }
    } finally {
      await withSystem(async (tx) => {
        if (created.length) await tx.delete(schema.slaPolicies).where(inArray(schema.slaPolicies.id, created));
        // The stamps of a fresh installation read "nothing legacy found"; put them back that way.
        await tx.delete(schema.seedStamps).where(inArray(schema.seedStamps.name, [CATALOG_KEYS_STAMP, LEGACY_POLICIES_STAMP]));
        await tx.insert(schema.seedStamps).values([{ name: CATALOG_KEYS_STAMP, detail: { set: [], ambiguous: [], alreadyKeyed: [] } }, { name: LEGACY_POLICIES_STAMP, detail: { deactivated: [], kept: [] } }]).onConflictDoNothing();
      });
    }
    const leftovers = await withSystem((tx) => tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(and(isNull(schema.slaPolicies.key), inArray(schema.slaPolicies.name, ['Standard SLA', 'Premium 24x7 SLA']))));
    expect(leftovers).toEqual([]);
  });
});
