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
const newestText = (db: Reader, namespace: string, kind: Kind) =>
  db
    .select({ revision: revisionOf(kind), text: sql<string>`${records.value}` })
    .from(records)
    .where(and(eq(records.namespace, namespace), eq(records.name, newestName(db, namespace, kind))))
    .get();

function parseRecord<A extends { revision: number }>(
  kind: Kind,
  schema: z.ZodType<A, z.ZodTypeDef, unknown>,
  row: { revision: number; text: string }
): A {
  const record = schema.parse(JSON.parse(row.text));
  if (record.revision !== row.revision)
    throw new StoreAdapterError({
      message: `Record ${kind}-${row.revision}.json contains revision ${record.revision}`,
    });
  return record;
}

export function newestRecord<A extends { revision: number }>(
  db: Reader,
  namespace: string,
  kind: Kind,
  schema: z.ZodType<A, z.ZodTypeDef, unknown>
): A | undefined {
  const row = newestText(db, namespace, kind);
  return row && parseRecord(kind, schema, row);
}

/** Every read loads the newest stored text and parses it only when it differs from the last read.
 * Callers share the parsed record, so it is frozen. */
export function sharedNewestRecord<A extends { revision: number }>(
  kind: Kind,
  schema: z.ZodType<A, z.ZodTypeDef, unknown>
) {
  let last: { revision: number; text: string; record: A } | undefined;
  return (db: Reader, namespace: string): A | undefined => {
    const row = newestText(db, namespace, kind);
    if (!row) return undefined;
    if (last?.revision !== row.revision || last.text !== row.text)
      last = { ...row, record: deepFreeze(parseRecord(kind, schema, row)) };
    return last.record;
  };
}

function deepFreeze<A>(value: A): A {
  if (value === null || typeof value !== 'object') return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}
