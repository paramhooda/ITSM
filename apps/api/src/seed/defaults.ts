import { eq, and, sql, inArray } from 'drizzle-orm';
import { ALL_PERMISSIONS, SYSTEM_ROLES, SYSTEM_ROLE_AREAS, OPTION_PARENT_TYPES, NOTIFICATION_CATEGORIES, type OptionType } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { OPTION_SEEDS, PRIORITY_MATRIX, TEAM_SEEDS, CI_TYPE_SEEDS, RELATIONSHIP_TYPE_SEEDS, KB_CATEGORY_SEEDS } from './options';
import { NOTIFICATION_TEMPLATE_SEEDS_ALL, NOTIFICATION_RULE_SEEDS } from './templates';
import { applyOptionUpgrades, applyCustomerLabelUpgrade, applyTicketUpgrades } from './upgrades';
import { seedClassificationDefaults, applyClassificationUpgrades, seedCatalogDefaults } from './catalog';
import { once } from './catalog/stamps';
import { applyCatalogKeysUpgrade, applyLegacyPoliciesUpgrade, seedCalendarsByKey, seedSlaPoliciesByKey, seedApprovalWorkflowsByKey, CUSTOMER_APPROVAL_DESCRIPTION } from './catalog/sla';
import { WORKPLACE_ITEM_KEYS } from './catalog/legacy';
import { logger } from '@/core/logger';
import { ENFORCEMENT_SHIPPED_THROUGH, shippedEnforcementRules } from '@itsm/shared';

export async function seedDefaults(tx: Tx) {
  await seedRoles(tx);
  // The classification trees from the catalog masters go first: the platform rows below (the Workplace sub) hang off their roots.
  await seedClassificationDefaults(tx);
  await seedOptions(tx);
  // Seed values that changed after an installation was first seeded (idempotent; an administrator's edits survive).
  await applyOptionUpgrades(tx);
  // The portal's customer-facing words on the classification roots and catalogs of an installation seeded before they existed (stamped, once).
  await applyCustomerLabelUpgrade(tx);
  // Legacy classification on an installation that predates the trees: AMC under its root, workplace items, unused rows off, referenced ones gathered (stamped, once).
  await applyClassificationUpgrades(tx);
  await seedPriorityMatrix(tx);
  await seedTeams(tx);
  // SLA defaults by key (seed/catalog/sla.ts): the legacy rows of an upgraded installation get their keys once, the three calendars and the
  // four policies are inserted where missing, then the unused legacy policies are deactivated once (never the default, never deleted).
  await applyCatalogKeysUpgrade(tx);
  const calendars = await seedCalendarsByKey(tx);
  const policies = await seedSlaPoliciesByKey(tx);
  await applyLegacyPoliciesUpgrade(tx);
  logger.info({ calendars: calendars.inserted, policies: policies.inserted }, `catalog defaults: ${calendars.total} calendars (${calendars.inserted.length} new), ${policies.total} SLA policies (${policies.inserted.length} new)`);
  await seedCiTypes(tx);
  await seedRelationshipTypes(tx);
  await seedKbCategories(tx);
  await seedNotificationTemplates(tx);
  await seedNotificationCategories(tx);
  await seedNotificationRules(tx);
  await seedEscalationRules(tx);
  await seedApprovalWorkflows(tx);
  await seedChangeConfig(tx);
  await seedCatalogItems(tx);
  // The nine workplace items of an installation seeded before they carried a team get the Service Desk once (stamped).
  await applyCatalogItemsTeamUpgrade(tx);
  // Rows from the masters that need workflows, policies, classes and teams (request items, change templates, routing rules).
  await seedCatalogDefaults(tx);
  await seedSystemSettings(tx);
  // Settings that were seeded but read nowhere leave an upgraded installation once (stamped); the key is gone from the map, so nothing re-inserts it.
  await applySettingsCleanup(tx);
  // Tickets already in a wait before reasons were recorded get their pending block (idempotent: rows still NULL only).
  await applyTicketUpgrades(tx);
}

/**
 * `settings_cleanup_v1`: `tickets.default_sla_policy_fallback` was seeded by every installation and read by nothing
 * (the platform default policy is the documented fallback), so it was removed from the defaults map and the row is
 * deleted once where present. Runs after `seedSystemSettings` so the delete is idempotent: the key is never re-inserted.
 */
export const SETTINGS_CLEANUP_STAMP = 'settings_cleanup_v1';
export const REMOVED_SETTING_KEYS = ['tickets.default_sla_policy_fallback'] as const;

export async function applySettingsCleanup(tx: Tx) {
  return once(tx, SETTINGS_CLEANUP_STAMP, async () => {
    const deleted = await tx.delete(schema.systemSettings).where(inArray(schema.systemSettings.key, [...REMOVED_SETTING_KEYS])).returning({ key: schema.systemSettings.key });
    return { removed: deleted.map((r) => r.key) };
  });
}

async function seedRoles(tx: Tx) {
  for (const [key, def] of Object.entries(SYSTEM_ROLES)) {
    const [existing] = await tx.select({ id: schema.roles.id, navAreas: schema.roles.navAreas }).from(schema.roles).where(eq(schema.roles.key, key)).limit(1);
    let roleId = existing?.id;
    // Navigation areas introduced by an upgrade: apply the defaults once, never overwrite an administrator's choice.
    if (roleId && existing?.navAreas === null && SYSTEM_ROLE_AREAS[key]) await tx.update(schema.roles).set({ navAreas: SYSTEM_ROLE_AREAS[key] }).where(eq(schema.roles.id, roleId));
    if (!roleId) {
      const [row] = await tx.insert(schema.roles).values({ key, name: def.name, description: def.description, userType: def.userType, isSystem: true, navAreas: SYSTEM_ROLE_AREAS[key] ?? null }).returning({ id: schema.roles.id });
      roleId = row.id;
      await tx.insert(schema.rolePermissions).values(def.permissions.map((permission) => ({ roleId: roleId!, permission }))).onConflictDoNothing();
    } else if (key === 'admin') {
      // The administrator role always holds every (non-portal) permission, including ones added by upgrades.
      await tx
        .insert(schema.rolePermissions)
        .values(ALL_PERMISSIONS.filter((p) => !p.startsWith('portal:')).map((permission) => ({ roleId: roleId!, permission })))
        .onConflictDoNothing();
    } else {
      // System roles pick up permissions introduced by upgrades (never removes what an admin granted).
      await tx.insert(schema.rolePermissions).values(def.permissions.map((permission) => ({ roleId: roleId!, permission }))).onConflictDoNothing();
    }
  }
}

async function seedOptions(tx: Tx) {
  const idByTypeKey = new Map<string, string>();
  for (const [type, items] of Object.entries(OPTION_SEEDS)) {
    // Parent options (e.g. service_category) are listed before their children in OPTION_SEEDS, so their ids are already resolved here;
    // a parent seeded elsewhere (the classification roots of seed/catalog, loaded before this) is looked up once.
    const parentType = OPTION_PARENT_TYPES[type as OptionType];
    let order = 0;
    for (const item of items) {
      order += 10;
      let parentId: string | null = null;
      if (item.parent && parentType) {
        parentId = idByTypeKey.get(`${parentType}:${item.parent}`) ?? (await optionId(tx, parentType, item.parent));
        if (!parentId) throw new Error(`default seed: ${type} ${item.key} names parent ${parentType} ${item.parent}, which is not seeded`);
      }
      const [row] = await tx
        .insert(schema.configOptions)
        .values({
          type,
          key: item.key,
          label: item.label,
          description: item.description,
          parentId,
          domain: item.domain ?? 'general',
          statusCategory: item.statusCategory,
          pausesSla: item.pausesSla ?? false,
          level: item.level,
          color: item.color,
          icon: item.icon,
          sortOrder: order,
          isDefault: item.isDefault ?? false,
          isSystem: true,
          appliesTo: item.appliesTo ?? [],
          metadata: item.metadata ?? {},
        })
        .onConflictDoNothing()
        .returning({ id: schema.configOptions.id });
      const id = row?.id ?? (await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, item.key))))[0]?.id;
      if (id) idByTypeKey.set(`${type}:${item.key}`, id);
    }
  }
}

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  return row?.id ?? null;
}

async function seedPriorityMatrix(tx: Tx) {
  for (const [impact, urgency, priority] of PRIORITY_MATRIX) {
    const impactId = await optionId(tx, 'ticket_impact', impact);
    const urgencyId = await optionId(tx, 'ticket_urgency', urgency);
    const priorityId = await optionId(tx, 'ticket_priority', priority);
    if (impactId && urgencyId && priorityId) await tx.insert(schema.priorityMatrix).values({ impactId, urgencyId, priorityId }).onConflictDoNothing();
  }
}

/**
 * The thirteen default teams (options.ts `TEAM_SEEDS`): inserted if missing by key
 * and never updated, so a rename, a retype, a mailbox or a deactivation by an
 * administrator survives every start; a seeded team is deactivated, never
 * deleted (`iam/service.ts`), so nothing here resurrects one. The stamp
 * `team_names_v1` renames the three keys whose seed name changed, once, and only
 * while the row still carries the old seed name.
 */
export async function seedTeams(tx: Tx): Promise<{ inserted: string[]; total: number }> {
  const inserted: string[] = [];
  for (const { renamedFrom: _r, ...t } of TEAM_SEEDS) {
    const rows = await tx.insert(schema.teams).values(t).onConflictDoNothing().returning({ key: schema.teams.key });
    if (rows.length) inserted.push(t.key);
  }
  await once(tx, 'team_names_v1', async () => {
    const renamed: string[] = [];
    for (const t of TEAM_SEEDS) {
      if (!t.renamedFrom?.length) continue;
      const rows = await tx.update(schema.teams).set({ name: t.name, updatedAt: new Date() }).where(and(eq(schema.teams.key, t.key), inArray(schema.teams.name, t.renamedFrom))).returning({ key: schema.teams.key });
      if (rows.length) renamed.push(t.key);
    }
    return { renamed };
  });
  await seedTeamShifts(tx);
  logger.info({ teams: inserted }, `catalog defaults: ${TEAM_SEEDS.length} teams (${inserted.length} new)`);
  return { inserted, total: TEAM_SEEDS.length };
}

/** The shifts the operational teams start with (Asia/Kolkata): Day/Night on the 24x7 teams, three shifts on the Service Desk. */
export const TEAM_SHIFT_SEEDS: Record<string, { name: string; startTime: string; endTime: string }[]> = {
  service_desk: [{ name: 'Morning', startTime: '07:00', endTime: '15:00' }, { name: 'Afternoon', startTime: '15:00', endTime: '23:00' }, { name: 'Night', startTime: '23:00', endTime: '07:00' }],
  noc: [{ name: 'Day', startTime: '08:00', endTime: '20:00' }, { name: 'Night', startTime: '20:00', endTime: '08:00' }],
  soc: [{ name: 'Day', startTime: '08:00', endTime: '20:00' }, { name: 'Night', startTime: '20:00', endTime: '08:00' }],
  network: [{ name: 'Day', startTime: '08:00', endTime: '20:00' }, { name: 'Night', startTime: '20:00', endTime: '08:00' }],
  network_security: [{ name: 'Day', startTime: '08:00', endTime: '20:00' }, { name: 'Night', startTime: '20:00', endTime: '08:00' }],
  infra: [{ name: 'Day', startTime: '08:00', endTime: '20:00' }, { name: 'Night', startTime: '20:00', endTime: '08:00' }],
};

/** The stamp that records which teams have received their seed shifts (`detail.teams`); a team added by an upgrade is stamped when its shifts land. */
export const TEAM_SHIFTS_STAMP = 'team_shifts_v1';

/**
 * Day and night shifts for the operations teams, so the handover page works out
 * of the box. A team's shifts are inserted once: the stamp `team_shifts_v1`
 * lists the team keys already served, so a shift an administrator deleted never
 * returns and a re-timed or renamed one is never touched, while a team that a
 * later upgrade adds to `TEAM_SHIFT_SEEDS` still gets its shifts (and joins the
 * stamp). The insert itself is per (team, shift name) after `SELECT … LIMIT 1`,
 * so an installation that already had shifts before the stamp keeps its rows.
 */
async function seedTeamShifts(tx: Tx): Promise<{ stamped: string[] }> {
  const [stamp] = await tx.select({ detail: schema.seedStamps.detail }).from(schema.seedStamps).where(eq(schema.seedStamps.name, TEAM_SHIFTS_STAMP)).limit(1);
  const served = new Set(((stamp?.detail as { teams?: unknown } | null)?.teams as string[] | undefined) ?? []);
  const pending = Object.keys(TEAM_SHIFT_SEEDS).filter((k) => !served.has(k));
  if (!pending.length) return { stamped: [] };
  const teams = await tx.select({ id: schema.teams.id, key: schema.teams.key }).from(schema.teams).where(inArray(schema.teams.key, pending));
  const stamped: string[] = [];
  for (const t of teams) {
    const shifts = TEAM_SHIFT_SEEDS[t.key] ?? [];
    for (const [i, sh] of shifts.entries()) {
      const [existing] = await tx.select({ id: schema.teamShifts.id }).from(schema.teamShifts).where(and(eq(schema.teamShifts.teamId, t.id), eq(schema.teamShifts.name, sh.name))).limit(1);
      if (existing) continue;
      await tx.insert(schema.teamShifts).values({ teamId: t.id, ...sh, timezone: 'Asia/Kolkata', sortOrder: (i + 1) * 10 });
    }
    served.add(t.key);
    stamped.push(t.key);
  }
  if (!stamped.length) return { stamped };
  const detail = { teams: [...served].sort() };
  await tx.insert(schema.seedStamps).values({ name: TEAM_SHIFTS_STAMP, detail }).onConflictDoUpdate({ target: schema.seedStamps.name, set: { detail } });
  logger.info({ stamp: TEAM_SHIFTS_STAMP, teams: stamped }, 'seed upgrade applied');
  return { stamped };
}

async function seedCiTypes(tx: Tx) {
  let order = 0;
  for (const t of CI_TYPE_SEEDS) {
    order += 10;
    await tx.insert(schema.ciTypes).values({ key: t.key, name: t.name, icon: t.icon, color: t.color, attributeSchema: (t as { attributeSchema?: Record<string, unknown>[] }).attributeSchema ?? [], isSystem: true, sortOrder: order }).onConflictDoNothing();
  }
}

async function seedRelationshipTypes(tx: Tx) {
  for (const r of RELATIONSHIP_TYPE_SEEDS) {
    await tx.insert(schema.ciRelationshipTypes).values({ ...r, isSystem: true }).onConflictDoNothing();
    // Impact metadata introduced by an upgrade: fill it in for known keys still at the 'none' default, never overwrite an administrator's choice.
    if (r.impactDirection !== 'none') {
      await tx.update(schema.ciRelationshipTypes).set({ impactDirection: r.impactDirection }).where(and(eq(schema.ciRelationshipTypes.key, r.key), eq(schema.ciRelationshipTypes.impactDirection, 'none')));
    }
  }
}

async function seedKbCategories(tx: Tx) {
  let order = 0;
  for (const c of KB_CATEGORY_SEEDS) {
    order += 10;
    await tx.insert(schema.kbCategories).values({ ...c, sortOrder: order }).onConflictDoNothing();
  }
}

async function seedNotificationTemplates(tx: Tx) {
  for (const t of NOTIFICATION_TEMPLATE_SEEDS_ALL) await tx.insert(schema.notificationTemplates).values({ ...t, isSystem: true }).onConflictDoNothing();
}

/** One row per notification category with the seed defaults and locks; an administrator's later edits survive restarts (insert only). */
async function seedNotificationCategories(tx: Tx) {
  for (const [i, def] of NOTIFICATION_CATEGORIES.entries()) {
    await tx.insert(schema.notificationCategories).values({ key: def.key, ...def.seed, sortOrder: (i + 1) * 10, isSystem: true }).onConflictDoNothing();
  }
}

async function seedNotificationRules(tx: Tx) {
  const [existing] = await tx.select({ id: schema.notificationRules.id }).from(schema.notificationRules).limit(1);
  if (existing) return;
  await tx.insert(schema.notificationRules).values(NOTIFICATION_RULE_SEEDS);
}

async function seedEscalationRules(tx: Tx) {
  const [existing] = await tx.select({ id: schema.escalationRules.id }).from(schema.escalationRules).limit(1);
  if (existing) return;
  await tx.insert(schema.escalationRules).values([
    { name: 'SLA warning: notify assignee and team', sortOrder: 10, conditions: { metric: 'any', thresholdPct: 75 }, actions: { notifyAssignee: true, notifyTeam: true } },
    { name: 'SLA breach: escalate to team manager', sortOrder: 20, conditions: { metric: 'any', onBreach: true }, actions: { notifyAssignee: true, notifyTeam: true, notifyManager: true, raiseEscalationLevel: true } },
    { name: 'P1 breach: notify management', sortOrder: 30, conditions: { metric: 'resolution', onBreach: true, priorityKeys: ['p1'] }, actions: { notifyRoles: ['noc_manager', 'service_manager', 'management'], raiseEscalationLevel: true } },
  ]);
}

async function seedApprovalWorkflows(tx: Tx) {
  // Approver eligibility became a permission: the seeded description still carrying the administrator-only wording is reworded once (an edited one is left alone).
  await tx.update(schema.approvalWorkflows).set({ description: CUSTOMER_APPROVAL_DESCRIPTION }).where(and(eq(schema.approvalWorkflows.name, 'Customer approval'), eq(schema.approvalWorkflows.description, 'Approved by a customer administrator or escalation contact.')));
  const workflows = await seedApprovalWorkflowsByKey(tx);
  logger.info({ workflows: workflows.inserted }, `catalog defaults: ${workflows.total} approval workflows (${workflows.inserted.length} new)`);
}

/**
 * Change management defaults: the six risk questions and four standard change
 * templates a fresh installation starts with. Each table is filled only when it
 * is empty, so administrators' edits and deletions survive every restart.
 */
export async function seedChangeConfig(tx: Tx) {
  const [anyQuestion] = await tx.select({ id: schema.changeRiskQuestions.id }).from(schema.changeRiskQuestions).limit(1);
  if (!anyQuestion) {
    const questions = [
      { key: 'scope', question: 'How many users or sites are affected?', hint: 'Count the people who lose a service, not the devices', weight: 3, options: [{ key: 'single_user', label: 'A single user or device', score: 1 }, { key: 'one_site', label: 'One site or team', score: 3 }, { key: 'many_sites', label: 'Several sites', score: 4 }, { key: 'all', label: 'Every user of the customer', score: 5 }] },
      { key: 'service_impact', question: 'Will a business service be unavailable during the window?', hint: null, weight: 3, options: [{ key: 'none', label: 'No outage expected', score: 0 }, { key: 'degraded', label: 'Degraded for part of the window', score: 3 }, { key: 'outage', label: 'Full outage in the window', score: 5 }] },
      { key: 'dependencies', question: 'Does the change touch shared or critical infrastructure?', hint: null, weight: 3, options: [{ key: 'isolated', label: 'An isolated system', score: 0 }, { key: 'shared', label: 'A shared component (switch, hypervisor, firewall)', score: 3 }, { key: 'critical', label: 'The critical path (core switch, identity, storage)', score: 5 }] },
      { key: 'backout', question: 'How reliable is the backout plan?', hint: 'Under 15 minutes means the service is back before anyone notices', weight: 2, options: [{ key: 'tested', label: 'Tested and quick, under 15 minutes', score: 0 }, { key: 'documented', label: 'Documented but not rehearsed', score: 3 }, { key: 'none', label: 'No backout possible', score: 5 }] },
      { key: 'experience', question: 'Has this change been done before?', hint: null, weight: 2, options: [{ key: 'routine', label: 'Routinely, same procedure', score: 0 }, { key: 'similar', label: 'A similar change was done', score: 2 }, { key: 'first', label: 'First time', score: 5 }] },
      { key: 'timing', question: 'When is the window?', hint: null, weight: 1, options: [{ key: 'maintenance_window', label: 'The agreed maintenance window', score: 0 }, { key: 'off_hours', label: 'Outside business hours', score: 1 }, { key: 'business_hours', label: 'During business hours', score: 4 }] },
    ];
    await tx.insert(schema.changeRiskQuestions).values(questions.map((q, i) => ({ ...q, sortOrder: i, isActive: true }))).onConflictDoNothing();
  }
  // The four platform templates keep the table-empty guard, like the nine Workplace items of `seedCatalogItems`: they are not
  // system rows (their key stays editable, a delete leaves no tombstone), so they return only if an administrator empties the
  // whole table. The 107 candidates of the change activity master are keyed and tombstoned in `seed/catalog/templates.ts`.
  const [anyTemplate] = await tx.select({ id: schema.changeTemplates.id }).from(schema.changeTemplates).limit(1);
  if (!anyTemplate) {
    const riskId = await optionId(tx, 'change_risk', 'low');
    // The activity subs of the change classification (seed/catalog); a change raised from a template classifies under them.
    const firewall = await optionId(tx, 'ticket_category', 'network__firewall');
    const osAdministration = await optionId(tx, 'ticket_category', 'server__os_administration');
    const switchSub = await optionId(tx, 'ticket_category', 'network__switch');
    const webServer = await optionId(tx, 'ticket_category', 'server__web_server');
    const templates = [
      { key: 'fw_patch', name: 'Firewall firmware patch (maintenance release)', categoryId: firewall, downtimeExpectedMinutes: 15, titleTemplate: 'Firewall firmware patch', descriptionTemplate: 'Apply the vendor maintenance release to the HA firewall pair, node by node, in the agreed window.', justification: 'Vendor maintenance release; keeps the pair on a supported build.', implementationPlan: '1. Back up the configuration. 2. Upgrade the secondary node and verify HA sync. 3. Fail over and upgrade the primary. 4. Verify policies, VPN tunnels and logging.', testPlan: 'HA sync, VPN tunnel status, SSL-VPN login, IPS logs reaching the SIEM.', backoutPlan: 'Boot the previous firmware partition on each node and restore the saved configuration.', communicationPlan: 'Customer IT notified 48 hours ahead; ticket updates during the window.' },
      { key: 'server_patching', name: 'Monthly server patching', categoryId: osAdministration, downtimeExpectedMinutes: 30, titleTemplate: 'Monthly server patching', descriptionTemplate: "Install the month's operating-system patches on the covered servers and reboot in the agreed window.", justification: 'Monthly patch cycle agreed in the service description.', implementationPlan: '1. Snapshot or confirm last backup. 2. Install patches in the staging group, then production. 3. Reboot and confirm services.', testPlan: 'Service health checks and monitoring sensors green within 15 minutes of reboot.', backoutPlan: 'Uninstall the patch set or revert the snapshot.', communicationPlan: 'Standing maintenance window; no separate notice.' },
      { key: 'switch_port_change', name: 'Switch port or VLAN change', categoryId: switchSub, downtimeExpectedMinutes: 0, titleTemplate: 'Switch port change', descriptionTemplate: 'Move or reconfigure access ports and VLAN assignments on a distribution or access switch.', justification: 'Standard move/add/change on the access layer.', implementationPlan: '1. Record the current port configuration. 2. Apply the new VLAN or port settings. 3. Verify link and connectivity with the requester.', testPlan: 'Link up, correct VLAN, requester confirms access.', backoutPlan: 'Re-apply the recorded configuration.', communicationPlan: 'Requester informed on completion.' },
      { key: 'cert_renewal', name: 'TLS certificate renewal', categoryId: webServer, downtimeExpectedMinutes: 0, titleTemplate: 'TLS certificate renewal', descriptionTemplate: 'Replace an expiring TLS certificate on a public service and restart the listener.', justification: 'Certificate expiry; avoids a browser warning or a failed integration.', implementationPlan: '1. Obtain the renewed certificate and key. 2. Install and bind. 3. Restart the listener.', testPlan: 'External check: chain valid, expiry date updated, no warnings.', backoutPlan: 'Re-bind the previous certificate (kept until the next renewal).', communicationPlan: 'None unless a restart is customer-visible.' },
    ];
    await tx.insert(schema.changeTemplates).values(templates.map((t) => ({ ...t, description: t.descriptionTemplate, changeType: 'standard', riskId, skipApproval: true, customerIds: [], isActive: true }))).onConflictDoNothing();
  }
}

/** The stamp of the nine workplace items' team backfill: an upgraded installation sets the Service Desk where the team is still empty, once. */
export const CATALOG_ITEMS_TEAM_STAMP = 'catalog_items_team_v1';

/**
 * The nine platform workplace items shipped without a fulfilment team before commit 6; an active item needs one
 * (`enforcement.catalog_item_team_required`), so a `SEED_DEMO_DATA=false` installation would read nine under
 * `catalog_items_without_team` and the first edit of a workplace item would be refused. Sets the Service Desk on the
 * nine where the team is still null, once (stamped); an administrator's own team on any of them survives.
 */
export async function applyCatalogItemsTeamUpgrade(tx: Tx) {
  return once(tx, CATALOG_ITEMS_TEAM_STAMP, async () => {
    const [desk] = await tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.key, 'service_desk')).limit(1);
    if (!desk) return { updated: 0, reason: 'no service_desk team' };
    const rows = await tx
      .update(schema.catalogItems)
      .set({ teamId: desk.id, updatedAt: new Date() })
      .where(and(inArray(schema.catalogItems.key, WORKPLACE_ITEM_KEYS), sql`${schema.catalogItems.teamId} is null`))
      .returning({ key: schema.catalogItems.key });
    return { updated: rows.length, keys: rows.map((r) => r.key) };
  });
}

async function seedCatalogItems(tx: Tx) {
  const [existing] = await tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).limit(1);
  if (existing) return;
  const [customerApproval] = await tx.select().from(schema.approvalWorkflows).where(eq(schema.approvalWorkflows.name, 'Customer approval'));
  // The nine platform workplace requests group under End User Computing › Workplace (a platform sub of the incident root, options.ts).
  const workplace = await optionId(tx, 'ticket_category', 'end_user_computing__workplace');
  if (!workplace) throw new Error('default seed: the platform sub end_user_computing__workplace is not seeded');
  const p3 = await optionId(tx, 'ticket_priority', 'p3');
  const p4 = await optionId(tx, 'ticket_priority', 'p4');
  // Every workplace request is fulfilled by the Service Desk until an administrator routes it elsewhere (an active item needs a team).
  const [desk] = await tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.key, 'service_desk')).limit(1);
  const teamId = desk?.id ?? null;
  const items = [
    { key: 'access_request', name: 'Access Request', description: 'Request access to a system, share or application.', icon: 'key', ticketCategoryId: workplace, defaultPriorityId: p3, approvalWorkflowId: customerApproval?.id, formSchema: [{ key: 'system', label: 'System / Application', type: 'text', required: true }, { key: 'accessLevel', label: 'Access level', type: 'select', required: true, options: ['read', 'write', 'admin'] }, { key: 'justification', label: 'Business justification', type: 'textarea', required: true }] },
    { key: 'new_user', name: 'New User Onboarding', description: 'Create accounts and provision a device for a new joiner.', icon: 'user-plus', ticketCategoryId: workplace, defaultPriorityId: p3, approvalWorkflowId: customerApproval?.id, formSchema: [{ key: 'fullName', label: 'Full name', type: 'text', required: true }, { key: 'department', label: 'Department', type: 'text', required: true }, { key: 'startDate', label: 'Start date', type: 'date', required: true }, { key: 'needsLaptop', label: 'Laptop required', type: 'boolean' }] },
    { key: 'software_install', name: 'Software Installation', description: 'Install or upgrade software on a device.', icon: 'package', ticketCategoryId: workplace, defaultPriorityId: p4, formSchema: [{ key: 'software', label: 'Software', type: 'text', required: true }, { key: 'device', label: 'Device / hostname', type: 'text', required: true }, { key: 'licenseAvailable', label: 'License available', type: 'boolean' }] },
    { key: 'config_change', name: 'Configuration Request', description: 'Request a configuration change (firewall rule, VLAN, DNS...).', icon: 'settings', ticketCategoryId: workplace, defaultPriorityId: p3, approvalWorkflowId: customerApproval?.id, formSchema: [{ key: 'system', label: 'System', type: 'text', required: true }, { key: 'change', label: 'Requested change', type: 'textarea', required: true }, { key: 'window', label: 'Preferred window', type: 'text' }] },
    { key: 'backup_restore', name: 'Backup Restore', description: 'Restore files, mailboxes or systems from backup.', icon: 'archive-restore', ticketCategoryId: workplace, defaultPriorityId: p3, formSchema: [{ key: 'what', label: 'What to restore', type: 'textarea', required: true }, { key: 'pointInTime', label: 'Restore point (date/time)', type: 'text', required: true }, { key: 'target', label: 'Restore to', type: 'text' }] },
    { key: 'new_device', name: 'New Device / Hardware', description: 'Provision a new server, network device or endpoint.', icon: 'monitor', ticketCategoryId: workplace, defaultPriorityId: p4, approvalWorkflowId: customerApproval?.id, formSchema: [{ key: 'deviceType', label: 'Device type', type: 'text', required: true }, { key: 'quantity', label: 'Quantity', type: 'number', required: true }, { key: 'site', label: 'Site', type: 'text' }] },
    { key: 'certificate_renewal', name: 'Certificate Renewal', description: 'Renew an SSL/TLS certificate.', icon: 'badge-check', ticketCategoryId: workplace, defaultPriorityId: p3, formSchema: [{ key: 'domain', label: 'Domain / service', type: 'text', required: true }, { key: 'expiry', label: 'Current expiry', type: 'date' }] },
    { key: 'report_request', name: 'Report Request', description: 'Request an ad-hoc operational or security report.', icon: 'file-text', ticketCategoryId: workplace, defaultPriorityId: p4, formSchema: [{ key: 'report', label: 'Report needed', type: 'textarea', required: true }, { key: 'period', label: 'Period', type: 'text' }] },
    { key: 'maintenance_request', name: 'Maintenance Request', description: 'Request a maintenance window or on-site maintenance.', icon: 'wrench', ticketCategoryId: workplace, defaultPriorityId: p4, formSchema: [{ key: 'scope', label: 'Maintenance scope', type: 'textarea', required: true }, { key: 'preferredDate', label: 'Preferred date', type: 'date' }] },
  ];
  let order = 0;
  for (const it of items) {
    order += 10;
    await tx.insert(schema.catalogItems).values({ ...it, teamId, sortOrder: order }).onConflictDoNothing();
  }
}

export async function seedSystemSettings(tx: Tx) {
  // Told apart before any row is written: a fresh database takes every shipped enforcement rule at its default, a populated one receives new rules relaxed.
  const [anyRow] = await tx.select({ key: schema.systemSettings.key }).from(schema.systemSettings).limit(1);
  const fresh = !anyRow;
  const defaults: Record<string, { value: unknown; description: string }> = {
    'platform.name': { value: 'Progression', description: 'Product name shown in the UI and emails' },
    'platform.logo_url': { value: '', description: 'Logo on report covers and headers: an https URL or an inline data:image URI; empty uses the bundled Progression wordmark' },
    'platform.brand_color': { value: '#292345', description: 'Hex colour for report headings, the cover title, Excel header rows and PDF section rules (the Progression navy by default)' },
    'platform.brand_accent': { value: '#ee3137', description: 'Hex accent for the cover stripe and section markers on reports (the Progression red by default); never used for text' },
    'tickets.auto_close_days': { value: 5, description: 'Days after resolution before a ticket is automatically closed' },
    'tickets.reopen_window_days': { value: 14, description: 'Days after closure a customer may reopen a ticket' },
    'tickets.fallback_team_key': { value: 'service_desk', description: 'Key of the team a new ticket lands on when no assignment rule, service default team or contract team applies (the Service Desk by default); empty leaves such tickets unassigned' },
    'tickets.fallback_ticket_types': { value: ['incident', 'request'], description: 'Ticket types the fallback team receives (incident, request, problem, change); the others stay unassigned when nothing routes them' },
    'tickets.request_routing': { value: 'item_team_first', description: 'How a request raised from a catalog item is routed: item_team_first (the item\'s fulfilment team, then the assignment rules for items without one) or rules_first (the assignment rules first, so a customer-scoped rule can beat the item\'s team, which applies only when no rule matches)' },
    'tickets.transition_rules': { value: 'strict', description: 'Which status moves the menu offers: strict (work moves forward through pending into an end state, nothing jumps back to New or from New to Closed), standard (any move among new, open, pending and resolved; closed and cancelled tickets come back to work through Reopen), loose (only Closed is final). Awaiting Approval is always reached through Request approval; what a ticket must carry before a move is a rule of its own under Enforcement' },
    'tickets.pending_reason_required': { value: 'always', description: 'When putting a ticket on hold needs a written reason: customer (only when the customer is the one waited on; the reason is the message they read), always, never. The party waited on is always recorded' },
    'tickets.cancel_comment_required': { value: true, description: 'Staff must give a reason to cancel a ticket (the closure code and the audit trail always record the cancellation)' },
    'pm.ticket_category_key': { value: 'preventive_maintenance', description: 'Key of the ticket category the field module classifies preventive-maintenance requests under (a category of the AMC & Field Service root by default)' },
    'tickets.reopen_comment_required': { value: true, description: 'Staff must give a reason to reopen a resolved, closed or cancelled ticket (the audit trail and the reopen count always record it; customers always say what is still wrong)' },
    'approvals.default_due_days': { value: 3, description: 'Days an approver is given to decide when the request names no due date (0 = due the same day)' },
    'approvals.reminder_hours': { value: 24, description: 'Hours an approval may wait before its approvers are reminded once by the hourly job (0 = never)' },
    'approvals.expiry_days': { value: 7, description: 'Days after the due date before an undecided approval expires under the expiry policy' },
    'approvals.expiry_policy': { value: 'return', description: 'What an expired approval does: return (the ticket goes back to the service desk with the clocks running), reject (the type\'s rejection path: a request ends as Rejected, a change follows approvals.rejected_change, an incident or problem returns to the engineer) or none (reminders only)' },
    'approvals.rejected_change': { value: 'return', description: 'What a rejected change becomes: return (back to Draft with the note posted, to be revised and resubmitted) or rejected (ends as Rejected)' },
    'approvals.rejection_note_required': { value: 'all', description: 'Who must give a note when rejecting an approval: none, portal (customer approvers: the note is the reply the requester reads), all (staff too)' },
    'approvals.customer_fallback_workflow_key': { value: 'service_manager_approval', description: 'Key of the approval workflow a customer-approval step falls back to when the requesting organisation has no portal user with the approval right (service_manager_approval by default; the timeline says so); empty leaves the request waiting on the organisation' },
    'dashboards.noc_team_types': { value: ['noc', 'infrastructure', 'network', 'cloud'], description: 'Team types the NOC dashboard, its team filter and its on-call panel cover, and the teams the NOC manager briefing reads when the manager belongs to none' },
    'dashboards.soc_team_types': { value: ['soc', 'security'], description: 'Team types the SOC dashboard\'s on-call panel covers, and the teams the SOC manager briefing reads when the manager belongs to none' },
    'boards.wip_default_limit': { value: 8, description: 'Open tickets per engineer before the task board marks them over the work-in-progress limit (0 = no indicator)' },
    'boards.card_limit': { value: 300, description: 'Most cards a task board loads at once (50 to 500); the most recently active tickets or tasks are shown first' },
    'boards.note_retention_days': { value: 30, description: 'Days a sticky note marked done stays on the board before the nightly purge removes it' },
    'contracts.expiry_notice_days': { value: [90, 60, 30, 7], description: 'Days before contract expiry at which notifications are sent' },
    'entitlements.default_warn_pct': { value: 80, description: 'Default consumption warning threshold' },
    'software.licence_notice_days': { value: [90, 30, 7], description: 'Days before a software licence ends at which notifications are sent' },
    'software.stale_install_days': { value: 45, description: 'Installations recorded by import or discovery and not seen again for this many days are flagged stale (manual records never go stale)' },
    'software.unused_seat_pct': { value: 80, description: 'A title whose installations use less than this percentage of its licensed seats is reported as under-deployed' },
    'software.import_creates_products': { value: true, description: 'A CSV import adds unknown publisher and product combinations to the software catalogue instead of rejecting the row' },
    'reports.builder.max_rows': { value: 10000, description: 'Most rows a custom report may return in a file or schedule run (1 to 50000; the preview is capped separately)' },
    'reports.builder.preview_rows': { value: 500, description: 'Rows shown in the report builder preview (50 to 5000)' },
    'reports.builder.statement_timeout_ms': { value: 20000, description: 'Database time limit for one custom report query in milliseconds (1000 to 120000); a slower query fails with a clear message' },
    'reports.confidentiality_line': { value: 'Confidential: prepared for {customer} by {platform}. Not for onward distribution.', description: 'Footer line on every page of HTML and PDF reports; {customer} and {platform} are replaced (a report without a customer prints "{platform} internal")' },
    'reports.narrative': { value: true, description: 'Let the assistant rephrase the insights and next steps of HTML and PDF reports when a provider is configured (the figures always come from the rules)' },
    'reports.print_rows': { value: 50, description: 'Rows printed per table in PDF documents of review packs (10-500); the Excel workbook always holds every row' },
    'portal.allow_self_registration': { value: false, description: 'Allow customer contacts to self-register in the portal' },
    // The portal issue form (Report an issue): what the requester must give before the ticket is accepted; the API refuses the same things the form marks required.
    'portal.issue_form.area_required': { value: true, description: 'Report an issue: the requester must say what it is about (an area of the classification tree, or Something else for the desk to classify)' },
    'portal.issue_form.category_required': { value: false, description: 'Report an issue: the requester must also pick the category under the area (off: Not sure stores the area alone and triage proposes the category)' },
    'portal.issue_form.details_required': { value: true, description: 'Report an issue: the requester must describe what happened (what they see, since when, what they tried)' },
    'portal.issue_form.details_min_chars': { value: 10, description: 'Report an issue: the fewest characters the description must have when it is required (0 to 1000)' },
    'portal.issue_form.impact_urgency_required': { value: true, description: 'Report an issue: who is affected and how urgent it is are both required, so the priority comes from the matrix instead of the default' },
    'portal.issue_form.site_required': { value: 'multi', description: 'When the portal requires a site on a new ticket (issue and request): multi (only when the organisation has more than one active site), always, never' },
    'portal.issue_form.device_required': { value: false, description: 'Report an issue: the requester must name the affected device or system from the inventory' },
    'portal.issue_form.ask_affected_users': { value: true, description: 'Report an issue: ask how many people are affected when the impact is wider than one person (stored on the ticket as a custom field)' },
    'portal.issue_form.ask_contact_phone': { value: true, description: 'Report an issue: ask for the best number to call, prefilled from the profile (stored on the ticket as a custom field)' },
    'portal.issue_form.show_out_of_scope': { value: true, description: 'Report an issue: areas and categories a contract excludes stay in the list with a "not covered by your contract" note (off: they are hidden)' },
    'portal.show_assigned_team': { value: true, description: 'Customers see the name of the team handling their ticket (on the ticket, the confirmation and the e-mail); off, the service name stands in for providers that keep team names private' },
    'security.password_min_length': { value: 10, description: 'Minimum password length' },
    'security.lockout_attempts': { value: 5, description: 'Failed logins before temporary lockout' },
    'security.lockout_minutes': { value: 15, description: 'Lockout duration in minutes' },
    'audit.retention_months': { value: 36, description: 'Months to retain audit log partitions' },
    'events.retention_months': { value: 12, description: 'Months to retain integration event partitions' },
    'ai.assistant.enabled': { value: true, description: 'Kill switch for Grady: off stops every chat and AI feature at once' },
    'ai.disabled_features': { value: [], description: 'AI features switched off (assistant, summarize, classify, assign, similar, suggest_kb, resolution, draft, duplicates, change_impact, problem_clusters, triage, sentiment, recommendations, handover, briefing, kedb_draft, report_builder, whatsapp_assistant)' },
    'ai.autonomy': { value: 'confirm_all', description: 'confirm_all: every change waits for confirmation; auto_low: low-risk internal writes (work notes, watching, tasks, links) apply at once' },
    'ai.effort': { value: 'low', description: 'Reasoning effort for the assistant (low, medium, high) on models that support it' },
    'ai.daily_token_budget': { value: 250000, description: 'Tokens one person may spend on the assistant per day (0 = unlimited)' },
    'ai.turn_timeout_seconds': { value: 90, description: 'Wall-clock limit for one assistant reply including tool calls' },
    'ai.conversation_retention_days': { value: 90, description: 'Days to keep assistant conversations (0 = forever, minimum 7)' },
    'ai.briefing.max_per_day': { value: 3, description: 'How many times one person may generate or refresh their briefing on request per day (the scheduled morning one does not count)' },
    'ai.briefing.cooldown_minutes': { value: 15, description: 'Minutes after a briefing is generated during which "Brief me now" shows the stored one instead of calling the model again' },
    'ai.triage.auto_apply_confidence': { value: 85, description: 'Triage on arrival applies the category and the owner without a person at or above this confidence (50-100); below it they wait as proposals' },
    'ai.triage.storm_window_minutes': { value: 30, description: 'Similar tickets opened within this many minutes count towards an alert storm' },
    'ai.triage.storm_threshold': { value: 3, description: 'This many similar open tickets in the window (including the new one) is an alert storm' },
    'ai.triage.storm_auto_link': { value: true, description: 'Link a ticket raised by monitoring or the SIEM as a duplicate of the oldest open look-alike' },
    'changes.risk_thresholds': { value: { medium: 35, high: 65 }, description: 'Change risk questionnaire: scores (0-100) at or above these are medium and high' },
    'changes.reminder_hours': { value: 24, description: 'Remind the implementer and the requester this many hours before a scheduled change window opens' },
    'changes.conflict_warnings': { value: true, description: 'Record overlapping changes on shared systems and blackout windows as warnings on the change (never a block)' },
    'changes.block_blackout_scheduling': { value: true, description: 'A normal or standard change window that falls inside an active blackout window is refused (emergency changes pass when the window allows them); off, the clash is recorded as a warning only' },
    'changes.require_assessment_for_approval': { value: true, description: 'A change carries its risk assessment (the questionnaire\'s score and level) before approval is requested or it is put on a CAB agenda; off, an unassessed change may ask' },
    'changes.portal_horizon_days': { value: 60, description: 'How many days ahead the customer portal lists planned changes (the last 30 days of completed ones are always shown)' },
    'known_errors.notify_customers': { value: true, description: "Notify the customer's portal users (in-app, email, WhatsApp when opted in) when a known error is published to the portal" },
    'known_errors.suggest_limit': { value: 5, description: 'How many matching known errors to suggest while an incident is raised or triaged (1-10)' },
    'known_errors.resolve_on_fix': { value: true, description: 'Mark a known error resolved automatically when its permanent-fix change is implemented' },
    'surveys.enabled': { value: true, description: 'Send a satisfaction survey to the requester when a ticket ends (per-customer and per-contract overrides under Administration → Satisfaction surveys)' },
    'surveys.send_on': { value: 'resolved', description: 'When the survey goes out: resolved (the customer can still reopen) or closed' },
    'surveys.resend_on_close': { value: true, description: 'Send the invitation once more when the ticket closes and the survey is still unanswered' },
    'surveys.sampling_pct': { value: 100, description: 'Share of eligible tickets that get a survey (0-100); a ticket is either always or never sampled' },
    'surveys.question': { value: 'How satisfied are you with how we handled this ticket?', description: 'The one question asked, shown in the email, WhatsApp, the portal and on the survey page' },
    'surveys.comment_prompt': { value: 'Anything we could have done better?', description: 'Prompt above the optional comment box' },
    'surveys.reminder_days': { value: 3, description: 'Days after the invitation before one reminder is sent (0 = no reminder)' },
    'surveys.expiry_days': { value: 14, description: 'Days the survey link stays valid' },
    'surveys.fatigue_days': { value: 7, description: 'Do not survey the same person twice within this many days (0 = always ask)' },
    'surveys.low_rating_threshold': { value: 2, description: 'Ratings at or below this alert the assignee, the team manager and the account manager (ticket.survey_low_rating)' },
    'surveys.satisfied_threshold': { value: 4, description: 'Ratings at or above this count as satisfied in the CSAT percentage' },
    'surveys.ticket_types': { value: ['incident', 'request'], description: 'Ticket types that get a survey' },
    'notifications.outbox_retention_days': { value: 90, description: 'Days to keep sent and failed outbox messages' },
    'whatsapp.enabled': { value: false, description: 'Send WhatsApp notifications to people who opted in' },
    'whatsapp.phone_number_id': { value: '', description: 'Meta WhatsApp Cloud API phone number id' },
    'whatsapp.business_account_id': { value: '', description: 'WhatsApp Business Account id (for reference)' },
    'whatsapp.access_token.secret': { value: '', description: 'Permanent system-user access token for the Cloud API' },
    'whatsapp.app.secret': { value: '', description: 'Meta app secret, used to verify delivery callbacks' },
    'whatsapp.verify_token.secret': { value: '', description: 'Verify token you enter when subscribing the webhook in Meta' },
    'whatsapp.api_version': { value: 'v21.0', description: 'Graph API version' },
    'whatsapp.default_country_code': { value: '91', description: 'Country code assumed for ten-digit numbers' },
    'whatsapp.webhook_url': { value: '', description: 'Webhook URL to register in Meta; blank derives it from APP_URL. Set a tunnel URL (for example ngrok) when the platform runs on localhost' },
    'whatsapp.templates': { value: { default: { name: 'progression_update', language: 'en', params: ['subject', 'text', 'link'] } }, description: 'Approved template per event group (default, ticket, sla, incident, page, handover, briefing); params in template order from subject, text, link, event' },
    'whatsapp.assistant.enabled': { value: false, description: 'Let people chat with Grady by messaging the business number from a verified mobile number; needs the app secret (inbound messages are verified) and the "Chat on WhatsApp" AI feature' },
    'whatsapp.assistant.audiences': { value: ['staff', 'customers'], description: 'Who may chat on WhatsApp: staff, customers (portal users), or both' },
    'whatsapp.assistant.daily_message_cap': { value: 100, description: 'Messages one person may send to the assistant per day (UTC); the AI token budget applies as well' },
    'whatsapp.assistant.thread_idle_hours': { value: 24, description: 'A WhatsApp conversation continues the same thread until it has been quiet for this long; then a fresh one starts' },
    'whatsapp.assistant.greeting': { value: 'Hi {{name}}, this is Grady from {{platform}}. Ask me about tickets, services, visits and approvals; when I propose a change, reply YES to go ahead or NO to drop it.', description: 'Sent once, before the first reply to a person' },
    'whatsapp.assistant.unlinked_reply': { value: 'This number is not linked to a {{platform}} account. Sign in, open Profile & preferences and link your WhatsApp number to chat here.', description: 'What an unknown or unverified number receives (at most once an hour)' },
    'whatsapp.display_number': { value: '', description: 'The business WhatsApp number people message, as shown on the profile page (for example +91 11 4000 0000)' },
  };
  for (const [key, def] of Object.entries(defaults)) {
    await tx.insert(schema.systemSettings).values({ key, value: def.value as never, description: def.description }).onConflictDoNothing();
  }
  await seedEnforcementSettings(tx, fresh);
  await tx.execute(sql`SELECT 1`);
}

/**
 * The seed's one door for the enforcement registry rows (`enforcement.*`): every
 * rule whose commit has shipped (`enforcedIn <= ENFORCEMENT_SHIPPED_THROUGH`) is
 * inserted where it has no row, at its default on a fresh database and at its
 * relaxed value on a populated one, always with the registry description. An
 * upgraded installation therefore turns nothing on by itself: Administration →
 * Overview counts the relaxed rules and "Use the shipped defaults" is the door.
 * A row that exists is never touched; a second run inserts nothing. The flipped
 * lifecycle keys stay in the defaults map above (insert-if-missing: their rows
 * already exist on an upgraded installation). Later commits add nothing here:
 * their rules arrive the same way once `ENFORCEMENT_SHIPPED_THROUGH` moves.
 */
export async function seedEnforcementSettings(tx: Tx, fresh?: boolean) {
  if (fresh === undefined) {
    const [anyRow] = await tx.select({ key: schema.systemSettings.key }).from(schema.systemSettings).limit(1);
    fresh = !anyRow;
  }
  const rules = shippedEnforcementRules();
  const existing = new Set((await tx.select({ key: schema.systemSettings.key }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, rules.map((r) => r.key)))).map((r) => r.key));
  let inserted = 0;
  for (const rule of rules) {
    if (existing.has(rule.key)) continue;
    const value = fresh ? rule.default : rule.relaxed;
    await tx.insert(schema.systemSettings).values({ key: rule.key, value: (Array.isArray(value) ? [...value] : value) as never, description: rule.description }).onConflictDoNothing();
    inserted++;
  }
  if (inserted) logger.info({ inserted, fresh, through: ENFORCEMENT_SHIPPED_THROUGH }, `enforcement rules: ${rules.length} shipped (${inserted} new, ${fresh ? 'at their defaults' : 'relaxed: an upgraded installation turns nothing on by itself'})`);
  return { total: rules.length, inserted, fresh };
}

export async function seedAdmin(tx: Tx, admin: { email: string; name: string; passwordHash: string }) {
  const [existing] = await tx.select({ id: schema.users.id }).from(schema.users).limit(1);
  if (existing) return false;
  const [user] = await tx.insert(schema.users).values({ email: admin.email.toLowerCase(), name: admin.name, passwordHash: admin.passwordHash, userType: 'msp', status: 'active', timezone: 'Asia/Kolkata', passwordChangedAt: new Date() }).returning();
  const [adminRole] = await tx.select().from(schema.roles).where(eq(schema.roles.key, 'admin'));
  await tx.insert(schema.userRoles).values({ userId: user.id, roleId: adminRole.id });
  logger.info({ email: admin.email }, 'initial administrator created');
  return true;
}
