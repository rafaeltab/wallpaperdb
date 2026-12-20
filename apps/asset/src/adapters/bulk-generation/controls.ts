import { and, eq, sql } from 'drizzle-orm';
import type {
  BulkGenerationStorePort,
  ControlOutcome,
} from '../../capabilities/bulk-generation/index.js';
import {
  bulkGenerationRequests,
  bulkGenerationRunFiles,
  bulkGenerationRuns,
} from '../../db/schema.js';
import type { Persist, Transaction } from './persistence.js';
import { controlLock, dispatchingStates, runOfRow } from './run-rows.js';

type Row = typeof bulkGenerationRuns.$inferSelect;
type Draft = Parameters<BulkGenerationStorePort['pause']>[0];
const finishedStates = ['completed', 'completed-with-failures'];

/** Moves the run under an idempotency record. `move` returns the run's next state, or the
 * outcome when it does not move. Leases stay with their holder: a holder that finds the run
 * paused or replaced dispatches nothing and releases it. */
async function control(
  tx: Transaction,
  draft: Draft,
  move: (row: Row) => Promise<Row['state'] | ControlOutcome>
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
  if (finishedStates.includes(row.state)) return { kind: 'run-finished' };
  const next = await move(row);
  if (typeof next !== 'string' && next.kind !== 'unchanged') return next;
  let run = runOfRow(row);
  if (typeof next === 'string') {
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
  return { kind: typeof next === 'string' ? 'changed' : 'unchanged', run };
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

/** Pausing and resuming runs. */
export function controlOperations(run: Persist): Pick<BulkGenerationStorePort, 'pause' | 'resume'> {
  return {
    pause: (draft) =>
      run('pause', (db) =>
        db.transaction((tx) =>
          control(tx, draft, async (row) => {
            if (row.state === 'needs-replan') return { kind: 'needs-replan' };
            if (!dispatchingStates.includes(row.state))
              return { kind: 'unchanged', run: runOfRow(row) };
            return (await running(tx, row.id)) ? 'pausing' : 'paused';
          })
        )
      ),
    resume: (draft) =>
      run('resume', (db) =>
        db.transaction((tx) =>
          control(tx, draft, async (row) => {
            if (dispatchingStates.includes(row.state))
              return { kind: 'unchanged', run: runOfRow(row) };
            // Activating another revision replaced the run; resuming never rebinds it.
            if (row.state === 'needs-replan') return { kind: 'needs-replan' };
            return row.cursor > 0 || row.dispatched > 0 ? 'running' : 'planned';
          })
        )
      ),
  };
}
