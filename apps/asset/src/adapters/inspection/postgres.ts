import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, inArray, isNull, lte, notInArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Effect, Layer } from 'effect';
import { Pool } from 'pg';
import {
  type InspectedAsset,
  type InspectionAlert,
  InspectionFailure,
  InspectionStore,
  type InspectionStorePort,
  type InspectionWork,
  type SourceInspection,
} from '../../capabilities/inspection/index.js';
import {
  assetSourceState,
  immutableSources,
  ownedAssets,
  sourceInspections,
} from '../../db/schema.js';

interface Options {
  readonly databaseUrl: string;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly leaseMs: number;
}
type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Row = typeof sourceInspections.$inferSelect;

/** Locks the Asset serialization boundary shared with Source membership changes. */
async function lockActiveSource(tx: Transaction, assetId: string, sourceId: string) {
  const [asset] = await tx
    .select({ deletedAt: ownedAssets.deletedAt })
    .from(ownedAssets)
    .where(eq(ownedAssets.id, assetId))
    .for('update');
  const [record] = await tx
    .select()
    .from(assetSourceState)
    .where(eq(assetSourceState.assetId, assetId));
  const active =
    !!asset &&
    asset.deletedAt === null &&
    !!record?.state.sources.some((source) => source.sourceId === sourceId);
  return { active, record };
}
/** Facts of a Source that is still active on a live Asset, without taking the Asset lock. */
async function activeSourceFacts(tx: Transaction, sourceId: string) {
  const [current] = await tx
    .select({ facts: immutableSources.facts })
    .from(immutableSources)
    .innerJoin(ownedAssets, eq(ownedAssets.id, immutableSources.assetId))
    .innerJoin(assetSourceState, eq(assetSourceState.assetId, immutableSources.assetId))
    .where(
      and(
        eq(immutableSources.id, sourceId),
        isNull(ownedAssets.deletedAt),
        sql`${assetSourceState.state}->'sources' @> ${JSON.stringify([{ sourceId }])}::jsonb`
      )
    );
  return current?.facts;
}
async function advanceDeliveryRevision(
  tx: Transaction,
  record: typeof assetSourceState.$inferSelect | undefined
) {
  if (!record) throw new Error('Active Source requires Asset state');
  const state = {
    ...record.state,
    deliveryRevision: (BigInt(record.state.deliveryRevision) + 1n).toString(),
  };
  await tx
    .update(assetSourceState)
    .set({ state })
    .where(eq(assetSourceState.assetId, record.assetId));
}
function inspectionOf(row: Row | undefined): SourceInspection {
  if (!row) return { status: 'pending', facts: null };
  switch (row.status) {
    case 'inspected':
    case 'uninspectable':
      return { status: row.status, facts: row.facts };
    case 'quarantined':
      return { status: 'failed', facts: row.facts };
    default:
      return { status: 'pending', retryAt: row.availableAt.getTime(), facts: row.facts };
  }
}

export function inspectionPostgresLayer(options: Options) {
  return Layer.effect(
    InspectionStore,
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
            logs.getLogger('asset.inspection').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle inspection database connection failed',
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
                throw new Error('Inspection persistence cancelled');
              }
              return await work(drizzle(client));
            } finally {
              deadline.removeEventListener('abort', abort);
              if (!released) client.release(failed);
              client.off('error', onError);
            }
          },
          catch: (cause) => new InspectionFailure({ operation, cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Inspection persistence failed', { operation, cause: error.cause })
          ),
          Effect.withSpan(`asset.inspection.database.${operation}`)
        );
      const leased = (work: InspectionWork) =>
        and(
          eq(sourceInspections.sourceId, work.sourceId),
          eq(sourceInspections.leaseId, work.leaseId),
          eq(sourceInspections.status, 'inspecting')
        );
      const store: InspectionStorePort = {
        describe: (assetId) =>
          run('describe', (db) =>
            db.transaction(
              async (tx): Promise<InspectedAsset | null> => {
                const [asset] = await tx
                  .select({ deletedAt: ownedAssets.deletedAt })
                  .from(ownedAssets)
                  .where(eq(ownedAssets.id, assetId));
                if (!asset || asset.deletedAt !== null) return null;
                const [record] = await tx
                  .select()
                  .from(assetSourceState)
                  .where(eq(assetSourceState.assetId, assetId));
                const sources = record?.state.sources ?? [];
                const rows =
                  sources.length === 0
                    ? []
                    : await tx
                        .select()
                        .from(sourceInspections)
                        .where(
                          inArray(
                            sourceInspections.sourceId,
                            sources.map((source) => source.sourceId)
                          )
                        );
                return {
                  assetId,
                  deliveryRevision: record?.state.deliveryRevision ?? '0',
                  defaultSourceId: record?.state.defaultSourceId ?? null,
                  sources: sources.map((source) => ({
                    sourceId: source.sourceId,
                    facts: source.facts,
                    inspection: inspectionOf(rows.find((row) => row.sourceId === source.sourceId)),
                  })),
                };
              },
              { isolationLevel: 'repeatable read', accessMode: 'read only' }
            )
          ),
        claim: (limit) =>
          run('claim', (db) =>
            db.transaction(async (tx) => {
              const now = new Date();
              // An expired final lease is exhausted, not silently retried forever. Withdrawn
              // Sources become obsolete instead, so operators are never asked to recover them.
              const exhausted = await tx
                .select({ sourceId: sourceInspections.sourceId })
                .from(sourceInspections)
                .where(
                  and(
                    eq(sourceInspections.status, 'inspecting'),
                    lte(sourceInspections.availableAt, now),
                    sql`${sourceInspections.attempts} >= ${options.maxAttempts}`
                  )
                )
                .for('update', { skipLocked: true });
              for (const { sourceId } of exhausted)
                await tx
                  .update(sourceInspections)
                  .set({
                    status: (await activeSourceFacts(tx, sourceId)) ? 'quarantined' : 'obsolete',
                    leaseId: null,
                  })
                  .where(eq(sourceInspections.sourceId, sourceId));
              const claimed: InspectionWork[] = [];
              // Obsolete rows are retired and skipped so they never delay live work.
              while (claimed.length < limit) {
                const rows = await tx
                  .select()
                  .from(sourceInspections)
                  .where(
                    and(
                      inArray(sourceInspections.status, ['pending', 'inspecting']),
                      lte(sourceInspections.availableAt, now),
                      sql`${sourceInspections.attempts} < ${options.maxAttempts}`
                    )
                  )
                  .orderBy(asc(sourceInspections.availableAt))
                  .limit(limit - claimed.length)
                  .for('update', { skipLocked: true });
                if (rows.length === 0) break;
                for (const row of rows) {
                  const facts = await activeSourceFacts(tx, row.sourceId);
                  if (!facts) {
                    await tx
                      .update(sourceInspections)
                      .set({ status: 'obsolete', leaseId: null })
                      .where(eq(sourceInspections.sourceId, row.sourceId));
                    continue;
                  }
                  const leaseId = randomUUID();
                  await tx
                    .update(sourceInspections)
                    .set({
                      status: 'inspecting',
                      leaseId,
                      attempts: row.attempts + 1,
                      availableAt: new Date(now.getTime() + options.leaseMs),
                    })
                    .where(eq(sourceInspections.sourceId, row.sourceId));
                  claimed.push({
                    id: row.sourceId,
                    assetId: row.assetId,
                    sourceId: row.sourceId,
                    facts,
                    leaseId,
                    attempts: row.attempts + 1,
                    ...(row.context ? { context: row.context } : {}),
                  });
                }
              }
              return claimed;
            })
          ),
        completed: (work, outcome) =>
          run('complete', (db) =>
            db.transaction(async (tx) => {
              const { active, record } = await lockActiveSource(tx, work.assetId, work.sourceId);
              const [row] = await tx
                .select()
                .from(sourceInspections)
                .where(leased(work))
                .for('update');
              if (!row) return;
              if (!active) {
                await tx
                  .update(sourceInspections)
                  .set({ status: 'obsolete', leaseId: null })
                  .where(leased(work));
                return;
              }
              const facts = outcome.kind === 'inspected' ? outcome.facts : row.facts;
              await tx
                .update(sourceInspections)
                .set({ status: outcome.kind, facts, leaseId: null })
                .where(leased(work));
              if (!isDeepStrictEqual(facts, row.facts)) await advanceDeliveryRevision(tx, record);
            })
          ),
        failed: (work) =>
          run('fail', (db) =>
            db.transaction(async (tx) => {
              const { active } = await lockActiveSource(tx, work.assetId, work.sourceId);
              await tx
                .update(sourceInspections)
                .set({
                  status: !active
                    ? 'obsolete'
                    : work.attempts >= options.maxAttempts
                      ? 'quarantined'
                      : 'pending',
                  leaseId: null,
                  availableAt: new Date(
                    Date.now() + Math.min(30000, options.retryDelayMs * 2 ** (work.attempts - 1))
                  ),
                })
                .where(leased(work));
            })
          ),
        pendingAlerts: (applicationIds) =>
          run('pending-alerts', (db) =>
            db.transaction(async (tx) => {
              const unnotified = and(
                eq(sourceInspections.status, 'quarantined'),
                isNull(sourceInspections.notifiedAt)
              );
              const stranded = await tx
                .select({ sourceId: sourceInspections.sourceId })
                .from(sourceInspections)
                .where(
                  applicationIds.length === 0
                    ? unnotified
                    : and(
                        unnotified,
                        notInArray(sourceInspections.applicationId, [...applicationIds])
                      )
                )
                .for('update', { skipLocked: true });
              let unroutable = 0;
              for (const { sourceId } of stranded) {
                // Withdrawn Sources need no recovery, so they never keep the worker unhealthy.
                if (await activeSourceFacts(tx, sourceId)) unroutable++;
                else
                  await tx
                    .update(sourceInspections)
                    .set({ status: 'obsolete' })
                    .where(eq(sourceInspections.sourceId, sourceId));
              }
              if (applicationIds.length === 0) return { alerts: [], unroutable };
              const rows = await tx
                .select()
                .from(sourceInspections)
                .where(
                  and(unnotified, inArray(sourceInspections.applicationId, [...applicationIds]))
                )
                .orderBy(asc(sourceInspections.availableAt), asc(sourceInspections.sourceId))
                .limit(100)
                .for('update', { skipLocked: true });
              const alerts: InspectionAlert[] = [];
              for (const row of rows) {
                // A Source withdrawn after quarantine needs no recovery.
                if (!(await activeSourceFacts(tx, row.sourceId))) {
                  await tx
                    .update(sourceInspections)
                    .set({ status: 'obsolete' })
                    .where(eq(sourceInspections.sourceId, row.sourceId));
                  continue;
                }
                alerts.push({
                  id: row.sourceId,
                  assetId: row.assetId,
                  sourceId: row.sourceId,
                  applicationId: row.applicationId,
                  notificationId: row.notificationId,
                  ...(row.context ? { context: row.context } : {}),
                });
              }
              return { alerts, unroutable };
            })
          ),
        alerted: (alert) =>
          run('confirm-alert', async (db) => {
            await db
              .update(sourceInspections)
              .set({ notifiedAt: new Date() })
              .where(
                and(
                  eq(sourceInspections.sourceId, alert.sourceId),
                  eq(sourceInspections.notificationId, alert.notificationId),
                  eq(sourceInspections.status, 'quarantined')
                )
              );
          }),
        recover: (sourceId, recovery) =>
          run('recover', (db) =>
            db.transaction(async (tx) => {
              const [located] = await tx
                .select({ assetId: sourceInspections.assetId })
                .from(sourceInspections)
                .where(eq(sourceInspections.sourceId, sourceId));
              if (!located) return false;
              const { active, record } = await lockActiveSource(tx, located.assetId, sourceId);
              const [row] = await tx
                .select()
                .from(sourceInspections)
                .where(eq(sourceInspections.sourceId, sourceId))
                .for('update');
              if (!active || !row || ['pending', 'inspecting', 'obsolete'].includes(row.status))
                return false;
              const invalidate = recovery?.invalidate === true && row.facts !== null;
              await tx
                .update(sourceInspections)
                .set({
                  status: 'pending',
                  attempts: 0,
                  availableAt: new Date(),
                  leaseId: null,
                  notifiedAt: null,
                  notificationId: randomUUID(),
                  ...(invalidate ? { facts: null } : {}),
                })
                .where(eq(sourceInspections.sourceId, sourceId));
              if (invalidate) await advanceDeliveryRevision(tx, record);
              return true;
            })
          ),
      };
      return InspectionStore.of(store);
    })
  );
}
