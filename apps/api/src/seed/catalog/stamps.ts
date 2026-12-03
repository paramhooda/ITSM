import { eq } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import { logger } from '@/core/logger';

/**
 * One-off seed upgrades recorded in `seed_stamps`: a stamped step runs exactly
 * once per installation, so a change to an already-shipped default touches only
 * rows still at the old value and an administrator's later edit survives.
 */

export async function hasStamp(tx: Tx, name: string): Promise<boolean> {
  const [row] = await tx.select({ name: schema.seedStamps.name }).from(schema.seedStamps).where(eq(schema.seedStamps.name, name)).limit(1);
  return !!row;
}

/**
 * Runs `fn` unless the stamp exists, then writes the stamp with the detail `fn`
 * returned (row counts, the keys it touched). Returns whether it ran.
 */
export async function once(tx: Tx, name: string, fn: () => Promise<Record<string, unknown>>): Promise<{ applied: boolean; detail: Record<string, unknown> | null }> {
  if (await hasStamp(tx, name)) return { applied: false, detail: null };
  const detail = await fn();
  await tx.insert(schema.seedStamps).values({ name, detail }).onConflictDoNothing();
  logger.info({ stamp: name, ...detail }, 'seed upgrade applied');
  return { applied: true, detail };
}
