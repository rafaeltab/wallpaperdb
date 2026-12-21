import { and, asc, eq, inArray, isNull, notInArray, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  blockingRunStates,
  dispatchingRunStates,
  type FileFailure,
  finishedRunStates,
  type PlanScope,
  type Run,
  type RunWork,
  runStates,
} from '../../capabilities/bulk-generation/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import {
  bulkGenerationRunFiles,
  bulkGenerationRuns,
  materializationJobs,
  ownedAssets,
} from '../../db/schema.js';
import { scheduleMaterialization } from '../materialization-rows/index.js';
import { scopeSchema, type Transaction } from './persistence.js';

export const failureReason = z.enum([
  'output-limit-exceeded',
  'output-mismatch',
  'identity-conflict',
  'processing',
]);
export const failureSchema: z.ZodType<FileFailure> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('targets'),
    targets: z.array(z.object({ target: z.string(), reason: failureReason })),
  }),
  z.object({ kind: z.literal('exhausted') }),
]);
export const runOfRow = (row: typeof bulkGenerationRuns.$inferSelect): Run => ({
  runId: row.id,
  planId: row.planId,
  revision: row.revision,
  scope: scopeSchema.parse(row.scope),
  highWaterMark: row.highWaterMark,
  state: z.enum(runStates).parse(row.state),
  cursor: row.cursor,
  progress: {
    assets: row.assets,
    dispatched: row.dispatched,
    skipped: row.skipped,
    completed: row.completed,
    failed: row.failed,
  },
  createdAt: row.createdAt,
  ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
});
/** Serializes run starts and controls, so overlap and idempotency are decided against every
 * committed run. */
export const controlLock = 0x6275_6c6b;
const unfinishedRun = notInArray(bulkGenerationRuns.state, [...finishedRunStates]);
export const blockingRun = inArray(bulkGenerationRuns.state, [...blockingRunStates]);
export const leasedRun = (work: RunWork): SQL =>
  sql`${eq(bulkGenerationRuns.id, work.runId)} AND ${eq(
    bulkGenerationRuns.leaseId,
    work.leaseId
  )} AND ${unfinishedRun}`;
const textArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  )}]::text[]`;
/** The earliest unfinished run sharing an Asset with the scope: equal types or IDs always
 * overlap; types and IDs overlap through an existing Asset. */
export function overlapping(scope: PlanScope): SQL {
  const runIds = sql`${bulkGenerationRuns.scope}->'assetIds'`;
  const runTypes = sql`${bulkGenerationRuns.scope}->'assetTypes'`;
  const kind = sql`${bulkGenerationRuns.scope}->>'kind'`;
  if (scope.kind === 'asset-types') {
    const types = textArray(scope.assetTypes);
    return sql`(${kind} = 'asset-types' AND ${runTypes} ?| ${types}) OR (${kind} = 'asset-ids' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${runIds}) AS named(id)
      JOIN ${ownedAssets} ON ${ownedAssets.id} = named.id
      WHERE ${ownedAssets.deletedAt} IS NULL AND ${ownedAssets.assetType} = ANY(${types})))`;
  }
  const ids = textArray(scope.assetIds);
  return sql`(${kind} = 'asset-ids' AND ${runIds} ?| ${ids}) OR (${kind} = 'asset-types' AND EXISTS (
    SELECT 1 FROM ${ownedAssets}
    WHERE ${ownedAssets.id} = ANY(${ids}) AND ${ownedAssets.deletedAt} IS NULL
      AND ${runTypes} ? ${ownedAssets.assetType}))`;
}

async function runningFiles(tx: Transaction, runId: string) {
  const [{ running } = { running: 0 }] = await tx
    .select({ running: sql<number>`count(*)::int` })
    .from(bulkGenerationRunFiles)
    .where(
      and(eq(bulkGenerationRunFiles.runId, runId), eq(bulkGenerationRunFiles.status, 'running'))
    );
  return running;
}
export async function runWorkOf(
  tx: Transaction,
  row: typeof bulkGenerationRuns.$inferSelect,
  leaseId: string
): Promise<RunWork> {
  return {
    runId: row.id,
    leaseId,
    revision: row.revision,
    state: z.enum(runStates).parse(row.state),
    scope: scopeSchema.parse(row.scope),
    highWaterMark: row.highWaterMark,
    cursor: row.cursor,
    running: await runningFiles(tx, row.id),
    exhausted: row.exhausted,
  };
}
/** Schedules per-Asset generation of the Assets that exist and are not yet files of the run,
 * in Asset order, and records each as running at its scheduled generation. */
export async function dispatchFiles(
  tx: Transaction,
  runId: string,
  assetIds: readonly string[],
  traceContext?: Pick<CommandContext, 'traceparent' | 'tracestate'>
) {
  if (assetIds.length === 0) return 0;
  const known = await tx
    .select({ assetId: bulkGenerationRunFiles.assetId })
    .from(bulkGenerationRunFiles)
    .where(
      and(
        eq(bulkGenerationRunFiles.runId, runId),
        inArray(bulkGenerationRunFiles.assetId, [...assetIds])
      )
    );
  const fresh = assetIds.filter((assetId) => !known.some((file) => file.assetId === assetId));
  if (fresh.length === 0) return 0;
  const assets = await tx
    .select({ id: ownedAssets.id, applicationId: ownedAssets.applicationId })
    .from(ownedAssets)
    .where(and(inArray(ownedAssets.id, fresh), isNull(ownedAssets.deletedAt)))
    .orderBy(asc(ownedAssets.id));
  if (assets.length === 0) return 0;
  const context: CommandContext = {
    occurrence: { source: 'https://wallpaperdb/asset/bulk-generation', id: runId },
    correlationId: runId,
    ...traceContext,
  };
  for (const asset of assets)
    await scheduleMaterialization(tx, asset.id, asset.applicationId, context);
  const generations = await tx
    .select({ assetId: materializationJobs.assetId, generation: materializationJobs.generation })
    .from(materializationJobs)
    .where(
      inArray(
        materializationJobs.assetId,
        assets.map((asset) => asset.id)
      )
    );
  await tx.insert(bulkGenerationRunFiles).values(
    assets.map((asset) => ({
      runId,
      assetId: asset.id,
      applicationId: asset.applicationId,
      generation: generations.find((job) => job.assetId === asset.id)?.generation ?? 1,
    }))
  );
  return assets.length;
}
/** Once nothing runs, finishes an exhausted run, pauses a pausing one and releases one needing
 * a replan; otherwise renews the lease. */
export async function finishOrRenew(tx: Transaction, work: RunWork, leaseMs: number) {
  // A pausing run pauses even with nothing left: resuming it then completes it.
  const exhausted = sql`${bulkGenerationRuns.exhausted} AND ${inArray(bulkGenerationRuns.state, [...dispatchingRunStates])}`;
  const [finished] = await tx
    .update(bulkGenerationRuns)
    .set({
      state: sql`CASE
        WHEN ${exhausted} AND ${bulkGenerationRuns.failed} > 0 THEN 'completed-with-failures'
        WHEN ${exhausted} THEN 'completed'
        WHEN ${bulkGenerationRuns.state} = 'pausing' THEN 'paused'
        ELSE ${bulkGenerationRuns.state} END`,
      finishedAt: sql`CASE WHEN ${exhausted} THEN now() ELSE ${bulkGenerationRuns.finishedAt} END`,
      leaseId: null,
      availableAt: new Date(),
    })
    .where(
      and(
        leasedRun(work),
        sql`(${exhausted} OR ${bulkGenerationRuns.state} IN ('pausing', 'needs-replan'))`,
        sql`NOT EXISTS (SELECT 1 FROM ${bulkGenerationRunFiles} WHERE ${bulkGenerationRunFiles.runId} = ${work.runId} AND ${bulkGenerationRunFiles.status} = 'running')`
      )
    )
    .returning();
  if (finished) return { row: finished, finished: true };
  const [renewed] = await tx
    .update(bulkGenerationRuns)
    .set({ availableAt: new Date(Date.now() + leaseMs) })
    .where(leasedRun(work))
    .returning();
  return { row: renewed, finished: false };
}
