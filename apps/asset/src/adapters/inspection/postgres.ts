import { databaseFailure } from '@wallpaperdb/telemetry';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, inArray, isNull, lte, notInArray, type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Cause, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import {
  type InspectedAsset,
  type InspectionAlert,
  InspectionFailure,
  InspectionStore,
  type InspectionStorePort,
  type InspectionWork,
} from '../../capabilities/inspection/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import {
  assetSourceState,
  immutableSources,
  ownedAssets,
  sourceInspections,
} from '../../db/schema.js';
import {
  type AnnouncedSupport,
  announceCapabilities,
  type DescribedSupport,
  describeSupport,
} from '../announcement-rows/index.js';
import { inspectedAsset } from '../inspection-rows/index.js';
import { scheduleMaterialization } from '../materialization-rows/index.js';

interface Options extends AnnouncedSupport {
  readonly databaseUrl: string;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly leaseMs: number;
}
type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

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
/** The inspected Source is still a member of a live Asset. */
const activeSource = sql`EXISTS (
  SELECT 1 FROM ${immutableSources}
  JOIN ${ownedAssets} ON ${ownedAssets.id} = ${immutableSources.assetId}
  JOIN ${assetSourceState} ON ${assetSourceState.assetId} = ${immutableSources.assetId}
  WHERE ${immutableSources.id} = ${sourceInspections.sourceId}
    AND ${ownedAssets.deletedAt} IS NULL
    AND ${assetSourceState.state}->'sources' @> jsonb_build_array(
      jsonb_build_object('sourceId', (${sourceInspections.sourceId})::text)
    )
)`;
const staleCleanupLimit = 100;
class InspectionPersistenceError extends Data.TaggedError('InspectionPersistenceError')<{
  readonly message: string;
}> {}
/** Retires inspection work that no longer concerns an active Source. */
async function retire(tx: Transaction, where: SQL) {
  await tx.update(sourceInspections).set({ status: 'obsolete', leaseId: null }).where(where);
}
/** Changed facts change what the Asset delivers, so the new revision is announced with them. */
async function advanceDeliveryRevision(
  tx: Transaction,
  record: typeof assetSourceState.$inferSelect | undefined,
  support: DescribedSupport,
  context: CommandContext | null
) {
  if (!record)
    throw new InspectionPersistenceError({ message: 'Active Source requires Asset state' });
  const state = {
    ...record.state,
    deliveryRevision: (BigInt(record.state.deliveryRevision) + 1n).toString(),
  };
  await tx
    .update(assetSourceState)
    .set({ state })
    .where(eq(assetSourceState.assetId, record.assetId));
  await announceCapabilities(tx, state, support, context ?? undefined);
}

export function inspectionPostgresLayer(options: Options) {
  return Layer.effect(
    InspectionStore,
    Effect.gen(function* () {
      const support = yield* describeSupport(options);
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
                throw new InspectionPersistenceError({
                  message: 'Inspection persistence cancelled',
                });
              }
              return await work(drizzle(client));
            } finally {
              deadline.removeEventListener('abort', abort);
              if (!released) client.release(failed);
              client.off('error', onError);
            }
          },
          catch: (cause) => new InspectionFailure({ operation, cause: databaseFailure(cause) }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Inspection persistence failed', { operation }, Cause.fail(error))
          ),
          Effect.withSpan(`asset.inspection.database.${operation}`)
        );
      const leased = (work: InspectionWork): SQL =>
        sql`${eq(sourceInspections.sourceId, work.sourceId)} AND ${eq(
          sourceInspections.leaseId,
          work.leaseId
        )} AND ${eq(sourceInspections.status, 'inspecting')}`;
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
                return inspectedAsset(tx, assetId, record?.state);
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
              const exhausted = sql`${eq(sourceInspections.status, 'inspecting')} AND ${lte(
                sourceInspections.availableAt,
                now
              )} AND ${sourceInspections.attempts} >= ${options.maxAttempts}`;
              await retire(tx, sql`${exhausted} AND NOT ${activeSource}`);
              await tx
                .update(sourceInspections)
                .set({ status: 'quarantined', leaseId: null })
                .where(exhausted);
              const due = and(
                inArray(sourceInspections.status, ['pending', 'inspecting']),
                lte(sourceInspections.availableAt, now),
                sql`${sourceInspections.attempts} < ${options.maxAttempts}`
              );
              const oldestDue = tx
                .select({ sourceId: sourceInspections.sourceId })
                .from(sourceInspections)
                .where(due)
                .orderBy(asc(sourceInspections.availableAt), asc(sourceInspections.sourceId))
                .limit(staleCleanupLimit);
              // Locks only stale rows, so other instances can still claim the live ones. Repeating
              // `due` here would let PostgreSQL start from the whole backlog instead of these rows.
              const stale = tx
                .select({ sourceId: sourceInspections.sourceId })
                .from(sourceInspections)
                .where(
                  and(inArray(sourceInspections.sourceId, oldestDue), sql`NOT ${activeSource}`)
                )
                .for('update', { skipLocked: true });
              await retire(tx, inArray(sourceInspections.sourceId, stale));
              const rows = await tx
                .select({ row: sourceInspections, facts: immutableSources.facts })
                .from(sourceInspections)
                .innerJoin(immutableSources, eq(immutableSources.id, sourceInspections.sourceId))
                .where(and(due, activeSource))
                .orderBy(asc(sourceInspections.availableAt), asc(sourceInspections.sourceId))
                .limit(limit)
                .for('update', { of: sourceInspections, skipLocked: true });
              const claimed: InspectionWork[] = [];
              for (const { row, facts } of rows) {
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
                await retire(tx, leased(work));
                return;
              }
              const facts = outcome.kind === 'inspected' ? outcome.facts : row.facts;
              await tx
                .update(sourceInspections)
                .set({ status: outcome.kind, facts, leaseId: null })
                .where(leased(work));
              const changed = !isDeepStrictEqual(facts, row.facts);
              // New facts or a conclusive refusal change what each target can select.
              if (changed || outcome.kind === 'uninspectable')
                await scheduleMaterialization(
                  tx,
                  work.assetId,
                  row.applicationId,
                  row.context ?? undefined
                );
              if (changed) await advanceDeliveryRevision(tx, record, support, row.context);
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
              const unnotified = sql`${eq(sourceInspections.status, 'quarantined')} AND ${isNull(
                sourceInspections.notifiedAt
              )}`;
              // Withdrawn Sources need no recovery: retire them in one statement so they never
              // reach operators or keep the worker unhealthy.
              await retire(tx, sql`${unnotified} AND NOT ${activeSource}`);
              const [{ unroutable } = { unroutable: 0 }] = await tx
                .select({ unroutable: sql<number>`count(*)::int` })
                .from(sourceInspections)
                .where(
                  applicationIds.length === 0
                    ? unnotified
                    : and(
                        unnotified,
                        notInArray(sourceInspections.applicationId, [...applicationIds])
                      )
                );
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
              const alerts: InspectionAlert[] = rows.map((row) => ({
                id: row.sourceId,
                assetId: row.assetId,
                sourceId: row.sourceId,
                applicationId: row.applicationId,
                notificationId: row.notificationId,
                ...(row.context ? { context: row.context } : {}),
              }));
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
              if (invalidate) await advanceDeliveryRevision(tx, record, support, row.context);
              return true;
            })
          ),
      };
      return InspectionStore.of(store);
    })
  );
}
