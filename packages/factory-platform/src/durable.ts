import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  chmodSync,
  openSync,
  fsyncSync,
  closeSync,
  realpathSync,
  lstatSync,
} from 'node:fs';
import { dirname, basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { and, eq, count } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { DurableStateError, MissingDurableRecordError } from './errors.js';
import { records, metadata } from './schema.js';
import {
  controlSchema,
  intentSchema,
  plannerSchema,
  scheduleSchema,
  stageSchema,
  waitSchema,
} from './record-schemas.js';

const filename = 'factory.sqlite';
export function stateDirectory(directory: string) {
  let existing = directory.startsWith('/') ? directory : `${process.cwd()}/${directory}`;
  const suffix: string[] = [];
  while (!existsSync(existing)) {
    suffix.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync.native(existing), ...suffix);
}
function rootFor(directory: string) {
  let current = stateDirectory(directory);
  for (;;) {
    if (existsSync(join(current, filename))) return current;
    const parent = dirname(current);
    if (parent === current) return stateDirectory(directory);
    current = parent;
  }
}
function assertFilenameNumber(actual: number, expected: number, message: string): void {
  if (actual !== expected) throw new DurableStateError({ message });
}
function validate(namespace: string, name: string, value: unknown) {
  const revision = /^(control|wait|schedule|planner)-(\d+)\.json$/.exec(name);
  if (revision) {
    const schemas: Record<string, z.ZodType<{ revision: number }>> = {
      control: controlSchema,
      wait: waitSchema,
      schedule: scheduleSchema,
      planner: plannerSchema,
    };
    const schema = schemas[revision[1]];
    if (!schema) throw new DurableStateError({ message: `Invalid revision record: ${name}` });
    const parsed = schema.parse(value);
    assertFilenameNumber(parsed.revision, Number(revision[2]), 'Invalid record revision');
  } else if (name === 'intent.json' && !retiredJoinNamespace(namespace)) intentSchema.parse(value);
  else if (/^stage-\d+\.json$/.test(name)) {
    const parsed = stageSchema.parse(value);
    assertFilenameNumber(
      parsed.index,
      Number(name.split('-')[1].slice(0, -5)),
      'Invalid stage index'
    );
  } else if (/^stage-\d+-run(?:-[a-f0-9]+)?\.json$/.test(name))
    stageSchema.extend({ runId: z.string().min(1) }).parse(value);
  else if (/^writer-\d+\.json$/.test(name)) z.object({ key: z.string().min(1) }).parse(value);
  else if (value === null || typeof value !== 'object')
    throw new DurableStateError({ message: `Invalid legacy record: ${name}` });
}
// Retired join journals are imported as opaque legacy records and never read.
function retiredJoinNamespace(namespace: string) {
  return namespace
    .split('/')
    .some((part) => part === 'joins' || /^[a-f0-9]{64}$/.test(part) || part.startsWith('repair-'));
}
function stateNamespace(namespace: string, name: string) {
  const parts = namespace.split('/').filter(Boolean);
  if (parts.includes('recovery')) return /^[a-f0-9]{64}$/.test(name);
  if (name === 'recovery') return true;
  if (parts.includes('manual')) return /^(?:[1-9]\d*|[a-f0-9]{40})$/.test(name);
  return /^(?:issue-[1-9]\d*|planner|joins|manual|writers|[a-f0-9]{64}|repair-(?:replay|owner)-[a-f0-9]{64}-(?:(?:[a-f0-9]{40}|initial)-)?[a-f0-9]{40})$/.test(
    name
  );
}
function rejectNestedDatabases(root: string, namespace = ''): void {
  const directory = join(root, namespace);
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() && stateNamespace(namespace, entry.name))
      throw new DurableStateError({ message: 'Symlinks are not supported in durable namespaces' });
    if (entry.name === filename && namespace)
      throw new DurableStateError({
        message: 'Nested SQLite database requires explicit state-root reconciliation',
      });
    if (entry.isDirectory() && stateNamespace(namespace, entry.name))
      rejectNestedDatabases(root, join(namespace, entry.name));
  }
}
type LegacyRecord = { namespace: string; name: string; value: unknown };

function isLegacyRecordName(namespace: string, name: string) {
  if (!name.endsWith('.json') || name === 'format.json') return false;
  return (
    namespace !== '' ||
    /^(?:intent|launch-claimed|stage-\d+(?:-claimed|-run(?:-[a-f0-9]+)?)?|(?:control|wait|schedule|planner)-\d+)\.json$/.test(
      name
    )
  );
}

function legacy(root: string, namespace = ''): LegacyRecord[] {
  const result: LegacyRecord[] = [];
  const directory = join(root, namespace);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue; // Unpublished crash debris has no authority.
    if (entry.name === filename) {
      if (namespace)
        throw new DurableStateError({
          message: 'Nested SQLite database requires explicit state-root reconciliation',
        });
      continue;
    }
    if (entry.isSymbolicLink())
      throw new DurableStateError({ message: 'Symlinks are not supported in durable state' });
    if (entry.isDirectory()) {
      // Git replay worktrees are scratch space, not journal namespaces.
      if (!stateNamespace(namespace, entry.name)) continue;
      result.push(...legacy(root, join(namespace, entry.name)));
    } else if (isLegacyRecordName(namespace, entry.name)) {
      const value: unknown = JSON.parse(readFileSync(join(directory, entry.name), 'utf8'));
      validate(namespace, entry.name, value);
      result.push({ namespace, name: entry.name, value });
    }
  }
  validateLegacyRevisionHistory(namespace, result);
  return result;
}

function validateLegacyRevisionHistory(namespace: string, records: readonly LegacyRecord[]) {
  for (const kind of [
    'control',
    'wait',
    'schedule',
    'planner',
    ...(namespace.split('/').includes('writers') ? ['writer'] : []),
  ]) {
    const revisions = records
      .filter(
        (record) =>
          record.namespace === namespace && new RegExp(`^${kind}-\\d+\\.json$`).test(record.name)
      )
      .map((record) => Number(record.name.slice(kind.length + 1, -5)))
      .sort((a, b) => a - b);
    if (revisions.some((revision, index) => revision !== index))
      throw new DurableStateError({ message: 'Incomplete legacy revision history' });
  }
}
function syncStateDirectoryAndAncestors(root: string) {
  for (let current = root; ; current = dirname(current)) {
    const descriptor = openSync(current, 'r');
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    if (dirname(current) === current) break;
  }
}
function prepareStateSchema(client: Database.Database, root: string, migrateSchema: boolean) {
  const db = drizzle(client);
  const hasMetadata = client
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metadata'")
    .get();
  const format = hasMetadata
    ? db.select().from(metadata).where(eq(metadata.key, 'format')).get()?.value
    : undefined;
  if (format !== undefined && format !== '2')
    throw new DurableStateError({ message: 'Unsupported SQLite state format' });
  if (format === undefined || migrateSchema) {
    // Persist the database name and any newly created state-directory ancestors.
    syncStateDirectoryAndAncestors(root);
  }
  if (!hasMetadata || migrateSchema)
    migrate(db, {
      migrationsFolder:
        ['../../drizzle', '../drizzle', './drizzle']
          .map((path) => fileURLToPath(new URL(path, import.meta.url)))
          .find((path) => existsSync(join(path, 'meta/_journal.json'))) ?? '',
    });
  return { db, needsLegacyImport: format === undefined };
}
export function stateConnection<A>(
  directory: string,
  work: (db: ReturnType<typeof drizzle>, namespace: string, client: Database.Database) => A,
  migrateSchema = false
): A {
  const root = rootFor(directory);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (lstatSync(join(root, filename), { throwIfNoEntry: false })?.isSymbolicLink())
    throw new DurableStateError({ message: 'SQLite database symlinks are not supported' });
  const client = new Database(join(root, filename));
  try {
    chmodSync(join(root, filename), 0o600);
    client.pragma('busy_timeout = 10000');
    client.pragma('synchronous = EXTRA');
    if (client.pragma('journal_mode', { simple: true }) !== 'delete')
      throw new DurableStateError({ message: 'Factory requires SQLite DELETE journal mode' });
    const { db, needsLegacyImport } = prepareStateSchema(client, root, migrateSchema);
    if (needsLegacyImport)
      db.transaction(
        (tx) => {
          if (tx.select().from(metadata).where(eq(metadata.key, 'format')).get()?.value === '2')
            return;
          const manifest = join(root, 'format.json');
          if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).format !== 1)
            throw new DurableStateError({ message: 'Unsupported legacy format' });
          const imported = legacy(root);
          for (const record of imported) tx.insert(records).values(record).run();
          if ((tx.select({ value: count() }).from(records).get()?.value ?? 0) !== imported.length)
            throw new DurableStateError({ message: 'Incomplete import' });
          tx.insert(metadata).values({ key: 'format', value: '2' }).run();
        },
        { behavior: 'immediate' }
      );
    return work(db, relative(root, stateDirectory(directory)), client);
  } finally {
    client.close();
  }
}
/** Open, migrate and import only. No external reconciliation or worker launch. */
export function initializeState(directory: string, migrateSchema = true) {
  const explicitRoot = stateDirectory(directory);
  for (
    let ancestor = dirname(explicitRoot);
    ancestor !== explicitRoot;
    ancestor = dirname(ancestor)
  ) {
    if (existsSync(join(ancestor, filename)))
      throw new DurableStateError({
        message: 'Explicit state root cannot inherit an ancestor SQLite database',
      });
    if (dirname(ancestor) === ancestor) break;
  }
  rejectNestedDatabases(explicitRoot);
  return stateConnection(
    directory,
    (db) => ({
      format: 2,
      records: db.select({ value: count() }).from(records).get()?.value ?? 0,
    }),
    migrateSchema
  );
}
export function durabilitySettings(directory: string) {
  return stateConnection(directory, (_db, _namespace, client) => ({
    journalMode: client.pragma('journal_mode', { simple: true }),
    synchronous: client.pragma('synchronous', { simple: true }),
  }));
}
/** Adapter namespace binding may discover the already initialized shared root. */
export function initializeNamespace(directory: string) {
  stateConnection(directory, () => undefined);
}
export function publisher(directory: string) {
  return async (name: string, value: unknown) =>
    stateConnection(directory, (db, namespace) => {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const revision = /^(control|wait|schedule|planner)-(\d+)\.json$/.exec(name);
      return db.transaction(
        (tx) => {
          if (
            revision &&
            Number(revision[2]) > 0 &&
            !tx
              .select()
              .from(records)
              .where(
                and(
                  eq(records.namespace, namespace),
                  eq(records.name, `${revision[1]}-${Number(revision[2]) - 1}.json`)
                )
              )
              .get()
          )
            return false;
          return (
            tx.insert(records).values({ namespace, name, value }).onConflictDoNothing().run()
              .changes === 1
          );
        },
        { behavior: 'immediate' }
      );
    });
}
export async function readRecord(directory: string, name: string): Promise<unknown | null> {
  return stateConnection(
    directory,
    (db, namespace) =>
      db
        .select()
        .from(records)
        .where(and(eq(records.namespace, namespace), eq(records.name, name)))
        .get()?.value ?? null
  );
}
export async function requiredRecord(directory: string, name: string): Promise<unknown> {
  const value = await readRecord(directory, name);
  if (value === null)
    throw new MissingDurableRecordError({ message: 'Missing durable record', code: 'ENOENT' });
  return value;
}
export async function recordNames(directory: string): Promise<string[]> {
  return stateConnection(directory, (db, namespace) => {
    const prefix = namespace ? `${namespace}/` : '';
    return [
      ...new Set(
        db
          .select({ namespace: records.namespace, name: records.name })
          .from(records)
          .all()
          .flatMap((row) =>
            row.namespace === namespace
              ? [row.name]
              : row.namespace.startsWith(prefix)
                ? [row.namespace.slice(prefix.length).split('/')[0]]
                : []
          )
      ),
    ].sort();
  });
}
export async function replaceProgress(directory: string, value: unknown) {
  stateConnection(directory, (db, namespace) =>
    db
      .insert(records)
      .values({ namespace, name: 'recovery-progress.json', value })
      .onConflictDoUpdate({ target: [records.namespace, records.name], set: { value } })
      .run()
  );
}
