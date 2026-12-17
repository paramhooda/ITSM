import { normalizePhone } from '@/lib/channels';
import { eq, and, inArray, sql, ilike, or, desc, asc, isNull, getTableColumns } from 'drizzle-orm';
import { ALL_PERMISSIONS, ALL_NAV_AREAS, PERMISSION_MODULES, PERMISSIONS, type Permission } from '@itsm/shared';
import type { Ctx } from '@/core/context';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { schema, type Tx } from '@/db/client';
import { TEAM_SEEDS } from '@/seed/options';
import { NotFoundError, ValidationError, ConflictError, ForbiddenError } from '@/core/errors';
import { loadEnforcement, refuseMissing, type Enforcement } from '@/modules/config/enforcement';
import { hashPassword, randomToken, sha256 } from '@/lib/crypto';
import { invalidatePrincipal } from '@/core/principal';
import { diffChanges } from '@/core/audit';
import { queueNotification } from '@/modules/notifications/dispatch';
import { onPhoneChanged, actorOf as auditActorOf } from '@/modules/notifications/phone';
import { config } from '@/config';
import type { Pagination } from '@/core/pagination';
import { slaPredicates } from '@/modules/sla/predicates';

/** The team and engineer load counts use the shared SLA vocabulary (rows aliased `t`). */
const TICKET_BREACHED = slaPredicates(sql`t.id`).breached;

// ---------------------------------------------------------------- users

export interface UserFilters extends Pagination {
  q?: string;
  userType?: 'msp' | 'customer';
  customerId?: string;
  status?: string;
  teamId?: string;
  /** One role key, or a comma list of them (any of). */
  roleKey?: string;
  /** Users holding no role / staff in no team (the doors of Administration → Overview). */
  withoutRole?: boolean;
  withoutTeam?: boolean;
  sort?: string;
  order?: 'asc' | 'desc';
}

const userColumns = {
  id: schema.users.id,
  email: schema.users.email,
  name: schema.users.name,
  phone: schema.users.phone,
  title: schema.users.title,
  userType: schema.users.userType,
  status: schema.users.status,
  customerId: schema.users.customerId,
  timezone: schema.users.timezone,
  lastLoginAt: schema.users.lastLoginAt,
  createdAt: schema.users.createdAt,
  updatedAt: schema.users.updatedAt,
  mfaEnabled: schema.users.mfaEnabled,
  authProvider: schema.users.authProvider,
  whatsappOptIn: schema.users.whatsappOptIn,
  whatsappVerifiedAt: schema.users.whatsappVerifiedAt,
  /** The person switched "chat with Grady on WhatsApp" on (users.preferences.whatsapp.assistant); a boolean so the list never returns anybody's preferences. */
  assistantOn: sql<boolean>`coalesce(${schema.users.preferences}->'whatsapp'->'assistant' = 'true'::jsonb, false)`,
};

export async function listUsers(ctx: Ctx, f: UserFilters) {
  const conds = [];
  if (f.q) conds.push(or(ilike(schema.users.name, `%${f.q}%`), ilike(schema.users.email, `%${f.q}%`)));
  if (f.userType) conds.push(eq(schema.users.userType, f.userType));
  if (f.customerId) conds.push(eq(schema.users.customerId, f.customerId));
  if (f.status) conds.push(eq(schema.users.status, f.status as 'active'));
  if (f.teamId) conds.push(inArray(schema.users.id, ctx.tx.select({ id: schema.teamMembers.userId }).from(schema.teamMembers).where(eq(schema.teamMembers.teamId, f.teamId))));
  if (f.roleKey) {
    const keys = f.roleKey.split(',').map((k) => k.trim()).filter(Boolean);
    conds.push(
      inArray(
        schema.users.id,
        ctx.tx.select({ id: schema.userRoles.userId }).from(schema.userRoles).innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId)).where(inArray(schema.roles.key, keys.length ? keys : [f.roleKey])),
      ),
    );
  }
  if (f.withoutRole) conds.push(sql`not exists (select 1 from ${schema.userRoles} ur where ur.user_id = ${schema.users.id})`);
  if (f.withoutTeam) conds.push(sql`not exists (select 1 from ${schema.teamMembers} tm where tm.user_id = ${schema.users.id})`);
  // Customer-scoped principals only see users of customers they can access.
  if (ctx.user.customerScope !== 'all') {
    conds.push(or(isNull(schema.users.customerId), inArray(schema.users.customerId, ctx.user.customerScope.length ? ctx.user.customerScope : ['00000000-0000-0000-0000-000000000000'])));
  }
  const where = conds.length ? and(...conds) : undefined;
  const sortCol = (f.sort && (userColumns as unknown as Record<string, AnyPgColumn>)[f.sort]) || schema.users.name;
  const [{ count }] = await ctx.tx.select({ count: sql<number>`count(*)::int` }).from(schema.users).where(where);
  const items = await ctx.tx
    .select({ ...userColumns, customerName: schema.customers.name })
    .from(schema.users)
    .leftJoin(schema.customers, eq(schema.customers.id, schema.users.customerId))
    .where(where)
    .orderBy(f.order === 'desc' ? desc(sortCol) : asc(sortCol))
    .limit(f.pageSize)
    .offset((f.page - 1) * f.pageSize);
  const ids = items.map((u) => u.id);
  const roleRows = ids.length
    ? await ctx.tx
        .select({ userId: schema.userRoles.userId, roleId: schema.roles.id, key: schema.roles.key, name: schema.roles.name, customerId: schema.userRoles.customerId })
        .from(schema.userRoles)
        .innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId))
        .where(inArray(schema.userRoles.userId, ids))
    : [];
  const teamRows = ids.length
    ? await ctx.tx
        .select({ userId: schema.teamMembers.userId, id: schema.teams.id, key: schema.teams.key, name: schema.teams.name, isLead: schema.teamMembers.isLead })
        .from(schema.teamMembers)
        .innerJoin(schema.teams, eq(schema.teams.id, schema.teamMembers.teamId))
        .where(inArray(schema.teamMembers.userId, ids))
    : [];
  return {
    items: items.map((u) => ({
      ...u,
      roles: roleRows.filter((r) => r.userId === u.id).map(({ userId: _u, ...r }) => r),
      teams: teamRows.filter((t) => t.userId === u.id).map(({ userId: _u, ...t }) => t),
    })),
    total: count,
    page: f.page,
    pageSize: f.pageSize,
  };
}

export async function getUser(ctx: Ctx, id: string) {
  const [u] = await ctx.tx.select({ ...userColumns, preferences: schema.users.preferences, customerName: schema.customers.name }).from(schema.users).leftJoin(schema.customers, eq(schema.customers.id, schema.users.customerId)).where(eq(schema.users.id, id)).limit(1);
  if (!u) throw new NotFoundError('User');
  if (u.customerId) ctx.requireCustomer(u.customerId);
  const roles = await ctx.tx
    .select({ roleId: schema.roles.id, key: schema.roles.key, name: schema.roles.name, customerId: schema.userRoles.customerId })
    .from(schema.userRoles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId))
    .where(eq(schema.userRoles.userId, id));
  const teams = await ctx.tx
    .select({ id: schema.teams.id, key: schema.teams.key, name: schema.teams.name, isLead: schema.teamMembers.isLead })
    .from(schema.teamMembers)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.teamMembers.teamId))
    .where(eq(schema.teamMembers.userId, id));
  const customerAccess = await ctx.tx
    .select({ customerId: schema.userCustomerAccess.customerId, customerName: schema.customers.name })
    .from(schema.userCustomerAccess)
    .innerJoin(schema.customers, eq(schema.customers.id, schema.userCustomerAccess.customerId))
    .where(eq(schema.userCustomerAccess.userId, id));
  return { ...u, roles, teams, customerAccess };
}

export interface CreateUserInput {
  email: string;
  name: string;
  phone?: string;
  title?: string;
  userType: 'msp' | 'customer';
  customerId?: string | null;
  timezone?: string;
  password?: string;
  roleIds?: { roleId: string; customerId?: string | null }[];
  teamIds?: string[];
  customerAccess?: string[];
  sendWelcome?: boolean;
  /** Initial `users.preferences` (the stepper marks `welcomePending`; the deferral below sets it itself for a customer not yet live). */
  preferences?: Record<string, unknown>;
}

/** The flag under which a portal user's welcome waits for the organisation's go-live (`users.preferences.welcomePending`). */
export const WELCOME_PENDING = 'welcomePending';

/**
 * Whether a customer organisation is live (set up or skipped, and not parked as a prospect); a staff user has no
 * organisation and is always "live". The welcome mail of a portal user is deferred while this is false, whichever door
 * created the user, so nobody receives a password to a portal that refuses them.
 */
export async function customerIsLive(tx: Tx, customerId: string | null | undefined): Promise<boolean> {
  if (!customerId) return true;
  const [row] = await tx
    .select({ completedAt: schema.customers.onboardingCompletedAt, statusKey: schema.configOptions.key })
    .from(schema.customers)
    .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.customers.statusId))
    .where(eq(schema.customers.id, customerId))
    .limit(1);
  if (!row) return true;
  return !!row.completedAt && row.statusKey !== 'prospect';
}

async function queueWelcome(tx: Tx, user: { id: string; email: string; name: string; customerId: string | null }, temporaryPassword: string | undefined) {
  await queueNotification(tx, {
    event: 'user.welcome',
    recipients: [{ email: user.email, userId: user.id, name: user.name }],
    data: { user: { name: user.name, email: user.email }, temporaryPassword, appUrl: config.APP_URL },
    customerId: user.customerId,
    channels: ['email'],
  });
}

export async function createUser(ctx: Ctx, input: CreateUserInput) {
  const email = input.email.trim().toLowerCase();
  if (input.userType === 'customer' && !input.customerId) throw new ValidationError('Customer users must belong to a customer');
  if (input.customerId) ctx.requireCustomer(input.customerId);
  const [exists] = await ctx.tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)).limit(1);
  if (exists) throw new ConflictError('A user with this email already exists');
  const temporaryPassword = input.password ?? `Tmp-${randomToken(9)}`;
  const customerId = input.userType === 'customer' ? input.customerId ?? null : null;
  // The welcome waits for go-live while the organisation is not live (the stepper's users, Administration → Users and the API alike); go-live sends it with a fresh temporary password.
  const deferWelcome = input.sendWelcome !== false && !(await customerIsLive(ctx.tx, customerId));
  const preferences = { ...(input.preferences ?? {}), ...(deferWelcome ? { [WELCOME_PENDING]: true } : {}) };
  const [user] = await ctx.tx
    .insert(schema.users)
    .values({
      email,
      name: input.name,
      phone: input.phone,
      title: input.title,
      userType: input.userType,
      customerId,
      timezone: input.timezone ?? 'Asia/Kolkata',
      passwordHash: await hashPassword(temporaryPassword),
      status: 'active',
      passwordChangedAt: input.password ? new Date() : null,
      preferences,
    })
    .returning();
  await setUserRoles(ctx, user.id, input.roleIds ?? [], { audit: false, enforce: false });
  if (input.teamIds?.length) await setUserTeams(ctx, user.id, input.teamIds, { audit: false, enforce: false });
  // 49, 56: a role, and a team for the staff roles that work from a queue; checked once the roles and teams are both written.
  await assertUserComplete(ctx.tx, user.id);
  if (input.customerAccess?.length) await setUserCustomerAccess(ctx, user.id, input.customerAccess, { audit: false });
  await ctx.audit({ entityType: 'user', entityId: user.id, entityLabel: user.email, action: 'create', customerId: user.customerId, metadata: { roles: input.roleIds, teams: input.teamIds, welcome: input.sendWelcome === false ? 'none' : deferWelcome ? 'deferred' : 'sent' } });
  if (input.sendWelcome !== false && !deferWelcome) await queueWelcome(ctx.tx, user, input.password ? undefined : temporaryPassword);
  return { user: await getUser(ctx, user.id), temporaryPassword: input.password || deferWelcome ? undefined : temporaryPassword, welcomeDeferred: deferWelcome };
}

/**
 * Sends the deferred welcome of one user now: a fresh temporary password (unless the user's password was set by someone), `user.welcome` queued, the pending flag
 * cleared. Called by the customer's go-live for every portal user whose welcome waited; idempotent on the flag (a user
 * who was already welcomed is not mailed again unless `force`).
 */
export async function sendWelcomeNow(ctx: Ctx, userId: string, opts: { force?: boolean } = {}) {
  const [user] = await ctx.tx.select({ id: schema.users.id, email: schema.users.email, name: schema.users.name, customerId: schema.users.customerId, status: schema.users.status, preferences: schema.users.preferences, passwordChangedAt: schema.users.passwordChangedAt }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user) throw new NotFoundError('User');
  if (user.customerId) ctx.requireCustomer(user.customerId);
  const pending = (user.preferences as Record<string, unknown>)[WELCOME_PENDING] === true;
  if (!pending && !opts.force) return { queued: false };
  if (user.status !== 'active') return { queued: false };
  // A password someone chose (given at creation, or set by the user while the welcome waited) is kept: the welcome then
  // carries no temporary password, as an immediate welcome to a user created with a password does. `force` re-issues one.
  const keepPassword = !!user.passwordChangedAt && !opts.force;
  const temporaryPassword = keepPassword ? undefined : `Tmp-${randomToken(9)}`;
  await ctx.tx
    .update(schema.users)
    .set({ ...(temporaryPassword ? { passwordHash: await hashPassword(temporaryPassword), passwordChangedAt: null, failedLoginCount: 0, lockedUntil: null } : {}), preferences: sql`${schema.users.preferences} - ${WELCOME_PENDING}`, updatedAt: new Date() })
    .where(eq(schema.users.id, userId));
  await queueWelcome(ctx.tx, user, temporaryPassword);
  invalidatePrincipal(userId);
  await ctx.audit({ entityType: 'user', entityId: userId, entityLabel: user.email, action: 'welcome.sent', customerId: user.customerId, metadata: { temporaryPassword: !!temporaryPassword } });
  return { queued: true };
}

export async function updateUser(ctx: Ctx, id: string, patch: Partial<Pick<CreateUserInput, 'name' | 'phone' | 'title' | 'timezone' | 'customerId'>> & { status?: 'active' | 'disabled'; whatsappOptIn?: boolean }) {
  const [before] = await ctx.tx.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
  if (!before) throw new NotFoundError('User');
  if (before.customerId) ctx.requireCustomer(before.customerId);
  if (id === ctx.user.id && patch.status === 'disabled') throw new ValidationError('You cannot disable your own account');
  const values: Partial<typeof schema.users.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) values.name = patch.name;
  if (patch.phone !== undefined) values.phone = patch.phone ? (normalizePhone(patch.phone) ?? patch.phone) : patch.phone;
  if (patch.whatsappOptIn !== undefined) {
    const phone = values.phone !== undefined ? values.phone : before.phone;
    if (patch.whatsappOptIn && !phone) throw new ValidationError('Add a mobile number before turning on WhatsApp notifications');
    values.whatsappOptIn = patch.whatsappOptIn;
    values.whatsappOptedInAt = patch.whatsappOptIn ? (before.whatsappOptIn ? before.whatsappOptedInAt : new Date()) : null;
  }
  if (patch.title !== undefined) values.title = patch.title;
  if (patch.timezone !== undefined) values.timezone = patch.timezone;
  if (patch.status !== undefined) values.status = patch.status;
  if (patch.customerId !== undefined && before.userType === 'customer') {
    ctx.requireCustomer(patch.customerId);
    values.customerId = patch.customerId;
  }
  const [after] = await ctx.tx.update(schema.users).set(values).where(eq(schema.users.id, id)).returning();
  if (patch.status === 'disabled') await ctx.tx.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.userId, id));
  // A changed number is no longer the verified one.
  if (values.phone !== undefined && normalizePhone(before.phone) !== normalizePhone(values.phone)) await onPhoneChanged(ctx.tx, id, before.phone, values.phone, auditActorOf(ctx));
  invalidatePrincipal(id);
  await ctx.audit({ entityType: 'user', entityId: id, entityLabel: after.email, action: 'update', customerId: after.customerId, changes: diffChanges(before as Record<string, unknown>, values as Record<string, unknown>) });
  return getUser(ctx, id);
}

export async function adminResetPassword(ctx: Ctx, id: string, password?: string) {
  const [user] = await ctx.tx.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
  if (!user) throw new NotFoundError('User');
  if (user.customerId) ctx.requireCustomer(user.customerId);
  const temporaryPassword = password ?? `Tmp-${randomToken(9)}`;
  await ctx.tx.update(schema.users).set({ passwordHash: await hashPassword(temporaryPassword), passwordChangedAt: password ? new Date() : null, failedLoginCount: 0, lockedUntil: null }).where(eq(schema.users.id, id));
  await ctx.tx.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.userId, id));
  invalidatePrincipal(id);
  await ctx.audit({ entityType: 'user', entityId: id, entityLabel: user.email, action: 'password.admin_reset', customerId: user.customerId });
  return { temporaryPassword: password ? undefined : temporaryPassword };
}

/**
 * The two completeness rules on a user, read from the rows as they stand after the write (`enforcement.user_role_required`,
 * `enforcement.msp_user_team_required` with the roles of `enforcement.msp_user_team_roles`): an active user holds a role;
 * an active staff member whose role is one that works from a queue (engineers, the service desk, NOC and SOC staff by
 * default) belongs to a team, while administrators, account managers, management and auditors never need one. Called by
 * `createUser` once, and by `setUserRoles` / `setUserTeams` on an edit.
 */
export async function assertUserComplete(tx: Tx, userId: string, enf?: Enforcement) {
  const [user] = await tx.select({ name: schema.users.name, status: schema.users.status, userType: schema.users.userType }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user || user.status !== 'active') return;
  const e = enf ?? (await loadEnforcement(tx));
  const roles = await tx.select({ key: schema.roles.key }).from(schema.userRoles).innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId)).where(eq(schema.userRoles.userId, userId));
  if (e['enforcement.user_role_required'] && !roles.length) refuseMissing('enforcement.user_role_required', ['roles'], { name: user.name });
  if (e['enforcement.msp_user_team_required'] && user.userType === 'msp' && roles.some((r) => (e['enforcement.msp_user_team_roles'] as readonly string[]).includes(r.key))) {
    const [member] = await tx.select({ teamId: schema.teamMembers.teamId }).from(schema.teamMembers).where(eq(schema.teamMembers.userId, userId)).limit(1);
    if (!member) refuseMissing('enforcement.msp_user_team_required', ['teams'], { name: user.name });
  }
}

/** `assertUserComplete` for each user who lost a membership, once per user, with the settings read once. */
async function assertRemovedMembersComplete(tx: Tx, userIds: string[]) {
  if (!userIds.length) return;
  const enf = await loadEnforcement(tx);
  for (const userId of new Set(userIds)) await assertUserComplete(tx, userId, enf);
}

/** `opts.teamIds` also replaces the user's teams before the completeness check, so a role and its team land in one write. */
export async function setUserRoles(ctx: Ctx, userId: string, assignments: { roleId: string; customerId?: string | null }[], opts: { audit?: boolean; enforce?: boolean; teamIds?: string[] } = { audit: true }) {
  const [user] = await ctx.tx.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user) throw new NotFoundError('User');
  const roleIds = [...new Set(assignments.map((a) => a.roleId))];
  const roles = roleIds.length ? await ctx.tx.select().from(schema.roles).where(inArray(schema.roles.id, roleIds)) : [];
  for (const a of assignments) {
    const role = roles.find((r) => r.id === a.roleId);
    if (!role) throw new ValidationError('Unknown role');
    if (role.userType !== user.userType) throw new ValidationError(`Role "${role.name}" cannot be assigned to ${user.userType} users`);
    if (user.userType === 'customer' && a.customerId && a.customerId !== user.customerId) throw new ValidationError('Customer users can only hold roles for their own organization');
    if (a.customerId) ctx.requireCustomer(a.customerId);
    // Only principals holding tenant:all may grant unscoped roles that include tenant:all.
    if (!a.customerId && !ctx.can('tenant:all')) {
      const perms = await ctx.tx.select().from(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, role.id));
      if (perms.some((p) => p.permission === 'tenant:all')) throw new ForbiddenError('You cannot grant MSP-wide visibility');
    }
  }
  const before = await ctx.tx.select().from(schema.userRoles).where(eq(schema.userRoles.userId, userId));
  await ctx.tx.delete(schema.userRoles).where(eq(schema.userRoles.userId, userId));
  if (assignments.length) {
    await ctx.tx
      .insert(schema.userRoles)
      .values(assignments.map((a) => ({ userId, roleId: a.roleId, customerId: user.userType === 'customer' ? user.customerId : a.customerId ?? null, createdBy: ctx.user.id })))
      .onConflictDoNothing();
  }
  if (opts.teamIds) await setUserTeams(ctx, userId, opts.teamIds, { audit: opts.audit, enforce: false });
  // 49, 56: an active user keeps a role; a staff role that works from a queue needs a team (the roles list of Settings).
  if (opts.enforce !== false) await assertUserComplete(ctx.tx, userId);
  invalidatePrincipal(userId);
  if (opts.audit !== false) {
    await ctx.audit({ entityType: 'user', entityId: userId, entityLabel: user.email, action: 'roles.update', customerId: user.customerId, changes: { roles: { old: before.map((b) => `${b.roleId}:${b.customerId ?? '*'}`), new: assignments.map((a) => `${a.roleId}:${a.customerId ?? '*'}`) } } });
  }
}

export async function setUserTeams(ctx: Ctx, userId: string, teamIds: string[], opts: { audit?: boolean; enforce?: boolean } = { audit: true }) {
  const before = await ctx.tx.select().from(schema.teamMembers).where(eq(schema.teamMembers.userId, userId));
  await ctx.tx.delete(schema.teamMembers).where(eq(schema.teamMembers.userId, userId));
  if (teamIds.length) await ctx.tx.insert(schema.teamMembers).values(teamIds.map((teamId) => ({ teamId, userId }))).onConflictDoNothing();
  // 56: emptying the teams of a staff member whose role works from a queue is refused.
  if (opts.enforce !== false && !teamIds.length) await assertUserComplete(ctx.tx, userId);
  invalidatePrincipal(userId);
  if (opts.audit !== false) await ctx.audit({ entityType: 'user', entityId: userId, action: 'teams.update', changes: { teams: { old: before.map((b) => b.teamId), new: teamIds } } });
}

export async function setUserCustomerAccess(ctx: Ctx, userId: string, customerIds: string[], opts = { audit: true }) {
  customerIds.forEach((c) => ctx.requireCustomer(c));
  const before = await ctx.tx.select().from(schema.userCustomerAccess).where(eq(schema.userCustomerAccess.userId, userId));
  await ctx.tx.delete(schema.userCustomerAccess).where(eq(schema.userCustomerAccess.userId, userId));
  if (customerIds.length) await ctx.tx.insert(schema.userCustomerAccess).values(customerIds.map((customerId) => ({ userId, customerId }))).onConflictDoNothing();
  invalidatePrincipal(userId);
  if (opts.audit) await ctx.audit({ entityType: 'user', entityId: userId, action: 'customer_access.update', changes: { customers: { old: before.map((b) => b.customerId), new: customerIds } } });
}

// ---------------------------------------------------------------- roles

/** Navigation areas must come from the shared catalogue; null means "everything the permissions allow". */
function validateAreas(areas: string[] | null | undefined) {
  if (!areas) return;
  const bad = areas.filter((a) => !(ALL_NAV_AREAS as string[]).includes(a));
  if (bad.length) throw new ValidationError(`Unknown navigation areas: ${bad.join(', ')}`);
}

export async function listRoles(ctx: Ctx) {
  const roles = await ctx.tx.select().from(schema.roles).orderBy(asc(schema.roles.userType), asc(schema.roles.name));
  const perms = await ctx.tx.select().from(schema.rolePermissions);
  const counts = await ctx.tx.select({ roleId: schema.userRoles.roleId, count: sql<number>`count(distinct ${schema.userRoles.userId})::int` }).from(schema.userRoles).groupBy(schema.userRoles.roleId);
  return roles.map((r) => ({ ...r, permissions: perms.filter((p) => p.roleId === r.id).map((p) => p.permission), userCount: counts.find((c) => c.roleId === r.id)?.count ?? 0 }));
}

export async function createRole(ctx: Ctx, input: { key: string; name: string; description?: string; userType: 'msp' | 'customer'; permissions: string[]; navAreas?: string[] | null }) {
  validatePermissions(input.permissions, input.userType);
  validateAreas(input.navAreas);
  const [role] = await ctx.tx.insert(schema.roles).values({ key: input.key, name: input.name, description: input.description, userType: input.userType, navAreas: input.navAreas ?? null }).returning();
  if (input.permissions.length) await ctx.tx.insert(schema.rolePermissions).values(input.permissions.map((permission) => ({ roleId: role.id, permission })));
  await ctx.audit({ entityType: 'role', entityId: role.id, entityLabel: role.name, action: 'create', metadata: { permissions: input.permissions } });
  return { ...role, permissions: input.permissions };
}

export async function updateRole(ctx: Ctx, id: string, patch: { name?: string; description?: string; permissions?: string[]; navAreas?: string[] | null }) {
  const [role] = await ctx.tx.select().from(schema.roles).where(eq(schema.roles.id, id)).limit(1);
  if (!role) throw new NotFoundError('Role');
  if (role.key === 'admin' && patch.permissions) throw new ValidationError('The Administrator role permissions cannot be modified');
  if (patch.navAreas !== undefined) validateAreas(patch.navAreas);
  if (patch.name || patch.description !== undefined || patch.navAreas !== undefined) await ctx.tx.update(schema.roles).set({ name: patch.name ?? role.name, description: patch.description ?? role.description, ...(patch.navAreas !== undefined ? { navAreas: patch.navAreas } : {}), updatedAt: new Date() }).where(eq(schema.roles.id, id));
  if (patch.navAreas !== undefined) invalidatePrincipal();
  let oldPerms: string[] | undefined;
  if (patch.permissions) {
    validatePermissions(patch.permissions, role.userType);
    oldPerms = (await ctx.tx.select().from(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, id))).map((p) => p.permission);
    await ctx.tx.delete(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, id));
    if (patch.permissions.length) await ctx.tx.insert(schema.rolePermissions).values(patch.permissions.map((permission) => ({ roleId: id, permission })));
    invalidatePrincipal();
  }
  await ctx.audit({ entityType: 'role', entityId: id, entityLabel: role.name, action: 'update', changes: { ...(patch.name ? { name: { old: role.name, new: patch.name } } : {}), ...(patch.permissions ? { permissions: { old: oldPerms, new: patch.permissions } } : {}) } });
  return (await listRoles(ctx)).find((r) => r.id === id);
}

export async function deleteRole(ctx: Ctx, id: string) {
  const [role] = await ctx.tx.select().from(schema.roles).where(eq(schema.roles.id, id)).limit(1);
  if (!role) throw new NotFoundError('Role');
  if (role.isSystem) throw new ValidationError('System roles cannot be deleted');
  await ctx.tx.delete(schema.roles).where(eq(schema.roles.id, id));
  invalidatePrincipal();
  await ctx.audit({ entityType: 'role', entityId: id, entityLabel: role.name, action: 'delete' });
}

function validatePermissions(perms: string[], userType: 'msp' | 'customer') {
  for (const p of perms) {
    if (!ALL_PERMISSIONS.includes(p as Permission)) throw new ValidationError(`Unknown permission: ${p}`);
    if (userType === 'customer' && !p.startsWith('portal:') && !p.startsWith('ai:')) throw new ValidationError(`Permission ${p} cannot be granted to customer roles`);
  }
}

export function permissionCatalog() {
  return Object.entries(PERMISSION_MODULES).map(([module, keys]) => ({ module, permissions: keys.map((key) => ({ key, description: PERMISSIONS[key] })) }));
}

// ---------------------------------------------------------------- teams

export interface TeamFilters {
  /** Teams with no manager (the door of Administration → Overview). */
  withoutManager?: boolean;
}

export async function listTeams(ctx: Ctx, f: TeamFilters = {}) {
  const teams = await ctx.tx
    .select({ ...getTableColumns(schema.teams), managerName: schema.users.name })
    .from(schema.teams)
    .leftJoin(schema.users, eq(schema.users.id, schema.teams.managerUserId))
    .where(f.withoutManager ? isNull(schema.teams.managerUserId) : undefined)
    .orderBy(asc(schema.teams.name));
  const members = await ctx.tx
    .select({ teamId: schema.teamMembers.teamId, userId: schema.users.id, name: schema.users.name, email: schema.users.email, isLead: schema.teamMembers.isLead, status: schema.users.status })
    .from(schema.teamMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.teamMembers.userId));
  // `isDefault`: a team the platform ships, which Delete deactivates (the Teams page words the confirmation by it).
  return teams.map((t) => ({ ...t, isDefault: isDefaultTeam(t.key), members: members.filter((m) => m.teamId === t.id).map(({ teamId: _t, ...m }) => m) }));
}

/**
 * A team has a manager (`enforcement.team_manager_required`): asked when a team is created and whenever the manager is
 * cleared, never on a rename or another edit, so a seeded team that shipped without one is exempt until somebody touches
 * its manager (Administration → Overview counts it meanwhile under `teams_without_manager`).
 */
async function assertTeamManager(tx: Tx, name: string) {
  const enf = await loadEnforcement(tx);
  if (enf['enforcement.team_manager_required']) refuseMissing('enforcement.team_manager_required', ['managerUserId'], { name });
}

export async function createTeam(ctx: Ctx, input: { key: string; name: string; description?: string; teamType?: string; email?: string; managerUserId?: string | null; escalationPolicyId?: string | null; isActive?: boolean }) {
  if (!input.managerUserId && input.isActive !== false) await assertTeamManager(ctx.tx, input.name);
  const [team] = await ctx.tx.insert(schema.teams).values(input).returning();
  await ctx.audit({ entityType: 'team', entityId: team.id, entityLabel: team.name, action: 'create' });
  return team;
}

export async function updateTeam(ctx: Ctx, id: string, patch: Partial<{ name: string; description: string | null; teamType: string; email: string | null; managerUserId: string | null; escalationPolicyId: string | null; isActive: boolean }>) {
  const [before] = await ctx.tx.select().from(schema.teams).where(eq(schema.teams.id, id)).limit(1);
  if (!before) throw new NotFoundError('Team');
  if (patch.managerUserId === null && (patch.isActive ?? before.isActive)) await assertTeamManager(ctx.tx, patch.name ?? before.name);
  const [after] = await ctx.tx.update(schema.teams).set({ ...patch, updatedAt: new Date() }).where(eq(schema.teams.id, id)).returning();
  await ctx.audit({ entityType: 'team', entityId: id, entityLabel: after.name, action: 'update', changes: diffChanges(before as Record<string, unknown>, patch as Record<string, unknown>) });
  return after;
}

export async function setTeamMembers(ctx: Ctx, teamId: string, members: { userId: string; isLead?: boolean }[]) {
  const [team] = await ctx.tx.select().from(schema.teams).where(eq(schema.teams.id, teamId)).limit(1);
  if (!team) throw new NotFoundError('Team');
  const before = await ctx.tx.select().from(schema.teamMembers).where(eq(schema.teamMembers.teamId, teamId));
  await ctx.tx.delete(schema.teamMembers).where(eq(schema.teamMembers.teamId, teamId));
  if (members.length) await ctx.tx.insert(schema.teamMembers).values(members.map((m) => ({ teamId, userId: m.userId, isLead: m.isLead ?? false }))).onConflictDoNothing();
  // 56: a member taken off the roster must not be left in no team while their role works from a queue; the first one is named.
  await assertRemovedMembersComplete(ctx.tx, before.map((b) => b.userId).filter((u) => !members.some((m) => m.userId === u)));
  for (const u of new Set([...before.map((b) => b.userId), ...members.map((m) => m.userId)])) invalidatePrincipal(u);
  await ctx.audit({ entityType: 'team', entityId: teamId, entityLabel: team.name, action: 'members.update', changes: { members: { old: before.map((b) => b.userId), new: members.map((m) => m.userId) } } });
}

/**
 * What still points at a team: the counts that turn a delete into a deactivation
 * (and the Teams page's explanation). Every table that carries a team id is
 * counted, the cascading ones first (`oncall_rotas`, `customer_teams`,
 * `shift_handovers` would vanish with the team) and then the `set null` ones
 * (CI ownership, ticket tasks, field visits, maintenance programmes, board notes),
 * plus the integrations whose rules name the team by key (no foreign key).
 */
export async function teamReferences(tx: Tx, team: { id: string; key: string }) {
  const n = sql<number>`count(*)::int`;
  const count = async (qb: Promise<{ n: number }[]>) => Number((await qb)[0]?.n ?? 0);
  const teamId = team.id;
  return {
    members: await count(tx.select({ n }).from(schema.teamMembers).where(eq(schema.teamMembers.teamId, teamId))),
    tickets: await count(tx.select({ n }).from(schema.tickets).where(eq(schema.tickets.assignedTeamId, teamId))),
    assignmentRules: await count(tx.select({ n }).from(schema.assignmentRules).where(eq(schema.assignmentRules.teamId, teamId))),
    catalogItems: await count(tx.select({ n }).from(schema.catalogItems).where(eq(schema.catalogItems.teamId, teamId))),
    services: await count(tx.select({ n }).from(schema.services).where(eq(schema.services.defaultTeamId, teamId))),
    contractServices: await count(tx.select({ n }).from(schema.contractServices).where(eq(schema.contractServices.teamId, teamId))),
    oncallRotas: await count(tx.select({ n }).from(schema.oncallRotas).where(eq(schema.oncallRotas.teamId, teamId))),
    customerTeams: await count(tx.select({ n }).from(schema.customerTeams).where(eq(schema.customerTeams.teamId, teamId))),
    shiftHandovers: await count(tx.select({ n }).from(schema.shiftHandovers).where(eq(schema.shiftHandovers.teamId, teamId))),
    ownedCis: await count(tx.select({ n }).from(schema.cis).where(eq(schema.cis.ownerTeamId, teamId))),
    ticketTasks: await count(tx.select({ n }).from(schema.ticketTasks).where(eq(schema.ticketTasks.teamId, teamId))),
    fieldVisits: await count(tx.select({ n }).from(schema.fieldVisits).where(eq(schema.fieldVisits.teamId, teamId))),
    pmPrograms: await count(tx.select({ n }).from(schema.pmPrograms).where(eq(schema.pmPrograms.assignedTeamId, teamId))),
    boardNotes: await count(tx.select({ n }).from(schema.boardNotes).where(eq(schema.boardNotes.teamId, teamId))),
    integrations: await count(tx.select({ n }).from(schema.integrations).where(sql`${schema.integrations.rules}->>'assignTeamKey' = ${team.key}`)),
  };
}

const REFERENCE_LABELS: Record<keyof Awaited<ReturnType<typeof teamReferences>>, string> = {
  members: 'member',
  tickets: 'ticket',
  assignmentRules: 'assignment rule',
  catalogItems: 'catalog item',
  services: 'service',
  contractServices: 'contract service',
  oncallRotas: 'on-call rota',
  customerTeams: 'customer assignment',
  shiftHandovers: 'shift handover',
  ownedCis: 'owned CI',
  ticketTasks: 'ticket task',
  fieldVisits: 'field visit',
  pmPrograms: 'maintenance programme',
  boardNotes: 'board note',
  integrations: 'integration',
};

/** Whether a team is one the platform ships (`TEAM_SEEDS`): it is deactivated rather than deleted, and the Teams page words the action accordingly. */
export const isDefaultTeam = (key: string) => TEAM_SEEDS.some((t) => t.key === key);

/**
 * Deletes a team nothing knows about. A seeded team (`TEAM_SEEDS`), or one that
 * any row still references (`teamReferences`: members, tickets, rules, catalog
 * items, services, contract services, rotas, customer assignments, handovers,
 * CIs, tasks, visits, maintenance programmes, board notes, integrations), is
 * deactivated instead and the response says so: a deleted default would
 * otherwise return on the next start with its members, shifts and rotas lost,
 * and `assignment_rules.team_id` has no foreign key to catch a dangling rule.
 * Mirrors system options, which deactivate rather than delete.
 */
export async function deleteTeam(ctx: Ctx, id: string): Promise<{ deactivated: boolean; reasons: string[] }> {
  const [team] = await ctx.tx.select().from(schema.teams).where(eq(schema.teams.id, id)).limit(1);
  if (!team) throw new NotFoundError('Team');
  const refs = await teamReferences(ctx.tx, team);
  const reasons: string[] = [];
  if (isDefaultTeam(team.key)) reasons.push('a default team of the platform');
  for (const [k, v] of Object.entries(refs) as [keyof typeof refs, number][]) if (v > 0) reasons.push(`${v} ${REFERENCE_LABELS[k]}${v === 1 ? '' : 's'}`);
  if (reasons.length) {
    if (team.isActive) await ctx.tx.update(schema.teams).set({ isActive: false, updatedAt: new Date() }).where(eq(schema.teams.id, id));
    for (const m of await ctx.tx.select({ userId: schema.teamMembers.userId }).from(schema.teamMembers).where(eq(schema.teamMembers.teamId, id))) invalidatePrincipal(m.userId);
    await ctx.audit({ entityType: 'team', entityId: id, entityLabel: team.name, action: 'deactivate', metadata: { reasons, ...refs } });
    return { deactivated: true, reasons };
  }
  await ctx.tx.delete(schema.teams).where(eq(schema.teams.id, id));
  await ctx.audit({ entityType: 'team', entityId: id, entityLabel: team.name, action: 'delete' });
  return { deactivated: false, reasons };
}

// ---------------------------------------------------------------- API keys

export async function listApiKeys(ctx: Ctx) {
  return ctx.tx
    .select({ id: schema.apiKeys.id, name: schema.apiKeys.name, keyPrefix: schema.apiKeys.keyPrefix, permissions: schema.apiKeys.permissions, customerId: schema.apiKeys.customerId, customerName: schema.customers.name, lastUsedAt: schema.apiKeys.lastUsedAt, expiresAt: schema.apiKeys.expiresAt, revokedAt: schema.apiKeys.revokedAt, createdAt: schema.apiKeys.createdAt })
    .from(schema.apiKeys)
    .leftJoin(schema.customers, eq(schema.customers.id, schema.apiKeys.customerId))
    .orderBy(desc(schema.apiKeys.createdAt));
}

export async function createApiKey(ctx: Ctx, input: { name: string; permissions: string[]; customerId?: string | null; expiresAt?: string | null }) {
  validatePermissions(input.permissions, 'msp');
  const raw = `itsm_${randomToken(32)}`;
  const [row] = await ctx.tx
    .insert(schema.apiKeys)
    .values({ name: input.name, keyPrefix: raw.slice(0, 12), keyHash: sha256(raw), permissions: input.permissions, customerId: input.customerId ?? null, createdBy: ctx.user.id, expiresAt: input.expiresAt ? new Date(input.expiresAt) : null })
    .returning();
  await ctx.audit({ entityType: 'api_key', entityId: row.id, entityLabel: row.name, action: 'create', metadata: { permissions: input.permissions } });
  return { id: row.id, name: row.name, key: raw, keyPrefix: row.keyPrefix };
}

export async function revokeApiKey(ctx: Ctx, id: string) {
  const [row] = await ctx.tx.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, id)).returning();
  if (!row) throw new NotFoundError('API key');
  await ctx.audit({ entityType: 'api_key', entityId: id, entityLabel: row.name, action: 'revoke' });
}

/** Lightweight directory for assignment pickers (any MSP user). */
export async function engineerDirectory(ctx: Ctx, q?: string) {
  const conds = [eq(schema.users.userType, 'msp'), eq(schema.users.status, 'active')];
  if (q) conds.push(or(ilike(schema.users.name, `%${q}%`), ilike(schema.users.email, `%${q}%`))!);
  const users = await ctx.tx.select({ id: schema.users.id, name: schema.users.name, email: schema.users.email, title: schema.users.title }).from(schema.users).where(and(...conds)).orderBy(asc(schema.users.name)).limit(500);
  const members = await ctx.tx.select({ userId: schema.teamMembers.userId, teamId: schema.teamMembers.teamId }).from(schema.teamMembers);
  return users.map((u) => ({ ...u, teamIds: members.filter((m) => m.userId === u.id).map((m) => m.teamId) }));
}

// ---------------------------------------------------------------- team directory

/**
 * Teams with their people and live workload, for the Teams page every staff
 * member can open. A person can belong to several teams; each appears under
 * each of them. Ticket counts respect the viewer's customer scope (RLS).
 */
export async function teamDirectory(ctx: Ctx) {
  const teams = await ctx.tx
    .select({ ...getTableColumns(schema.teams), managerName: schema.users.name, managerEmail: schema.users.email })
    .from(schema.teams)
    .leftJoin(schema.users, eq(schema.users.id, schema.teams.managerUserId))
    .where(eq(schema.teams.isActive, true))
    .orderBy(asc(schema.teams.name));
  const members = await ctx.tx
    .select({ teamId: schema.teamMembers.teamId, userId: schema.users.id, name: schema.users.name, email: schema.users.email, title: schema.users.title, phone: schema.users.phone, isLead: schema.teamMembers.isLead, status: schema.users.status, lastLoginAt: schema.users.lastLoginAt })
    .from(schema.teamMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.teamMembers.userId))
    .where(eq(schema.users.userType, 'msp'))
    .orderBy(desc(schema.teamMembers.isLead), asc(schema.users.name));
  const userIds = [...new Set(members.map((m) => m.userId))];
  const roleRows = userIds.length
    ? await ctx.tx
        .select({ userId: schema.userRoles.userId, roleName: schema.roles.name, roleKey: schema.roles.key })
        .from(schema.userRoles)
        .innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId))
        .where(inArray(schema.userRoles.userId, userIds))
    : [];
  const rolesByUser = new Map<string, { key: string; name: string }[]>();
  for (const r of roleRows) {
    const list = rolesByUser.get(r.userId) ?? [];
    if (!list.some((x) => x.key === r.roleKey)) list.push({ key: r.roleKey, name: r.roleName });
    rolesByUser.set(r.userId, list);
  }
  const teamLoad = (await ctx.tx.execute(sql`
    SELECT t.assigned_team_id AS team_id,
      count(*)::int AS open,
      count(*) FILTER (WHERE t.assignee_id IS NULL)::int AS unassigned,
      count(*) FILTER (WHERE ${TICKET_BREACHED})::int AS breached,
      count(*) FILTER (WHERE t.created_at >= current_date)::int AS opened_today
    FROM tickets t JOIN config_options st ON st.id = t.status_id
    WHERE t.assigned_team_id IS NOT NULL AND st.status_category IN ('new', 'open', 'pending')
    GROUP BY t.assigned_team_id`)).rows as { team_id: string; open: number; unassigned: number; breached: number; opened_today: number }[];
  const userLoad = userIds.length
    ? ((await ctx.tx.execute(sql`
        SELECT t.assignee_id AS user_id, count(*)::int AS open,
          count(*) FILTER (WHERE ${TICKET_BREACHED})::int AS breached
        FROM tickets t JOIN config_options st ON st.id = t.status_id
        WHERE t.assignee_id IS NOT NULL AND st.status_category IN ('new', 'open', 'pending')
        GROUP BY t.assignee_id`)).rows as { user_id: string; open: number; breached: number }[])
    : [];
  const loadByUser = new Map(userLoad.map((u) => [u.user_id, u]));
  const loadByTeam = new Map(teamLoad.map((t) => [t.team_id, t]));
  const teamsOfUser = new Map<string, string[]>();
  for (const m of members) teamsOfUser.set(m.userId, [...(teamsOfUser.get(m.userId) ?? []), m.teamId]);
  const out = teams.map((t) => {
    const load = loadByTeam.get(t.id);
    return {
      id: t.id,
      key: t.key,
      name: t.name,
      description: t.description,
      teamType: t.teamType,
      email: t.email,
      manager: t.managerUserId ? { id: t.managerUserId, name: t.managerName, email: t.managerEmail } : null,
      members: members
        .filter((m) => m.teamId === t.id)
        .map((m) => ({
          id: m.userId,
          name: m.name,
          email: m.email,
          title: m.title,
          phone: m.phone,
          status: m.status,
          isLead: m.isLead,
          lastLoginAt: m.lastLoginAt,
          roles: rolesByUser.get(m.userId) ?? [],
          otherTeamIds: (teamsOfUser.get(m.userId) ?? []).filter((id) => id !== t.id),
          openTickets: Number(loadByUser.get(m.userId)?.open ?? 0),
          breached: Number(loadByUser.get(m.userId)?.breached ?? 0),
        })),
      load: { open: Number(load?.open ?? 0), unassigned: Number(load?.unassigned ?? 0), breached: Number(load?.breached ?? 0), openedToday: Number(load?.opened_today ?? 0) },
    };
  });
  const people = userIds.length;
  const multiTeam = [...teamsOfUser.values()].filter((ids) => ids.length > 1).length;
  return { teams: out, totals: { teams: out.length, people, multiTeam, open: teamLoad.reduce((s, t) => s + Number(t.open), 0), unassigned: teamLoad.reduce((s, t) => s + Number(t.unassigned), 0), breached: teamLoad.reduce((s, t) => s + Number(t.breached), 0) } };
}
