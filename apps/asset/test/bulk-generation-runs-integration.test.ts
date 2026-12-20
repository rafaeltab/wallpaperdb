import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bulkGenerationPostgresLayer } from '../src/adapters/bulk-generation/index.js';
import { parseAuthority } from '../src/authority.js';
import {
  BulkGeneration,
  BulkGenerationFailure,
  BulkGenerationStore,
  type BulkGenerationStorePort,
  makeBulkGenerationLayer,
} from '../src/capabilities/bulk-generation/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const revision = 'b'.repeat(64);
const configuration = { ...parseAuthority(authorityFixture()).materialization, revision };
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await pool.query(
    'INSERT INTO asset_configuration (id, revision, materialization_revision) VALUES (1, $1, $2)',
    ['configuration', revision]
  );
}, 60000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

async function addAsset() {
  const assetId = `asset_${randomUUID()}`;
  await pool.query(
    `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner')`,
    [assetId]
  );
  return assetId;
}
/** Per-Asset generation completes the Assets' latest schedule. */
async function complete(assetIds: readonly string[]) {
  await pool.query(
    "UPDATE materialization_jobs SET status = 'completed' WHERE asset_id = ANY($1::text[])",
    [assetIds]
  );
}
/** How often per-Asset generation was scheduled for each Asset. */
async function schedules(assetIds: readonly string[]) {
  const { rows } = await pool.query<{ asset_id: string; generation: number }>(
    'SELECT asset_id, generation FROM materialization_jobs WHERE asset_id = ANY($1::text[])',
    [assetIds]
  );
  return assetIds.map((id) => rows.find((row) => row.asset_id === id)?.generation ?? 0);
}
async function expireRunLease(runId: string) {
  await pool.query(
    "UPDATE bulk_generation_runs SET available_at = now() - interval '1 second' WHERE id = $1",
    [runId]
  );
}

/** One Asset service's bulk generation over its own connection pool. `wrap` replaces store
 * operations, as a faulty connection does. */
function service(
  wrap: (store: BulkGenerationStorePort) => BulkGenerationStorePort = (store) => store
) {
  const store = Layer.effect(
    BulkGenerationStore,
    Effect.map(BulkGenerationStore, (real) => BulkGenerationStore.of(wrap(real)))
  ).pipe(
    Layer.provide(
      bulkGenerationPostgresLayer({ databaseUrl: container.getConnectionUri(), leaseMs: 30000 })
    )
  );
  const runtime = ManagedRuntime.make(
    makeBulkGenerationLayer(configuration, { runWindow: 2 }).pipe(Layer.provide(store))
  );
  const use = <A, E>(f: (bulk: (typeof BulkGeneration)['Service']) => Effect.Effect<A, E>) =>
    runtime.runPromise(BulkGeneration.use(f));
  return {
    use,
    /** A ready plan over the Assets. */
    ready: async (assetIds: readonly string[]) => {
      const created = await use((bulk) =>
        bulk.plan({ idempotencyKey: randomUUID(), scope: { kind: 'asset-ids', assetIds } })
      );
      if (created.kind !== 'created') throw new Error('Expected a plan');
      while ((await use((bulk) => bulk.advance())).progressed);
      return created.plan.planId;
    },
    start: (planId: string) => use((bulk) => bulk.start({ idempotencyKey: randomUUID(), planId })),
    drain: async () => {
      while ((await use((bulk) => bulk.execute())).progressed);
    },
    read: async (runId: string) => {
      const read = await use((bulk) => bulk.run(runId));
      if (read.kind !== 'run') throw new Error('Expected the run');
      return read;
    },
    close: () => runtime.dispose(),
  };
}

describe('bulk generation runs on PostgreSQL', drivenAdapterIntegrationTests, () => {
  it('resolves simultaneous overlapping starts to one unfinished run', async () => {
    const shared = await addAsset();
    const services = Array.from({ length: 4 }, () => service());
    try {
      const assets = [shared];
      const plans = await Promise.all(
        services.map(async (each) => {
          const own = await addAsset();
          assets.push(own);
          return each.ready([shared, own]);
        })
      );
      const outcomes = await Promise.all(
        services.map((each, index) => each.start(plans[index] ?? ''))
      );
      const started = outcomes.filter((outcome) => outcome.kind === 'started');
      expect(started).toHaveLength(1);
      const runId = started[0]?.kind === 'started' ? started[0].run.runId : undefined;
      expect(outcomes.filter((outcome) => outcome.kind !== 'started')).toEqual(
        Array.from({ length: 3 }, () => ({ kind: 'overlapping-run', runId }))
      );
      // Later cases claim only their own runs.
      await services[0]?.drain();
      await complete(assets);
      await services[0]?.drain();
      expect((await services[0]?.read(runId ?? ''))?.run.state).toBe('completed');
    } finally {
      await Promise.all(services.map((each) => each.close()));
    }
  });

  it('completes a run after its service stops mid-run, without duplicating work', async () => {
    const assets = [await addAsset(), await addAsset(), await addAsset()];
    const first = service();
    const planId = await first.ready(assets);
    const started = await first.start(planId);
    if (started.kind !== 'started') throw new Error('Expected a run');
    await first.drain();
    // The service stops while its run lease is held and two files run.
    await first.close();
    const second = service();
    try {
      await second.drain();
      expect((await second.read(started.run.runId)).run.progress.dispatched).toBe(2);
      await expireRunLease(started.run.runId);
      await complete(assets.slice(0, 2));
      await second.drain();
      await complete(assets.slice(2));
      await second.drain();
      expect((await second.read(started.run.runId)).run).toMatchObject({
        state: 'completed',
        progress: { dispatched: 3, completed: 3, failed: 0 },
      });
      expect(await schedules(assets)).toEqual([1, 1, 1]);
    } finally {
      await second.close();
    }
  });

  it('pauses, survives a restart, and resumes from the durable cursor without redoing files', async () => {
    const assets = [await addAsset(), await addAsset(), await addAsset()];
    const first = service();
    const started = await first.start(await first.ready(assets));
    if (started.kind !== 'started') throw new Error('Expected a run');
    const { runId } = started.run;
    const control = (owner: ReturnType<typeof service>, operation: 'pause' | 'resume') =>
      owner.use((bulk) => bulk[operation]({ idempotencyKey: randomUUID(), runId }));
    await first.drain();
    expect(await control(first, 'pause')).toMatchObject({ run: { state: 'pausing' } });
    await first.drain();
    expect((await first.read(runId)).run.state).toBe('pausing');
    await complete(assets.slice(0, 2));
    await expireRunLease(runId);
    await first.drain();
    expect((await first.read(runId)).run).toMatchObject({
      state: 'paused',
      progress: { dispatched: 2, completed: 2 },
    });
    await first.close();
    const second = service();
    try {
      expect(await control(second, 'resume')).toMatchObject({ run: { state: 'running' } });
      await second.drain();
      await complete(assets.slice(2));
      await expireRunLease(runId);
      await second.drain();
      expect((await second.read(runId)).run).toMatchObject({
        state: 'completed',
        progress: { dispatched: 3, completed: 3 },
      });
      expect(await schedules(assets)).toEqual([1, 1, 1]);
    } finally {
      await second.close();
    }
  });

  it('never dispatches or settles twice when a commit outcome is lost', async () => {
    const assets = [await addAsset(), await addAsset()];
    const lost = (operation: string) =>
      Effect.fail(new BulkGenerationFailure({ operation, cause: 'connection lost after commit' }));
    let lose: 'dispatch' | 'settle' | undefined = 'dispatch';
    const faulty = service((store) => ({
      ...store,
      dispatch: (work, page) =>
        store
          .dispatch(work, page)
          .pipe(
            Effect.andThen((result) =>
              lose === 'dispatch' ? lost('dispatch') : Effect.succeed(result)
            )
          ),
      settle: (work) =>
        store
          .settle(work)
          .pipe(
            Effect.andThen((result) =>
              lose === 'settle' ? lost('settle') : Effect.succeed(result)
            )
          ),
    }));
    const healthy = service();
    try {
      const started = await faulty.start(await faulty.ready(assets));
      if (started.kind !== 'started') throw new Error('Expected a run');
      const { runId } = started.run;
      await expect(faulty.drain()).rejects.toThrow();
      lose = 'settle';
      await expireRunLease(runId);
      await complete(assets);
      await expect(faulty.drain()).rejects.toThrow();
      await expireRunLease(runId);
      await healthy.drain();
      expect((await healthy.read(runId)).run).toMatchObject({
        state: 'completed',
        progress: { dispatched: 2, completed: 2, skipped: 0 },
      });
      expect(await schedules(assets)).toEqual([1, 1]);
    } finally {
      await faulty.close();
      await healthy.close();
    }
  });
});
