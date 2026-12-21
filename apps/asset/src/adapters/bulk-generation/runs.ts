import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import {
  type BulkGenerationStorePort,
  dispatches,
  type RunWork,
} from '../../capabilities/bulk-generation/index.js';
import {
  bulkGenerationPlans,
  bulkGenerationRequests,
  bulkGenerationRunFiles,
  bulkGenerationRuns,
  materializationJobs,
  materializationOutcomes,
} from '../../db/schema.js';
import { currentTraceContext } from '../telemetry/index.js';
import {
  activeRevision,
  BulkGenerationPersistenceError,
  type Persist,
  scopeSchema,
  type Transaction,
} from './persistence.js';
import {
  blockingRun,
  dispatchFiles,
  failureReason,
  failureSchema,
  finishOrRenew,
  leasedRun,
  overlapping,
  runOfRow,
  runWorkOf,
  controlLock,
} from './run-rows.js';

type RunOperations = Pick<
  BulkGenerationStorePort,
  | 'start'
  | 'readRun'
  | 'runOf'
  | 'claimRun'
  | 'settle'
  | 'dispatch'
  | 'releaseRun'
  | 'pendingAlerts'
  | 'alerted'
>;

const runClaimLost = () =>
  new BulkGenerationPersistenceError({ message: 'Bulk generation run claim lost' });
async function lockRun(tx: Transaction, work: RunWork) {
  const [row] = await tx.select().from(bulkGenerationRuns).where(leasedRun(work)).for('update');
  if (!row) throw runClaimLost();
  return row;
}

/** Run persistence. `leaseMs` covers one bounded run pass; every recorded step renews it. */
export function runOperations(run: Persist, leaseMs: number): RunOperations {
  return {
    start: (draft) =>
      run('start', (db) =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${controlLock})`);
          const [recorded] = await tx
            .select()
            .from(bulkGenerationRequests)
            .where(eq(bulkGenerationRequests.idempotencyKey, draft.idempotencyKey));
          if (recorded) {
            const [row] =
              recorded.request === draft.request
                ? await tx
                    .select()
                    .from(bulkGenerationRuns)
                    .where(eq(bulkGenerationRuns.id, recorded.resourceId))
                : [];
            return row
              ? ({ kind: 'replayed', run: runOfRow(row) } as const)
              : ({ kind: 'idempotency-conflict' } as const);
          }
          const [plan] = await tx
            .select()
            .from(bulkGenerationPlans)
            .where(eq(bulkGenerationPlans.id, draft.planId));
          if (!plan) return { kind: 'plan-not-found' } as const;
          const remember = (runId: string) =>
            tx.insert(bulkGenerationRequests).values({
              idempotencyKey: draft.idempotencyKey,
              request: draft.request,
              resourceId: runId,
            });
          const [existing] = await tx
            .select()
            .from(bulkGenerationRuns)
            .where(eq(bulkGenerationRuns.planId, draft.planId));
          if (existing) {
            await remember(existing.id);
            return { kind: 'already-started', run: runOfRow(existing) } as const;
          }
          if (plan.state !== 'planned') return { kind: 'plan-not-ready' } as const;
          if ((await activeRevision(tx)) !== plan.revision)
            return { kind: 'configuration-changed' } as const;
          const scope = scopeSchema.parse(plan.scope);
          const [overlap] = await tx
            .select({ id: bulkGenerationRuns.id })
            .from(bulkGenerationRuns)
            .where(and(blockingRun, overlapping(scope)))
            .orderBy(asc(bulkGenerationRuns.createdAt), asc(bulkGenerationRuns.id))
            .limit(1);
          if (overlap) return { kind: 'overlapping-run', runId: overlap.id } as const;
          const [row] = await tx
            .insert(bulkGenerationRuns)
            .values({
              id: draft.runId,
              planId: plan.id,
              revision: plan.revision,
              scope,
              highWaterMark: plan.highWaterMark,
              assets: plan.assets,
            })
            .returning();
          if (!row) throw new BulkGenerationPersistenceError({ message: 'Run not created' });
          await remember(row.id);
          return { kind: 'started', run: runOfRow(row) } as const;
        })
      ),
    readRun: (runId, limit) =>
      run('read-run', (db) =>
        db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(bulkGenerationRuns)
            .where(eq(bulkGenerationRuns.id, runId));
          if (!row) return undefined;
          const filesIn = (status: string) =>
            tx
              .select()
              .from(bulkGenerationRunFiles)
              .where(
                and(
                  eq(bulkGenerationRunFiles.runId, runId),
                  eq(bulkGenerationRunFiles.status, status)
                )
              )
              .orderBy(
                asc(bulkGenerationRunFiles.dispatchedAt),
                asc(bulkGenerationRunFiles.assetId)
              )
              .limit(limit);
          const running = await filesIn('running');
          const failed = await filesIn('failed');
          return {
            run: runOfRow(row),
            activeRevision: await activeRevision(tx),
            running: running.map((file) => ({
              assetId: file.assetId,
              dispatchedAt: file.dispatchedAt,
            })),
            failures: failed.map((file) => ({
              assetId: file.assetId,
              failedAt: file.settledAt ?? file.dispatchedAt,
              failure: failureSchema.parse(file.failure),
            })),
          };
        })
      ),
    runOf: (planId) =>
      run('run-of', async (db) => {
        const [row] = await db
          .select({ id: bulkGenerationRuns.id })
          .from(bulkGenerationRuns)
          .where(eq(bulkGenerationRuns.planId, planId));
        return row?.id;
      }),
    claimRun: (revision) =>
      run('claim-run', (db) =>
        db.transaction(async (tx) => {
          // A replica with another configuration never executes.
          if ((await activeRevision(tx)) !== revision) return undefined;
          const now = new Date();
          const [row] = await tx
            .select()
            .from(bulkGenerationRuns)
            .where(
              and(
                lte(bulkGenerationRuns.availableAt, now),
                or(
                  and(
                    inArray(bulkGenerationRuns.state, ['planned', 'running', 'pausing']),
                    eq(bulkGenerationRuns.revision, revision)
                  ),
                  // Files dispatched before a replan still settle, under any revision.
                  and(
                    eq(bulkGenerationRuns.state, 'needs-replan'),
                    sql`EXISTS (SELECT 1 FROM ${bulkGenerationRunFiles} WHERE ${bulkGenerationRunFiles.runId} = ${bulkGenerationRuns.id} AND ${bulkGenerationRunFiles.status} = 'running')`
                  )
                )
              )
            )
            .orderBy(asc(bulkGenerationRuns.availableAt), asc(bulkGenerationRuns.id))
            .limit(1)
            .for('update', { skipLocked: true });
          if (!row) return undefined;
          const leaseId = randomUUID();
          await tx
            .update(bulkGenerationRuns)
            .set({ leaseId, availableAt: new Date(now.getTime() + leaseMs) })
            .where(eq(bulkGenerationRuns.id, row.id));
          return runWorkOf(tx, row, leaseId);
        })
      ),
    settle: (work) =>
      run('settle', (db) =>
        db.transaction(async (tx) => {
          await lockRun(tx, work);
          const files = await tx
            .select({
              assetId: bulkGenerationRunFiles.assetId,
              scheduled: bulkGenerationRunFiles.generation,
              generation: materializationJobs.generation,
              status: materializationJobs.status,
            })
            .from(bulkGenerationRunFiles)
            .leftJoin(
              materializationJobs,
              eq(materializationJobs.assetId, bulkGenerationRunFiles.assetId)
            )
            .where(
              and(
                eq(bulkGenerationRunFiles.runId, work.runId),
                eq(bulkGenerationRunFiles.status, 'running')
              )
            );
          // Generation scheduled since dispatch must finish too; a missing job has no work.
          const finished = files.filter(
            (file) =>
              file.generation === null ||
              (file.generation >= file.scheduled &&
                ['completed', 'quarantined', 'obsolete'].includes(file.status ?? ''))
          );
          const failed = finished.filter((file) => file.status === 'quarantined');
          const completed = finished
            .filter((file) => file.status !== 'quarantined')
            .map((file) => file.assetId);
          const settledAt = new Date();
          if (completed.length > 0)
            await tx
              .update(bulkGenerationRunFiles)
              .set({ status: 'completed', settledAt })
              .where(
                and(
                  eq(bulkGenerationRunFiles.runId, work.runId),
                  inArray(bulkGenerationRunFiles.assetId, completed)
                )
              );
          const outcomes =
            failed.length === 0
              ? []
              : await tx
                  .select()
                  .from(materializationOutcomes)
                  .where(
                    and(
                      inArray(
                        materializationOutcomes.assetId,
                        failed.map((file) => file.assetId)
                      ),
                      eq(materializationOutcomes.kind, 'failed')
                    )
                  )
                  .orderBy(asc(materializationOutcomes.target));
          for (const { assetId } of failed) {
            const targets = outcomes
              .filter((outcome) => outcome.assetId === assetId)
              .map((outcome) => ({
                target: outcome.target,
                reason: failureReason.parse(outcome.reason),
              }));
            await tx
              .update(bulkGenerationRunFiles)
              .set({
                status: 'failed',
                settledAt,
                failure: targets.length > 0 ? { kind: 'targets', targets } : { kind: 'exhausted' },
              })
              .where(
                and(
                  eq(bulkGenerationRunFiles.runId, work.runId),
                  eq(bulkGenerationRunFiles.assetId, assetId)
                )
              );
          }
          await tx
            .update(bulkGenerationRuns)
            .set({
              completed: sql`${bulkGenerationRuns.completed} + ${completed.length}`,
              failed: sql`${bulkGenerationRuns.failed} + ${failed.length}`,
            })
            .where(leasedRun(work));
          const result = await finishOrRenew(tx, work, leaseMs);
          if (!result.row) throw runClaimLost();
          return {
            work: await runWorkOf(tx, result.row, work.leaseId),
            settled: finished.length,
            finished: result.finished,
          };
        })
      ),
    dispatch: (work, page) =>
      currentTraceContext.pipe(
        Effect.flatMap((traceContext) =>
          run('dispatch', (db) =>
            db.transaction(async (tx) => {
              const row = await lockRun(tx, work);
              if (!dispatches(row.state)) {
                // Paused or replaced since the claim: the run's next pass only settles.
                const [released] = await tx
                  .update(bulkGenerationRuns)
                  .set({ leaseId: null, availableAt: new Date() })
                  .where(leasedRun(work))
                  .returning();
                if (!released) throw runClaimLost();
                return { work: await runWorkOf(tx, released, work.leaseId), finished: true };
              }
              // A replayed or concurrent dispatch from a stale cursor never runs twice.
              if (row.cursor !== work.cursor || row.exhausted) throw runClaimLost();
              const dispatched = await dispatchFiles(tx, work.runId, page.assetIds, traceContext);
              await tx
                .update(bulkGenerationRuns)
                .set({
                  state: 'running',
                  cursor: page.cursor,
                  exhausted: page.done,
                  dispatched: sql`${bulkGenerationRuns.dispatched} + ${dispatched}`,
                  skipped: sql`${bulkGenerationRuns.skipped} + ${
                    page.skipped + page.assetIds.length - dispatched
                  }`,
                })
                .where(leasedRun(work));
              const result = await finishOrRenew(tx, work, leaseMs);
              if (!result.row) throw runClaimLost();
              return {
                work: await runWorkOf(tx, result.row, work.leaseId),
                finished: result.finished,
              };
            })
          )
        )
      ),
    releaseRun: (work) =>
      run('release-run', async (db) => {
        await db
          .update(bulkGenerationRuns)
          .set({ leaseId: null, availableAt: new Date() })
          .where(leasedRun(work));
      }),
    pendingAlerts: (applicationIds) =>
      run('pending-alerts', async (db) => {
        const unnotified = and(
          eq(bulkGenerationRunFiles.status, 'failed'),
          isNull(bulkGenerationRunFiles.notifiedAt)
        );
        const [{ unroutable } = { unroutable: 0 }] = await db
          .select({ unroutable: sql<number>`count(*)::int` })
          .from(bulkGenerationRunFiles)
          .where(
            applicationIds.length === 0
              ? unnotified
              : and(
                  unnotified,
                  notInArray(bulkGenerationRunFiles.applicationId, [...applicationIds])
                )
          );
        if (applicationIds.length === 0) return { alerts: [], unroutable };
        const rows = await db
          .select()
          .from(bulkGenerationRunFiles)
          .where(
            and(unnotified, inArray(bulkGenerationRunFiles.applicationId, [...applicationIds]))
          )
          .orderBy(asc(bulkGenerationRunFiles.settledAt), asc(bulkGenerationRunFiles.assetId))
          .limit(100);
        return {
          alerts: rows.map((row) => ({
            runId: row.runId,
            assetId: row.assetId,
            applicationId: row.applicationId,
            notificationId: row.notificationId,
          })),
          unroutable,
        };
      }),
    alerted: (alert) =>
      run('confirm-alert', async (db) => {
        await db
          .update(bulkGenerationRunFiles)
          .set({ notifiedAt: new Date() })
          .where(
            and(
              eq(bulkGenerationRunFiles.runId, alert.runId),
              eq(bulkGenerationRunFiles.assetId, alert.assetId),
              eq(bulkGenerationRunFiles.notificationId, alert.notificationId)
            )
          );
      }),
  };
}
