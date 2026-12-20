import { randomUUID } from 'node:crypto';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, inArray, isNull, lte, notInArray, type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Cause, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  type MaterializationAlert,
  MaterializationFailure,
  MaterializationStore,
  type MaterializationStorePort,
  type MaterializationWork,
  type Settlement,
  type TargetReport,
} from '../../capabilities/materialization/index.js';
import {
  assetConfiguration,
  assetSourceState,
  deliveryAnnouncements,
  materializationJobs,
  materializationOutcomes,
  materializationWrites,
  materializedRenditions,
  ownedAssets,
} from '../../db/schema.js';

interface Options {
  readonly databaseUrl: string;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  /** Covers one bounded processing step; every step renews it. */
  readonly leaseMs: number;
}
type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

class MaterializationPersistenceError extends Data.TaggedError('MaterializationPersistenceError')<{
  readonly message: string;
}> {}

const leased = (work: MaterializationWork): SQL =>
  sql`${eq(materializationJobs.assetId, work.assetId)} AND ${eq(
    materializationJobs.leaseId,
    work.leaseId
  )} AND ${eq(materializationJobs.status, 'running')}`;

async function lockLeased(tx: Transaction, work: MaterializationWork) {
  const [row] = await tx.select().from(materializationJobs).where(leased(work)).for('update');
  return row;
}

async function settle(
  tx: Transaction,
  work: MaterializationWork,
  revision: string,
  { reports, settled }: Settlement
) {
  await tx.delete(materializationOutcomes).where(eq(materializationOutcomes.assetId, work.assetId));
  if (reports.length > 0)
    await tx.insert(materializationOutcomes).values(
      reports.map(({ target, outcome }) => ({
        assetId: work.assetId,
        target,
        revision,
        kind: outcome.kind,
        reason: 'reason' in outcome ? outcome.reason : null,
        sourceId: 'sourceId' in outcome ? outcome.sourceId : null,
        materializedId: 'materializedId' in outcome ? outcome.materializedId : null,
      }))
    );
  if (settled.length > 0)
    await tx
      .delete(materializationWrites)
      .where(
        and(
          eq(materializationWrites.assetId, work.assetId),
          inArray(materializationWrites.materializedId, [...settled])
        )
      );
}

const outcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('materialized'), sourceId: z.string(), materializedId: z.string() }),
  z.object({ kind: z.literal('source'), sourceId: z.string() }),
  z.object({
    kind: z.literal('inapplicable'),
    reason: z.enum([
      'no-full-frame-source',
      'no-qualified-path',
      'source-uninspectable',
      'inspection-failed',
      'source-withdrawn',
      'gif-fractional-alpha',
      'gif-precision',
    ]),
  }),
  z.object({
    kind: z.literal('unqualified'),
    reason: z.enum(['hdr', 'encoding', 'motion', 'depth']),
  }),
  z.object({
    kind: z.literal('failed'),
    reason: z.enum(['output-limit-exceeded', 'output-mismatch', 'identity-conflict', 'processing']),
  }),
]);

const reportOfRow = (row: typeof materializationOutcomes.$inferSelect): TargetReport => ({
  target: row.target,
  outcome: outcomeSchema.parse({
    kind: row.kind,
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.sourceId === null ? {} : { sourceId: row.sourceId }),
    ...(row.materializedId === null ? {} : { materializedId: row.materializedId }),
  }),
});

/** Another activated configuration may want what this run's targets no longer produce. */
const superseded = async (tx: Transaction, revision: string) => {
  const [active] = await tx
    .select({ revision: assetConfiguration.materializationRevision })
    .from(assetConfiguration)
    .where(eq(assetConfiguration.id, 1))
    .for('share');
  return active?.revision !== revision;
};

/** A schedule made during the run starts a fresh responsibility. */
const rescheduled = (row: typeof materializationJobs.$inferSelect, work: MaterializationWork) =>
  row.generation !== work.generation;
const fresh = { status: 'pending', attempts: 0, availableAt: new Date(0) } as const;
/** Releases a finished run: rescheduled or unfinished work starts again with fresh attempts. */
const afterRun = (
  row: typeof materializationJobs.$inferSelect,
  work: MaterializationWork,
  { reports, unfinished }: Settlement
) => {
  if (rescheduled(row, work)) return fresh;
  if (reports.some((report) => report.outcome.kind === 'failed'))
    return { status: 'quarantined' } as const;
  return unfinished ? fresh : ({ status: 'completed' } as const);
};

export function materializationPostgresLayer(options: Options) {
  return Layer.effect(
    MaterializationStore,
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pool = new Pool({
            connectionString: options.databaseUrl,
            max: 4,
            connectionTimeoutMillis: 5000,
            statement_timeout: 10000,
          });
          pool.on('error', (cause) =>
            logs.getLogger('asset.materialization').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle materialization database connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      const run = <A>(operation: string, work: (db: Database) => Promise<A>) =>
        Effect.tryPromise({
          try: async (signal) => {
            const client = await pool.connect();
            let failed = false;
            const onError = () => {
              failed = true;
            };
            client.on('error', onError);
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
            let released = false;
            const abort = () => {
              if (!released) {
                released = true;
                client.release(true);
              }
            };
            deadline.addEventListener('abort', abort, { once: true });
            try {
              if (deadline.aborted) {
                abort();
                throw new MaterializationPersistenceError({
                  message: 'Materialization persistence cancelled',
                });
              }
              return await work(drizzle(client));
            } finally {
              deadline.removeEventListener('abort', abort);
              if (!released) client.release(failed);
              client.off('error', onError);
            }
          },
          catch: (cause) => new MaterializationFailure({ operation, cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Materialization persistence failed', { operation }, Cause.fail(error))
          ),
          Effect.withSpan(`asset.materialization.database.${operation}`)
        );
      const claimLost = () =>
        new MaterializationPersistenceError({ message: 'Materialization claim lost' });
      const retryDelay = (attempts: number) =>
        new Date(Date.now() + Math.min(30000, options.retryDelayMs * 2 ** (attempts - 1)));

      const store: MaterializationStorePort = {
        claim: (revision, limit) =>
          run('claim', (db) =>
            db.transaction(async (tx) => {
              const [active] = await tx
                .select({ revision: assetConfiguration.materializationRevision })
                .from(assetConfiguration)
                .where(eq(assetConfiguration.id, 1))
                .for('share');
              // A replica with another configuration never evaluates targets.
              if (active?.revision !== revision) return [];
              const now = new Date();
              // An expired final lease is exhausted, not silently retried forever.
              await tx
                .update(materializationJobs)
                .set({ status: 'quarantined', leaseId: null })
                .where(
                  and(
                    eq(materializationJobs.status, 'running'),
                    lte(materializationJobs.availableAt, now),
                    sql`${materializationJobs.attempts} >= ${options.maxAttempts}`
                  )
                );
              const rows = await tx
                .select()
                .from(materializationJobs)
                .where(
                  and(
                    inArray(materializationJobs.status, ['pending', 'running']),
                    lte(materializationJobs.availableAt, now),
                    sql`${materializationJobs.attempts} < ${options.maxAttempts}`
                  )
                )
                .orderBy(asc(materializationJobs.availableAt), asc(materializationJobs.assetId))
                .limit(Math.max(1, Math.min(100, Math.floor(limit))))
                .for('update', { skipLocked: true });
              const claimed: MaterializationWork[] = [];
              for (const row of rows) {
                const leaseId = randomUUID();
                await tx
                  .update(materializationJobs)
                  .set({
                    status: 'running',
                    leaseId,
                    attempts: row.attempts + 1,
                    availableAt: new Date(now.getTime() + options.leaseMs),
                  })
                  .where(eq(materializationJobs.assetId, row.assetId));
                claimed.push({
                  assetId: row.assetId,
                  applicationId: row.applicationId,
                  leaseId,
                  attempts: row.attempts + 1,
                  generation: row.generation,
                  ...(row.context ? { context: row.context } : {}),
                });
              }
              return claimed;
            })
          ),
        renew: (work) =>
          run('renew', async (db) => {
            const renewed = await db
              .update(materializationJobs)
              .set({ availableAt: new Date(Date.now() + options.leaseMs) })
              .where(leased(work))
              .returning({ assetId: materializationJobs.assetId });
            if (renewed.length !== 1) throw claimLost();
          }),
        pendingWrites: (work) =>
          run('pending-writes', async (db) =>
            (
              await db
                .select()
                .from(materializationWrites)
                .where(eq(materializationWrites.assetId, work.assetId))
                .orderBy(asc(materializationWrites.materializedId))
            ).map(({ sourceId, materializedId }) => ({ sourceId, materializedId }))
          ),
        writing: (work, write) =>
          run('writing', (db) =>
            db.transaction(async (tx) => {
              if (!(await lockLeased(tx, work))) throw claimLost();
              await tx
                .insert(materializationWrites)
                .values({ assetId: work.assetId, ...write })
                .onConflictDoNothing();
            })
          ),
        retire: (work, revision, materializedIds) =>
          run('retire', (db) =>
            db.transaction(async (tx) => {
              const row = await lockLeased(tx, work);
              if (!row) throw claimLost();
              // A newer schedule or configuration decides retirement against newer facts.
              if (rescheduled(row, work) || (await superseded(tx, revision))) return [];
              if (materializedIds.length === 0) return [];
              const retired = await tx
                .delete(materializedRenditions)
                .where(
                  and(
                    eq(materializedRenditions.assetId, work.assetId),
                    inArray(materializedRenditions.id, [...materializedIds])
                  )
                )
                .returning({
                  sourceId: materializedRenditions.sourceId,
                  materializedId: materializedRenditions.id,
                });
              if (retired.length > 0)
                await tx
                  .insert(materializationWrites)
                  .values(retired.map((write) => ({ assetId: work.assetId, ...write })))
                  .onConflictDoNothing();
              return retired.sort((a, b) =>
                a.materializedId < b.materializedId
                  ? -1
                  : a.materializedId > b.materializedId
                    ? 1
                    : 0
              );
            })
          ),
        finished: (work, revision, settlement) =>
          run('finish', (db) =>
            db.transaction(async (tx) => {
              const row = await lockLeased(tx, work);
              if (!row) return;
              await settle(tx, work, revision, settlement);
              await tx
                .update(materializationJobs)
                .set({
                  ...afterRun(row, work, settlement),
                  leaseId: null,
                  revision,
                })
                .where(leased(work));
            })
          ),
        failed: (work, revision, settlement) =>
          run('fail', (db) =>
            db.transaction(async (tx) => {
              const row = await lockLeased(tx, work);
              if (!row) return;
              if (settlement) await settle(tx, work, revision, settlement);
              await tx
                .update(materializationJobs)
                .set({
                  ...(rescheduled(row, work)
                    ? fresh
                    : work.attempts >= options.maxAttempts
                      ? { status: 'quarantined' }
                      : { status: 'pending', availableAt: retryDelay(work.attempts) }),
                  leaseId: null,
                  ...(settlement ? { revision } : {}),
                })
                .where(leased(work));
            })
          ),
        deferred: (work, retryAt) =>
          run('defer', (db) =>
            db.transaction(async (tx) => {
              const row = await lockLeased(tx, work);
              if (!row) return;
              await tx
                .update(materializationJobs)
                .set({
                  ...(rescheduled(row, work)
                    ? fresh
                    : {
                        status: 'pending',
                        attempts: Math.max(0, row.attempts - 1),
                        availableAt: new Date(retryAt),
                      }),
                  leaseId: null,
                })
                .where(leased(work));
            })
          ),
        pendingAlerts: (applicationIds) =>
          run('pending-alerts', async (db) => {
            const unnotified = and(
              eq(materializationJobs.status, 'quarantined'),
              isNull(materializationJobs.notifiedAt)
            );
            const [{ unroutable } = { unroutable: 0 }] = await db
              .select({ unroutable: sql<number>`count(*)::int` })
              .from(materializationJobs)
              .where(
                applicationIds.length === 0
                  ? unnotified
                  : and(
                      unnotified,
                      notInArray(materializationJobs.applicationId, [...applicationIds])
                    )
              );
            if (applicationIds.length === 0) return { alerts: [], unroutable };
            const rows = await db
              .select()
              .from(materializationJobs)
              .where(
                and(unnotified, inArray(materializationJobs.applicationId, [...applicationIds]))
              )
              .orderBy(asc(materializationJobs.availableAt), asc(materializationJobs.assetId))
              .limit(100);
            const alerts: MaterializationAlert[] = rows.map((row) => ({
              assetId: row.assetId,
              applicationId: row.applicationId,
              notificationId: row.notificationId,
              ...(row.context ? { context: row.context } : {}),
            }));
            return { alerts, unroutable };
          }),
        announce: (limit) =>
          run('announce', (db) =>
            db.transaction(async (tx) => {
              const [sweep] = await tx
                .select()
                .from(deliveryAnnouncements)
                .where(
                  and(eq(deliveryAnnouncements.id, 1), eq(deliveryAnnouncements.status, 'pending'))
                )
                .for('update', { skipLocked: true });
              if (!sweep) return 0;
              // Asset locks come first and in Asset order, as every Source change takes them.
              const page = await tx
                .select({ assetId: ownedAssets.id })
                .from(ownedAssets)
                .innerJoin(assetSourceState, eq(assetSourceState.assetId, ownedAssets.id))
                .where(and(isNull(ownedAssets.deletedAt), sql`${ownedAssets.id} > ${sweep.after}`))
                .orderBy(asc(ownedAssets.id))
                .limit(limit)
                .for('update', { of: ownedAssets });
              const ids = page.map((row) => row.assetId);
              if (ids.length > 0)
                await tx
                  .update(assetSourceState)
                  .set({
                    state: sql`jsonb_set(${assetSourceState.state}, '{deliveryRevision}', to_jsonb(((${assetSourceState.state}->>'deliveryRevision')::numeric + 1)::text))`,
                  })
                  .where(
                    and(
                      inArray(assetSourceState.assetId, ids),
                      // Zero stays reserved for an Asset that never accepted a Source.
                      sql`${assetSourceState.state}->>'deliveryRevision' <> '0'`
                    )
                  );
              await tx
                .update(deliveryAnnouncements)
                .set({
                  after: ids.at(-1) ?? sweep.after,
                  status: ids.length < limit ? 'announced' : 'pending',
                })
                .where(eq(deliveryAnnouncements.id, 1));
              return ids.length;
            })
          ),
        outcomes: (assetId) =>
          run('outcomes', async (db) =>
            (
              await db
                .select()
                .from(materializationOutcomes)
                .where(eq(materializationOutcomes.assetId, assetId))
                .orderBy(asc(materializationOutcomes.target))
            ).map(reportOfRow)
          ),
        alerted: (alert) =>
          run('confirm-alert', async (db) => {
            await db
              .update(materializationJobs)
              .set({ notifiedAt: new Date() })
              .where(
                and(
                  eq(materializationJobs.assetId, alert.assetId),
                  eq(materializationJobs.notificationId, alert.notificationId),
                  eq(materializationJobs.status, 'quarantined')
                )
              );
          }),
      };
      return MaterializationStore.of(store);
    })
  );
}
