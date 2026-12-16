import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { schema, type Tx } from '@/db/client';

/**
 * Who may approve for a customer organisation: one predicate for every reader
 * (the approvals planner's fallback, the customer's user list, the onboarding
 * strip of commit 7 and the Administration → Overview count). An approver is an
 * active customer user of the organisation holding `portal:approve` for it through
 * any role, scoped to the organisation or unscoped; the role's key is never read.
 */

/** The ids of the organisation's approvers. */
export async function customerApproverIds(tx: Tx, customerId: string): Promise<Set<string>> {
  const rows = await tx
    .selectDistinct({ id: schema.users.id })
    .from(schema.users)
    .innerJoin(schema.userRoles, eq(schema.userRoles.userId, schema.users.id))
    .innerJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.userRoles.roleId))
    .where(and(eq(schema.users.userType, 'customer'), eq(schema.users.customerId, customerId), eq(schema.users.status, 'active'), eq(schema.rolePermissions.permission, 'portal:approve'), or(isNull(schema.userRoles.customerId), eq(schema.userRoles.customerId, customerId))));
  return new Set(rows.map((r) => r.id));
}

/** Whether `userId` may approve for the organisation; without a user, whether anyone may. */
export async function canApproveFor(tx: Tx, customerId: string, userId?: string | null): Promise<boolean> {
  const ids = await customerApproverIds(tx, customerId);
  return userId ? ids.has(userId) : ids.size > 0;
}

/** The same predicate as a SQL condition on a customers row, for counts and list filters ("customers without an approver"). */
export const customerHasApproverSql = (customerIdCol: SQL | typeof schema.customers.id): SQL =>
  sql`exists (select 1 from ${schema.users} u join ${schema.userRoles} ur on ur.user_id = u.id join ${schema.rolePermissions} rp on rp.role_id = ur.role_id where u.user_type = 'customer' and u.customer_id = ${customerIdCol} and u.status = 'active' and rp.permission = 'portal:approve' and (ur.customer_id is null or ur.customer_id = ${customerIdCol}))`;
