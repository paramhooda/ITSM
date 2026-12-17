/**
 * The thirteen default teams (DB-backed): keys and types, the shifts on six
 * teams seeded once under a stamp (a deleted shift stays deleted), the stamped rename and the
 * deactivate-instead-of-delete rule for seeded teams.
 * Run with the dev environment sourced:  npx vitest run test/teams-defaults.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { seedDefaults, seedTeams, TEAM_SHIFT_SEEDS, TEAM_SHIFTS_STAMP } from '../src/seed/defaults';
import { TEAM_SEEDS } from '../src/seed/options';
import { hasStamp } from '../src/seed/catalog/stamps';
import * as iam from '../src/modules/iam/service';
import { withSetting } from './_settings';
import { configurationCounts } from '../src/modules/config/service';
import { ASSIGNMENT_RULE_SPECS, TEAMS_MAP } from '../src/seed/catalog/routing';
import { TEAM_DEFAULTS, ASSIGNMENT_GROUPS, ASSIGNMENT_RULES } from '../scripts/catalog/teams-doc.mjs';

const S = Math.random().toString(36).slice(2, 8);
let admin: Principal;
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `test-teams-${S}`, ip: '127.0.0.1' }, fn);
const teamRows = () => withSystem((tx) => tx.select().from(schema.teams).where(inArray(schema.teams.key, TEAM_SEEDS.map((t) => t.key))));
const shiftsOf = (teamId: string) => withSystem((tx) => tx.select().from(schema.teamShifts).where(eq(schema.teamShifts.teamId, teamId)).orderBy(schema.teamShifts.sortOrder));

beforeAll(async () => {
  await withSystem((tx) => seedDefaults(tx));
  const [a] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1));
  invalidatePrincipal();
  admin = (await loadPrincipal(a!.id))!;
});

afterAll(async () => {
  await closeDb();
});

describe('the thirteen teams', () => {
  it('the documentation tables (scripts/catalog/teams-doc.mjs, rendered into docs/CATALOG-DEFAULTS.md) match the seeds: teams, the group map and the 38 rules in order', () => {
    expect(TEAM_DEFAULTS.map(([key, name, teamType, email, description]) => ({ key, name, teamType, email, description }))).toEqual(TEAM_SEEDS.map(({ key, name, teamType, email, description }) => ({ key, name, teamType, email, description })));
    expect(Object.fromEntries(ASSIGNMENT_GROUPS)).toEqual(TEAMS_MAP.groups);
    expect(ASSIGNMENT_GROUPS).toHaveLength(25);
    expect(ASSIGNMENT_RULES.map(([name, teamKey, types, categories, leaves]) => ({ name, teamKey, types, categories, leaves }))).toEqual(
      ASSIGNMENT_RULE_SPECS.map((r) => ({ name: r.name, teamKey: r.teamKey, types: r.conditions.ticketTypes.join(', '), categories: r.conditions.categoryKeys?.length ?? 0, leaves: r.conditions.subcategoryKeys?.length ?? 0 })),
    );
    expect(ASSIGNMENT_RULES).toHaveLength(38);
  });

  it('seeds every key with its type, name, mailbox and description; the firewall team is typed network', async () => {
    const rows = await teamRows();
    expect(rows.map((r) => r.key).sort()).toEqual(TEAM_SEEDS.map((t) => t.key).sort());
    expect(TEAM_SEEDS).toHaveLength(13);
    for (const t of TEAM_SEEDS) {
      const row = rows.find((r) => r.key === t.key)!;
      expect(row, t.key).toMatchObject({ name: t.name, teamType: t.teamType, email: t.email, description: t.description, isActive: true });
    }
    expect(TEAM_SEEDS.find((t) => t.key === 'network_security')!.teamType).toBe('network');
    expect(TEAM_SEEDS.filter((t) => t.teamType === 'infrastructure').map((t) => t.key).sort()).toEqual(['database', 'infra', 'mft', 'sap', 'storage']);
    expect(TEAM_SEEDS.filter((t) => t.teamType === 'cloud').map((t) => t.key).sort()).toEqual(['cloud', 'm365']);
    expect(new Set(TEAM_SEEDS.map((t) => t.email)).size).toBe(13);
    expect(TEAM_SEEDS.every((t) => t.description.length > 20 && t.description.length <= 500)).toBe(true);
  });

  it('a second seed inserts nothing and leaves an edited team alone', async () => {
    const rows = await teamRows();
    const sap = rows.find((r) => r.key === 'sap')!;
    await withSystem((tx) => tx.update(schema.teams).set({ name: `SAP Basis (edited ${S})`, email: `sap-${S}@msp.local` }).where(eq(schema.teams.id, sap.id)));
    try {
      const result = await withSystem((tx) => seedTeams(tx));
      expect(result).toEqual({ inserted: [], total: 13 });
      const [after] = await withSystem((tx) => tx.select().from(schema.teams).where(eq(schema.teams.id, sap.id)));
      expect(after!.name).toBe(`SAP Basis (edited ${S})`);
      expect(after!.email).toBe(`sap-${S}@msp.local`);
      expect((await teamRows()).length).toBe(13);
    } finally {
      await withSystem((tx) => tx.update(schema.teams).set({ name: sap.name, email: sap.email }).where(eq(schema.teams.id, sap.id)));
    }
  });

  it('seeds the shifts of six teams once under team_shifts_v1: no duplicates, a deleted shift stays deleted, a newly stamped team gets its shifts', async () => {
    expect(Object.keys(TEAM_SHIFT_SEEDS).sort()).toEqual(['infra', 'network', 'network_security', 'noc', 'service_desk', 'soc']);
    const rows = await teamRows();
    const before: Record<string, string[]> = {};
    for (const [key, shifts] of Object.entries(TEAM_SHIFT_SEEDS)) {
      const list = await shiftsOf(rows.find((r) => r.key === key)!.id);
      expect(list.map((s) => s.name), key).toEqual(shifts.map((s) => s.name));
      before[key] = list.map((s) => s.id);
    }
    expect(await shiftsOf(rows.find((r) => r.key === 'database')!.id)).toEqual([]);
    await withSystem((tx) => seedTeams(tx));
    await withSystem((tx) => seedDefaults(tx));
    for (const [key] of Object.entries(TEAM_SHIFT_SEEDS)) {
      expect((await shiftsOf(rows.find((r) => r.key === key)!.id)).map((s) => s.id), key).toEqual(before[key]);
    }
    // A re-timed shift is kept and a deleted one never returns: the stamp lists the teams already served.
    const shiftTeams = Object.keys(TEAM_SHIFT_SEEDS).sort();
    const stampDetail = async () => (await withSystem((tx) => tx.select({ detail: schema.seedStamps.detail }).from(schema.seedStamps).where(eq(schema.seedStamps.name, TEAM_SHIFTS_STAMP))))[0]?.detail;
    expect(await stampDetail()).toEqual({ teams: shiftTeams });
    const noc = rows.find((r) => r.key === 'noc')!;
    const [day, night] = await shiftsOf(noc.id);
    await withSystem(async (tx) => {
      await tx.update(schema.teamShifts).set({ startTime: '07:30' }).where(eq(schema.teamShifts.id, day!.id));
      await tx.delete(schema.teamShifts).where(eq(schema.teamShifts.id, night!.id));
    });
    try {
      await withSystem((tx) => seedTeams(tx));
      await withSystem((tx) => seedDefaults(tx));
      const after = await shiftsOf(noc.id);
      expect(after.map((s) => s.id)).toEqual([day!.id]);
      expect(after[0]!.startTime).toBe('07:30');
      // An upgrade that adds a team to the shift seeds: the team is not in the stamp yet, so its missing shifts land and the stamp grows; existing rows are untouched.
      await withSystem((tx) => tx.update(schema.seedStamps).set({ detail: { teams: shiftTeams.filter((k) => k !== 'noc') } }).where(eq(schema.seedStamps.name, TEAM_SHIFTS_STAMP)));
      await withSystem((tx) => seedTeams(tx));
      const back = await shiftsOf(noc.id);
      expect(back.map((s) => s.name)).toEqual(['Day', 'Night']);
      expect(back[0]!.id).toBe(day!.id);
      expect(back[0]!.startTime).toBe('07:30');
      expect(back[1]!.id).not.toBe(night!.id);
      expect(await stampDetail()).toEqual({ teams: shiftTeams });
    } finally {
      await withSystem(async (tx) => {
        await tx.update(schema.teamShifts).set({ startTime: day!.startTime }).where(eq(schema.teamShifts.id, day!.id));
        const [n] = await tx.select({ id: schema.teamShifts.id }).from(schema.teamShifts).where(and(eq(schema.teamShifts.teamId, noc.id), eq(schema.teamShifts.name, 'Night'))).limit(1);
        if (!n) await tx.insert(schema.teamShifts).values({ teamId: noc.id, name: night!.name, startTime: night!.startTime, endTime: night!.endTime, timezone: night!.timezone, sortOrder: night!.sortOrder });
        await tx.update(schema.seedStamps).set({ detail: { teams: shiftTeams } }).where(eq(schema.seedStamps.name, TEAM_SHIFTS_STAMP));
      });
    }
  });

  it('renames infra, cloud and field once, only while they still carry the old seed name; a renamed team is left alone', async () => {
    expect(await withSystem((tx) => hasStamp(tx, 'team_names_v1'))).toBe(true);
    const renamed = TEAM_SEEDS.filter((t) => t.renamedFrom?.length);
    expect(renamed.map((t) => t.key).sort()).toEqual(['cloud', 'field', 'infra']);
    const rows = await teamRows();
    const infra = rows.find((r) => r.key === 'infra')!;
    const cloud = rows.find((r) => r.key === 'cloud')!;
    const restore = async () => withSystem(async (tx) => {
      await tx.update(schema.teams).set({ name: infra.name }).where(eq(schema.teams.id, infra.id));
      await tx.update(schema.teams).set({ name: cloud.name }).where(eq(schema.teams.id, cloud.id));
      await tx.insert(schema.seedStamps).values({ name: 'team_names_v1', detail: { renamed: [] } }).onConflictDoNothing();
    });
    try {
      // An upgraded installation: infra still carries the old seed name, cloud was renamed by its administrator, the stamp is not there yet.
      await withSystem(async (tx) => {
        await tx.update(schema.teams).set({ name: 'Infrastructure Team' }).where(eq(schema.teams.id, infra.id));
        await tx.update(schema.teams).set({ name: `Cloud Platform Team ${S}` }).where(eq(schema.teams.id, cloud.id));
        await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, 'team_names_v1'));
      });
      await withSystem((tx) => seedTeams(tx));
      const after = await teamRows();
      expect(after.find((r) => r.key === 'infra')!.name).toBe('Server & Virtualization Team');
      expect(after.find((r) => r.key === 'cloud')!.name).toBe(`Cloud Platform Team ${S}`);
      const [stamp] = await withSystem((tx) => tx.select().from(schema.seedStamps).where(eq(schema.seedStamps.name, 'team_names_v1')));
      expect(stamp!.detail).toEqual({ renamed: ['infra'] });
      // Once stamped, the old name is never touched again, even if it comes back.
      await withSystem((tx) => tx.update(schema.teams).set({ name: 'Infrastructure Team' }).where(eq(schema.teams.id, infra.id)));
      await withSystem((tx) => seedTeams(tx));
      expect((await teamRows()).find((r) => r.key === 'infra')!.name).toBe('Infrastructure Team');
    } finally {
      await restore();
    }
  });

  it('deleting a seeded team deactivates it with the reason; a team nothing references is deleted', async () => {
    const rows = await teamRows();
    const mft = rows.find((r) => r.key === 'mft')!;
    try {
      const result = await asAdmin((ctx) => iam.deleteTeam(ctx, mft.id));
      expect(result.deactivated).toBe(true);
      expect(result.reasons).toContain('a default team of the platform');
      const [after] = await withSystem((tx) => tx.select().from(schema.teams).where(eq(schema.teams.id, mft.id)));
      expect(after).toMatchObject({ key: 'mft', isActive: false });
      // The seed never reactivates it.
      await withSystem((tx) => seedTeams(tx));
      expect((await withSystem((tx) => tx.select({ isActive: schema.teams.isActive }).from(schema.teams).where(eq(schema.teams.id, mft.id))))[0]!.isActive).toBe(false);
    } finally {
      await withSystem((tx) => tx.update(schema.teams).set({ isActive: true }).where(eq(schema.teams.id, mft.id)));
    }
    const [own] = await withSystem((tx) => tx.insert(schema.teams).values({ key: `teams_own_${S}`, name: `Own team ${S}`, teamType: 'general' }).returning());
    expect(await asAdmin((ctx) => iam.deleteTeam(ctx, own!.id))).toEqual({ deactivated: false, reasons: [] });
    expect(await withSystem((tx) => tx.select().from(schema.teams).where(and(eq(schema.teams.id, own!.id))))).toEqual([]);
  });

  it('seeds no manager: the manager rule (commit 6) leaves a seeded team alone until its manager is edited, Administration → Overview counts it meanwhile, and naming one settles it', async () => {
    expect(TEAM_SEEDS.every((t) => !('managerUserId' in t))).toBe(true);
    const storage = (await teamRows()).find((r) => r.key === 'storage')!;
    await withSetting('enforcement.team_manager_required', true, async () => {
      try {
        await withSystem((tx) => tx.update(schema.teams).set({ managerUserId: null }).where(eq(schema.teams.id, storage.id)));
        await withSystem((tx) => seedTeams(tx)); // the seed invents nobody
        expect((await teamRows()).find((r) => r.key === 'storage')!.managerUserId).toBeNull();
        const renamed = await asAdmin((ctx) => iam.updateTeam(ctx, storage.id, { name: `${storage.name} (edited ${S})` }));
        expect(renamed.managerUserId).toBeNull();
        await expect(asAdmin((ctx) => iam.updateTeam(ctx, storage.id, { managerUserId: null }))).rejects.toThrow(`Name the manager of ${storage.name} (edited ${S})`);
        expect((await asAdmin((ctx) => iam.listTeams(ctx, { withoutManager: true }))).map((t) => t.id)).toContain(storage.id);
        expect((await asAdmin((ctx) => configurationCounts(ctx))).teamsWithoutManager).toBeGreaterThanOrEqual(1);
        const named = await asAdmin((ctx) => iam.updateTeam(ctx, storage.id, { managerUserId: admin.id }));
        expect(named.managerUserId).toBe(admin.id);
        expect((await asAdmin((ctx) => iam.listTeams(ctx, { withoutManager: true }))).map((t) => t.id)).not.toContain(storage.id);
      } finally {
        await withSystem((tx) => tx.update(schema.teams).set({ name: storage.name, managerUserId: storage.managerUserId }).where(eq(schema.teams.id, storage.id)));
      }
    });
  });
});
