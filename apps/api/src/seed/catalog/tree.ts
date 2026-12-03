import { and, eq, inArray } from 'drizzle-orm';
import { DOMAINS, type Domain } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';

/** One node of a generated tree (`scripts/catalog/generate-defaults.mjs`); `parent` is the key of a node of the parent type. */
export interface TreeRow {
  key: string;
  label: string;
  description?: string;
  parent?: string;
  domain: string;
  appliesTo: string[];
  sortOrder: number;
  /** Loaded with `is_active = false` (Q10: one active node per concept); still editable. */
  inactive?: boolean;
  metadata: Record<string, unknown>;
}

/** `type:key` -> id, filled as the levels load so a child resolves its parent without a query per row. */
export type OptionIds = Map<string, string>;

const CHUNK = 200;

const asDomain = (d: string, key: string): Domain => {
  if (!(DOMAINS as readonly string[]).includes(d)) throw new Error(`catalog defaults: ${key} carries an unknown domain "${d}"`);
  return d as Domain;
};

/**
 * Inserts every row of one option type if missing by `(type, key)`, in chunks of
 * 200 per statement, never updating an existing row (an administrator's edits to
 * labels, parents, domains and active flags survive every start). Parents are
 * resolved from `ids`, which the caller fills level by level; a row naming a
 * parent that is not loaded is a generator error and throws. After the inserts
 * one select per 500 keys fills `ids` for the next level and gives the total.
 */
export async function seedTree(tx: Tx, type: string, rows: TreeRow[], parentType: string | null, ids: OptionIds): Promise<{ inserted: number; total: number }> {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const values = chunk.map((row) => {
      let parentId: string | null = null;
      if (row.parent) {
        if (!parentType) throw new Error(`catalog defaults: ${type} ${row.key} names a parent but ${type} has no parent type`);
        parentId = ids.get(`${parentType}:${row.parent}`) ?? null;
        if (!parentId) throw new Error(`catalog defaults: ${type} ${row.key} names parent ${parentType} ${row.parent}, which is not loaded`);
      }
      return {
        type,
        key: row.key,
        label: row.label,
        description: row.description ?? null,
        parentId,
        domain: asDomain(row.domain, row.key),
        sortOrder: row.sortOrder,
        isDefault: false,
        isSystem: true,
        isActive: !row.inactive,
        appliesTo: row.appliesTo,
        metadata: row.metadata,
      };
    });
    const done = await tx.insert(schema.configOptions).values(values).onConflictDoNothing().returning({ id: schema.configOptions.id });
    inserted += done.length;
  }
  for (let i = 0; i < rows.length; i += 500) {
    const keys = rows.slice(i, i + 500).map((r) => r.key);
    const found = await tx.select({ id: schema.configOptions.id, key: schema.configOptions.key }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), inArray(schema.configOptions.key, keys)));
    for (const f of found) ids.set(`${type}:${f.key}`, f.id);
  }
  return { inserted, total: rows.length };
}
