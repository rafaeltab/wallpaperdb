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

/** Assets accepted before per-Asset generation existed: no outcomes and no job. */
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

/** Plans the Assets and starts the plan. */
async function startRun(assetIds: readonly string[]) {
  const planId = await bulk(async (port) => {
    const created = await run(
      port.plan({ idempotencyKey: randomUUID(), scope: { kind: 'asset-ids', assetIds } })
    );
    if (created.kind !== 'created') throw new Error('Expected a plan');
    while ((await run(port.advance())).progressed);
    return created.plan.planId;
  });
  const started = await bulk((port) => run(port.start({ idempotencyKey: randomUUID(), planId })));
  if (started.kind !== 'started') throw new Error('Expected a run');
  return started.run.runId;
}
const readRun = (runId: string) =>
  bulk(async (port) => {
    const outcome = await run(port.run(runId));
    if (outcome.kind !== 'run') throw new Error('Expected the run');
    return outcome;
  });
/** A promise resolved from outside. */
function signal() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve: () => resolve() };
}
/** How often per-Asset generation was scheduled for each Asset. */
async function generations(assetIds: readonly string[]) {
  const { rows } = await stack.pool.query<{ asset_id: string; generation: number }>(
    'SELECT asset_id, generation FROM materialization_jobs WHERE asset_id = ANY($1::text[])',
    [assetIds]
  );
  return assetIds.map((id) => rows.find((row) => row.asset_id === id)?.generation ?? 0);
}

describe('bulk generation over real generation', serviceCompositionTests, () => {
  it('generates each file through per-Asset generation and shows a quarantined one', {
    timeout: 240000,
  }, async () => {
    const healthy = await stack.createWallpaper();
    const broken = await stack.createWallpaper();
    await stack.add(healthy, '0', await photo(1920, 1080));
    await stack.add(broken, '0', await photo(1920, 1080));
    await stack.inspect();
    await forgetGeneration([healthy, broken]);
    await corrupt(broken);

    // Per-Asset generation loses one commit outcome during the run, and replays it.
    stack.hooks.ambiguousRecords = 1;
    stack.hooks.written.length = 0;
    const runId = await startRun([healthy, broken]);

    const read = () => readRun(runId);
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
    expect(stack.hooks.ambiguousRecords).toBeLessThan(1);
    const reports = await stack.report(healthy);
    const stored = reports.flatMap(({ outcome }) =>
      outcome.kind === 'materialized' ? [outcome.materializedId] : []
    );
    expect(stored.length).toBeGreaterThan(0);
    // Each identity was written once: the replay did not generate again.
    expect([...stack.hooks.written].sort()).toEqual([...stored].sort());
  });

  it('pauses only after the running file native generation exits, and resumes after a restart', {
    timeout: 240000,
  }, async () => {
    const first = await stack.createWallpaper();
    const second = await stack.createWallpaper();
    await stack.add(first, '0', await photo(1600, 900));
    await stack.add(second, '0', await photo(1600, 900));
    await stack.inspect();
    await forgetGeneration([first, second]);
    const runId = await startRun([first, second]);
    const read = () => readRun(runId);
    await bulk((port) => run(port.execute()));

    const gate = signal();
    const inFlight = signal();
    stack.hooks.beforeProcess = async () => {
      inFlight.resolve();
      await gate.promise;
    };
    try {
      const generating = stack.materialize();
      await inFlight.promise;
      const paused = await bulk((port) => run(port.pause({ idempotencyKey: randomUUID(), runId })));
      expect(paused).toMatchObject({ kind: 'changed', run: { state: 'pausing' } });
      await bulk((port) => run(port.execute()));
      expect((await read()).run.state).toBe('pausing');
      gate.resolve();
      await generating;
    } finally {
      gate.resolve();
      stack.hooks.beforeProcess = async () => undefined;
    }
    await bulk((port) => run(port.execute()));
    expect((await read()).run).toMatchObject({
      state: 'paused',
      progress: { dispatched: 1, completed: 1 },
    });
    expect(await generations([first, second])).toEqual([1, 0]);

    // Every pass runs on a fresh service, as after a restart.
    const resumed = await bulk((port) => run(port.resume({ idempotencyKey: randomUUID(), runId })));
    expect(resumed).toMatchObject({ kind: 'changed', run: { state: 'running' } });
    for (let pass = 0; pass < 20; pass++) {
      await bulk((port) => run(port.execute()));
      await stack.materialize();
      if ((await read()).run.state !== 'running') break;
    }
    expect((await read()).run).toMatchObject({
      state: 'completed',
      progress: { assets: 2, dispatched: 2, completed: 2, failed: 0 },
    });
    expect(await generations([first, second])).toEqual([1, 1]);
  });
  it('keeps on-request delivery progressing while a bulk file holds the background native slot', {
    timeout: 240000,
  }, async () => {
    const delivered = await stack.createWallpaper();
    await stack.add(delivered, '0', await photo(3840, 2160));
    const bulkAssets = [await stack.createWallpaper(), await stack.createWallpaper()];
    for (const assetId of bulkAssets) await stack.add(assetId, '0', await photo(3840, 2160));
    await stack.inspect();
    await forgetGeneration(bulkAssets);
    // The delivered Asset's own generation finishes before the bulk run starts.
    await stack.materialize();
    const runId = await startRun(bulkAssets);
    await bulk((port) => run(port.execute()));

    // Slow storage keeps the bulk file inside its native slot.
    const storage = signal();
    const holding = signal();
    stack.hooks.beforeSourceRead = async (assetId) => {
      if (!bulkAssets.includes(assetId)) return;
      holding.resolve();
      await storage.promise;
    };
    const before = { ...stack.occupancy };
    try {
      const generating = stack.materialize();
      await holding.promise;
      expect(stack.occupancy.background).toBe(1);
      // Sizes no configured target stores, so each request runs native work in the foreground.
      const responses = await Promise.all(
        [1000, 1100, 1200].map((width) =>
          stack.app.inject({ url: `/assets/${delivered}?w=${width}&format=webp` })
        )
      );
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200]);
      expect(stack.occupancy.background).toBe(1);
      expect(stack.occupancy.foregroundBesideBackground - before.foregroundBesideBackground).toBe(
        3
      );
      storage.resolve();
      await generating;
    } finally {
      storage.resolve();
      stack.hooks.beforeSourceRead = async () => undefined;
    }
    for (let pass = 0; pass < 20; pass++) {
      await bulk((port) => run(port.execute()));
      await stack.materialize();
      if ((await readRun(runId)).run.state !== 'running') break;
    }
    expect((await readRun(runId)).run).toMatchObject({
      state: 'completed',
      progress: { assets: 2, completed: 2, failed: 0 },
    });
    // The process never exceeded its two native files, nor one background file.
    expect(stack.occupancy).toMatchObject({ maxFiles: 2, maxBackgroundFiles: 1 });
  });
});
