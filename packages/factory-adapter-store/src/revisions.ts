import { records } from '@wallpaperdb/factory-platform';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import { StoreAdapterError } from './errors.js';

type Reader = Pick<BetterSQLite3Database, 'select'>;
type Kind = 'control' | 'schedule' | 'wait';

const revisionOf = (kind: Kind) =>
  sql<number>`cast(substr(${records.name}, ${kind.length + 2}) as integer)`;

/** Finds the newest record by name alone, so SQLite never loads the content of older ones. */
const newestName = (db: Reader, namespace: string, kind: Kind) =>
  db
    .select({ name: records.name })
    .from(records)
    .where(
      and(
        eq(records.namespace, namespace),
        sql`${records.name} glob ${`${kind}-[0-9]*.json`}`,
        sql`${records.name} not glob ${`${kind}-*[^0-9]*.json`}`
      )
    )
    .orderBy(desc(revisionOf(kind)))
    .limit(1);

export function newestRevision(db: Reader, namespace: string, kind: Kind): number | undefined {
  return db
    .select({ revision: revisionOf(kind) })
    .from(records)
    .where(and(eq(records.namespace, namespace), eq(records.name, newestName(db, namespace, kind))))
    .get()?.revision;
}

/** Reads the name and content in one statement, so a concurrent save can't mix two revisions. */
export function newestRecord<A extends { revision: number }>(
  db: Reader,
  namespace: string,
  kind: Kind,
  schema: z.ZodType<A, z.ZodTypeDef, unknown>
): A | undefined {
  const row = db
    .select({ revision: revisionOf(kind), value: records.value })
    .from(records)
    .where(and(eq(records.namespace, namespace), eq(records.name, newestName(db, namespace, kind))))
    .get();
  if (!row) return undefined;
  const record = schema.parse(row.value);
  if (record.revision !== row.revision)
    throw new StoreAdapterError({
      message: `Record ${kind}-${row.revision}.json contains revision ${record.revision}`,
    });
  return record;
}
