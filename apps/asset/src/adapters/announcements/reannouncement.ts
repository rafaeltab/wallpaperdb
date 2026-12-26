import { databaseFailure } from '@wallpaperdb/telemetry';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import { AnnouncementFailure, Reannouncement } from '../../capabilities/announcements/index.js';
import {
  assetConfiguration,
  assetSourceState,
  capabilityAnnouncements,
  capabilitySupport,
  ownedAssets,
} from '../../db/schema.js';
import {
  type AnnouncedSupport,
  announcedSupport,
  contentDigest,
  type DescribedSupport,
  describeSupport,
  insertAnnouncements,
} from '../announcement-rows/index.js';
import { inspectedAssets } from '../inspection-rows/index.js';

interface Options extends AnnouncedSupport {
  readonly databaseUrl: string;
  /** The configuration this process runs. Only the activated one decides what is announced. */
  readonly configuration: string;
  /** How long the announced support outlives the last process that has it. */
  readonly leaseMs: number;
  /** The unpublished announcements at which the pass waits. They are published in order, so a
   * longer queue would hold up every new change. */
  readonly maxPending: number;
}
type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

class ReannouncementError extends Data.TaggedError('ReannouncementError')<{
  readonly message: string;
}> {}

async function configured(tx: Transaction, configuration: string) {
  const [active] = await tx
    .select({ revision: assetConfiguration.revision })
    .from(assetConfiguration)
    .where(eq(assetConfiguration.id, 1))
    .for('share');
  return active?.revision === configuration;
}

/** Renews this process's support, or takes over from one that no running process has. */
const holdSupport = (db: Database, revision: string, { configuration, leaseMs }: Options) =>
  db.transaction(async (tx) => {
    if (!(await configured(tx, configuration))) return false;
    const unrenewedFor = (ms: number) =>
      sql`${capabilitySupport.renewedAt} <= now() - ${ms} * interval '1 millisecond'`;
    await tx
      .update(capabilitySupport)
      .set({ revision, renewedAt: sql`now()` })
      .where(
        or(
          eq(capabilitySupport.revision, ''),
          unrenewedFor(leaseMs),
          and(eq(capabilitySupport.revision, revision), unrenewedFor(leaseMs / 3))
        )
      );
    const [active] = await tx
      .select({ revision: capabilitySupport.revision })
      .from(capabilitySupport)
      .where(eq(capabilitySupport.id, 1));
    return active?.revision === revision;
  });

/** Locks the next Assets last compared with another support. Assets that are changing right now
 * are left out; they are either announced by that change or found again. */
async function lockPage(tx: Transaction, revision: string, limit: number) {
  // Two ranges, because an index cannot serve an inequality.
  const page = (range: ReturnType<typeof sql>) => sql`(
    SELECT source.asset_id FROM ${assetSourceState} source
    JOIN ${ownedAssets} asset ON asset.id = source.asset_id
    WHERE source.announced_support ${range} ORDER BY source.announced_support LIMIT ${limit})`;
  const { rows } = await tx.execute<{ asset_id: string }>(
    sql`${page(sql`< ${revision}`)} UNION ALL ${page(sql`> ${revision}`)} LIMIT ${limit}`
  );
  if (rows.length === 0) return [];
  const locked = await tx
    .select({ id: ownedAssets.id })
    .from(ownedAssets)
    .where(
      inArray(
        ownedAssets.id,
        rows.map((row) => row.asset_id)
      )
    )
    .orderBy(asc(ownedAssets.id))
    .for('update', { skipLocked: true });
  if (locked.length === 0) return [];
  // Read again under the locks, because a change may have committed since the page was chosen.
  return tx
    .select({ record: assetSourceState, deletedAt: ownedAssets.deletedAt })
    .from(assetSourceState)
    .innerJoin(ownedAssets, eq(ownedAssets.id, assetSourceState.assetId))
    .where(
      and(
        inArray(
          assetSourceState.assetId,
          locked.map(({ id }) => id)
        ),
        ne(assetSourceState.announcedSupport, revision)
      )
    );
}

/** An Asset that is changing right now still shows the support it was compared with before. */
async function allCompared(db: Database, revision: string) {
  const { rows } = await db.execute<{ finished: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM ${capabilitySupport} WHERE revision = ${revision})
      AND NOT EXISTS (SELECT 1 FROM ${assetSourceState} WHERE announced_support < ${revision})
      AND NOT EXISTS (SELECT 1 FROM ${assetSourceState} WHERE announced_support > ${revision})
      AS finished`);
  return rows[0]?.finished === true;
}

type Page = Awaited<ReturnType<typeof lockPage>>;

/** What to announce for the live Assets of the page whose snapshot is not the announced one. */
async function changedSnapshots(tx: Transaction, page: Page, { describe }: DescribedSupport) {
  // Revision zero belongs to an Asset that never accepted a Source, which announces nothing.
  const live = page
    .filter(({ deletedAt, record }) => !deletedAt && record.state.deliveryRevision !== '0')
    .map(({ record }) => record);
  const inspected = await inspectedAssets(
    tx,
    live.map(({ state }) => state)
  );
  return inspected.flatMap((asset, index) => {
    const record = live[index];
    const snapshot = describe({
      ...asset,
      deliveryRevision: (BigInt(asset.deliveryRevision) + 1n).toString(),
    });
    const content = contentDigest(snapshot);
    return !record || content === record.announcedContent
      ? []
      : [{ snapshot, content, applicationId: record.state.asset.applicationId }];
  });
}

async function queueFull(db: Database, maxPending: number) {
  const [last] = await db
    .select({ id: capabilityAnnouncements.id })
    .from(capabilityAnnouncements)
    .where(eq(capabilityAnnouncements.status, 'pending'))
    .orderBy(asc(capabilityAnnouncements.position))
    .limit(1)
    .offset(maxPending - 1);
  return last !== undefined;
}

const advance = (db: Database, support: DescribedSupport, limit: number) =>
  db.transaction(async (tx) => {
    const page = await lockPage(tx, support.revision, limit);
    if (page.length === 0 || (await announcedSupport(tx)) !== support.revision) return 0;
    const changed = await changedSnapshots(tx, page, support);
    if (changed.length > 0) {
      await insertAnnouncements(tx, changed);
      const column = (values: readonly string[]) => sql`${sql.param(values)}::text[]`;
      await tx.execute(sql`
        UPDATE ${assetSourceState} source SET announced_content = changed.content,
          state = jsonb_set(source.state, '{deliveryRevision}', to_jsonb(changed.revision))
        FROM unnest(${column(changed.map(({ snapshot }) => snapshot.assetId))},
          ${column(changed.map(({ snapshot }) => snapshot.revision))},
          ${column(changed.map(({ content }) => content))}) AS changed (asset_id, revision, content)
        WHERE source.asset_id = changed.asset_id`);
    }
    await tx
      .update(assetSourceState)
      .set({ announcedSupport: support.revision })
      .where(
        inArray(
          assetSourceState.assetId,
          page.map(({ record }) => record.assetId)
        )
      );
    return page.length;
  });

/** Gives the work one connection, which it loses at the deadline or when interrupted. */
async function connected<A>(pool: Pool, signal: AbortSignal, work: (db: Database) => Promise<A>) {
  const client = await pool.connect();
  let failed = false;
  // Without a listener, a lost connection would end the process.
  const onError = () => {
    failed = true;
  };
  client.on('error', onError);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  let released = false;
  const abort = () => {
    released = true;
    client.release(true);
  };
  deadline.addEventListener('abort', abort, { once: true });
  try {
    if (deadline.aborted) {
      abort();
      throw new ReannouncementError({ message: 'Reannouncement cancelled' });
    }
    return await work(drizzle(client));
  } finally {
    deadline.removeEventListener('abort', abort);
    if (!released) client.release(failed);
    client.off('error', onError);
  }
}

export function reannouncementPostgresLayer(options: Options) {
  return Layer.effect(
    Reannouncement,
    Effect.gen(function* () {
      const support = yield* describeSupport(options);
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pool = new Pool({
            connectionString: options.databaseUrl,
            max: 1,
            connectionTimeoutMillis: 5000,
            statement_timeout: 10000,
          });
          pool.on('error', (cause) =>
            logs.getLogger('asset.announcements').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle reannouncement database connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      const run = <A>(operation: string, work: (db: Database) => Promise<A>) =>
        Effect.tryPromise({
          try: (signal) => connected(pool, signal, work),
          catch: (cause) => new AnnouncementFailure({ operation, cause: databaseFailure(cause) }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Capability reannouncement persistence failed', {
              operation,
              cause: error.cause,
            })
          ),
          Effect.withSpan(`asset.announcements.database.${operation}`, {
            attributes: { 'asset.processing_support': support.revision },
          })
        );
      return Reannouncement.of({
        start: run('start-reannouncement', (db) =>
          db.transaction(async (tx) => {
            if (!(await configured(tx, options.configuration)))
              throw new ReannouncementError({ message: 'Inactive Asset configuration' });
            const announced = { revision: support.revision, renewedAt: sql`now()` };
            await tx
              .insert(capabilitySupport)
              .values({ id: 1, ...announced })
              .onConflictDoUpdate({ target: capabilitySupport.id, set: announced });
          })
        ),
        advance: (limit) =>
          run('reannounce', async (db) =>
            (await holdSupport(db, support.revision, options)) &&
            !(await queueFull(db, options.maxPending))
              ? advance(db, support, limit)
              : 0
          ),
        finished: run('find-unannounced', (db) => allCompared(db, support.revision)),
      });
    })
  );
}
