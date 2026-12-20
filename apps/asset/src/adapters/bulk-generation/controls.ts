import { and, eq, sql } from 'drizzle-orm';
import {
  type BulkGenerationStorePort,
  type ControlOutcome,
  controlTransition,
  finished,
} from '../../capabilities/bulk-generation/index.js';
import {
  bulkGenerationRequests,
  bulkGenerationRunFiles,
  bulkGenerationRuns,
} from '../../db/schema.js';
import type { Persist, Transaction } from './persistence.js';
import { controlLock, runOfRow } from './run-rows.js';

type Draft = Parameters<BulkGenerationStorePort['pause']>[0];

/** Pauses or resumes the run under an idempotency record. Leases stay with their holder: a
 * holder that finds the run paused or replaced dispatches nothing and releases it. */
async function control(
  tx: Transaction,
  operation: 'pause' | 'resume',
  draft: Draft
): Promise<ControlOutcome> {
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
    return row ? { kind: 'replayed', run: runOfRow(row) } : { kind: 'idempotency-conflict' };
  }
  const [row] = await tx
    .select()
    .from(bulkGenerationRuns)
    .where(eq(bulkGenerationRuns.id, draft.runId))
    .for('update');
  if (!row) return { kind: 'run-not-found' };
  let run = runOfRow(row);
  if (finished(run.state)) return { kind: 'run-finished' };
  const next = controlTransition(
    operation,
    { state: run.state, cursor: run.cursor, dispatched: run.progress.dispatched },
    await running(tx, row.id)
  );
  if (next === 'needs-replan') return { kind: 'needs-replan' };
  if (next !== 'unchanged') {
    const [updated] = await tx
      .update(bulkGenerationRuns)
      .set({ state: next })
      .where(eq(bulkGenerationRuns.id, row.id))
      .returning();
    if (updated) run = runOfRow(updated);
  }
  await tx.insert(bulkGenerationRequests).values({
    idempotencyKey: draft.idempotencyKey,
    request: draft.request,
    resourceId: row.id,
  });
  return { kind: next === 'unchanged' ? 'unchanged' : 'changed', run };
}

async function running(tx: Transaction, runId: string) {
  const [file] = await tx
    .select({ runId: bulkGenerationRunFiles.runId })
    .from(bulkGenerationRunFiles)
    .where(
      and(eq(bulkGenerationRunFiles.runId, runId), eq(bulkGenerationRunFiles.status, 'running'))
    )
    .limit(1);
  return file !== undefined;
}

export function controlOperations(run: Persist): Pick<BulkGenerationStorePort, 'pause' | 'resume'> {
  return {
    pause: (draft) => run('pause', (db) => db.transaction((tx) => control(tx, 'pause', draft))),
    resume: (draft) => run('resume', (db) => db.transaction((tx) => control(tx, 'resume', draft))),
  };
}
