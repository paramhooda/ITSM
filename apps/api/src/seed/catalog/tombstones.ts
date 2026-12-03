import { eq, like } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';

/**
 * Tombstones: when an administrator deletes a row whose key the seed knows (a
 * catalog item, a change template, a keyed configuration row), the service
 * writes `seed_stamps` `tombstone:<table>:<key>` and the keyed insert-if-missing
 * skips that key, so a deleted default never returns on the next start.
 * Re-creating the row by hand clears the tombstone (same key).
 */

const name = (table: string, key: string) => `tombstone:${table}:${key}`;

/** The seeded keys of `table` an administrator deleted; the seed skips them. */
export async function tombstonedKeys(tx: Tx, table: string): Promise<Set<string>> {
  const prefix = `tombstone:${table}:`;
  const rows = await tx.select({ name: schema.seedStamps.name }).from(schema.seedStamps).where(like(schema.seedStamps.name, `${prefix}%`));
  return new Set(rows.map((r) => r.name.slice(prefix.length)));
}

export async function isTombstoned(tx: Tx, table: string, key: string): Promise<boolean> {
  const [row] = await tx.select({ name: schema.seedStamps.name }).from(schema.seedStamps).where(eq(schema.seedStamps.name, name(table, key))).limit(1);
  return !!row;
}

export async function tombstone(tx: Tx, table: string, key: string, detail: Record<string, unknown> = {}): Promise<void> {
  await tx.insert(schema.seedStamps).values({ name: name(table, key), detail: { table, key, ...detail } }).onConflictDoNothing();
}

export async function clearTombstone(tx: Tx, table: string, key: string): Promise<void> {
  await tx.delete(schema.seedStamps).where(eq(schema.seedStamps.name, name(table, key)));
}
