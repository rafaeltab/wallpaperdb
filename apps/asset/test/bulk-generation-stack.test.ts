import { randomUUID } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bulkGenerationPostgresLayer } from '../src/adapters/bulk-generation/index.js';
import {
  BulkGeneration,
  makeBulkGenerationLayer,
} from '../src/capabilities/bulk-generation/index.js';
import {
  authority,
  type MaterializationStack,
  photo,
  startMaterializationStack,
} from './fixtures/materialization-stack.js';
import { serviceCompositionTests } from './helpers/tags.js';

let stack: MaterializationStack;
beforeAll(async () => {
  stack = await startMaterializationStack('bulk-generation-stack');
}, 180000);
afterAll(async () => {
  await stack?.close();
});

/** A fresh Asset service's bulk generation, as after a restart. */
async function bulk<A>(use: (port: (typeof BulkGeneration)['Service']) => Promise<A>) {
  const runtime = ManagedRuntime.make(
    makeBulkGenerationLayer(authority.materialization, { runWindow: 1 }).pipe(
      Layer.provide(
        bulkGenerationPostgresLayer({
          databaseUrl: stack.postgres.getConnectionUri(),
          leaseMs: 30000,
        })
      )
    )
  );
  try {
    return await use(await runtime.runPromise(BulkGeneration));
  } finally {
    await runtime.dispose();
  }
}
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/** Assets accepted before their targets were generated: no outcomes and no per-Asset job. */
async function forgetGeneration(assetIds: readonly string[]) {
  await stack.pool.query('DELETE FROM materialization_outcomes WHERE asset_id = ANY($1::text[])', [
    assetIds,
  ]);
  await stack.pool.query('DELETE FROM materialization_jobs WHERE asset_id = ANY($1::text[])', [
    assetIds,
  ]);
}
/** Stored Source bytes that disagree with their recorded digest, as storage corruption does. */
async function corrupt(assetId: string) {
  await stack.pool.query(
    `UPDATE asset_source_state SET state = jsonb_set(state, '{sources}', (
       SELECT jsonb_agg(jsonb_set(source, '{facts,digest}', to_jsonb(repeat('0', 64))))
       FROM jsonb_array_elements(state->'sources') AS source))
     WHERE asset_id = $1`,
    [assetId]
  );
}

describe('bulk generation over real generation', serviceCompositionTests, () => {
  it('generates each file through per-Asset generation and shows a quarantined one', {
    timeout: 240000,
  }, async () => {
    const healthy = await stack.createWallpaper();
    const broken = await stack.createWallpaper();
    await stack.add(healthy, '0', await photo(1920, 1080));
    await stack.add(broken, '0', await photo(1920, 1080));
    await stack.reconcile();
    await forgetGeneration([healthy, broken]);
    await corrupt(broken);
    stack.hooks.written.length = 0;

    const planId = await bulk(async (port) => {
      const created = await run(
        port.plan({
          idempotencyKey: randomUUID(),
          scope: { kind: 'asset-ids', assetIds: [healthy, broken] },
        })
      );
      if (created.kind !== 'created') throw new Error('Expected a plan');
      while ((await run(port.advance())).progressed);
      return created.plan.planId;
    });
    const started = await bulk((port) => run(port.start({ idempotencyKey: randomUUID(), planId })));
    if (started.kind !== 'started') throw new Error('Expected a run');
    const { runId } = started.run;

    const read = () =>
      bulk(async (port) => {
        const outcome = await run(port.run(runId));
        if (outcome.kind !== 'run') throw new Error('Expected the run');
        return outcome;
      });
    for (let pass = 0; pass < 20; pass++) {
      // Each pass runs on a fresh service, so no progress lives in memory.
      await bulk((port) => run(port.execute()));
      await stack.materialize();
      if ((await read()).run.state !== 'running') break;
    }

    const outcome = await read();
    expect(outcome.run).toMatchObject({
      state: 'completed-with-failures',
      progress: { assets: 2, dispatched: 2, skipped: 0, completed: 1, failed: 1 },
    });
    expect(outcome.failures.map((file) => file.assetId)).toEqual([broken]);
    const reports = await stack.report(healthy);
    const stored = reports.flatMap(({ outcome }) =>
      outcome.kind === 'materialized' ? [outcome.materializedId] : []
    );
    expect(stored.length).toBeGreaterThan(0);
    expect([...stack.hooks.written].sort()).toEqual([...stored].sort());
    const { rows } = await stack.pool.query<{ asset_id: string; status: string }>(
      'SELECT asset_id, status FROM materialization_jobs WHERE asset_id = ANY($1::text[])',
      [[healthy, broken]]
    );
    expect(Object.fromEntries(rows.map((row) => [row.asset_id, row.status]))).toEqual({
      [healthy]: 'completed',
      [broken]: 'quarantined',
    });
  });
});
