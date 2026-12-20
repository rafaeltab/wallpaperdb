import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { activateLifecycle, initializeLifecycle } from '../src/adapters/lifecycle/index.js';
import { materializationPostgresLayer } from '../src/adapters/materialization/index.js';
import { MaterializationStore } from '../src/capabilities/materialization/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

// No port reads the activated configuration yet, so these tests read its row directly.
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
}, 60000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});
beforeEach(async () => {
  await pool.query('DELETE FROM asset_configuration');
  await pool.query('DELETE FROM delivery_announcements');
  await pool.query('DELETE FROM asset_source_state');
  await pool.query('DELETE FROM owned_assets');
  await pool.query('DELETE FROM materialization_jobs');
});

const read = async () =>
  (
    await pool.query(
      'SELECT revision, materialization_revision, materialization_targets FROM asset_configuration'
    )
  ).rows;
const wide = '{"width":1920}';
const configuration = (
  identity: string,
  revision: string,
  wallpaper: readonly string[],
  supportRevision = 's'.repeat(64)
) => ({
  identity,
  materialization: {
    revision,
    supportRevision,
    targets: { wallpaper: wallpaper.map((identity) => ({ identity })), picture: [] },
  },
});

it(
  'bootstraps the materialization revision and target identities per Asset type',
  drivenAdapterIntegrationTests,
  async () => {
    await Effect.runPromise(
      initializeLifecycle(
        container.getConnectionUri(),
        configuration('one', 'a'.repeat(64), [wide])
      )
    );
    expect(await read()).toEqual([
      {
        revision: 'one',
        materialization_revision: 'a'.repeat(64),
        materialization_targets: { wallpaper: [wide], picture: [] },
      },
    ]);
  }
);

it(
  'replaces the materialization revision and targets on explicit activation',
  drivenAdapterIntegrationTests,
  async () => {
    const url = container.getConnectionUri();
    await Effect.runPromise(activateLifecycle(url, configuration('one', 'a'.repeat(64), [wide])));
    await Effect.runPromise(activateLifecycle(url, configuration('two', 'b'.repeat(64), [])));
    expect(await read()).toEqual([
      {
        revision: 'two',
        materialization_revision: 'b'.repeat(64),
        materialization_targets: { wallpaper: [], picture: [] },
      },
    ]);
  }
);

it(
  'keeps the active materialization when bootstrap meets another configuration',
  drivenAdapterIntegrationTests,
  async () => {
    const url = container.getConnectionUri();
    await Effect.runPromise(activateLifecycle(url, configuration('two', 'b'.repeat(64), [])));
    await expect(
      Effect.runPromise(initializeLifecycle(url, configuration('one', 'a'.repeat(64), [wide])))
    ).rejects.toThrow();
    expect((await read())[0]?.materialization_revision).toBe('b'.repeat(64));
  }
);

/** Live Assets with these delivery revisions, a deleted one, and one that never accepted a Source. */
async function seedAssets(revisions: readonly string[]) {
  const ids = revisions.map((_, index) => `asset_${String(index).padStart(3, '0')}`);
  for (const [index, id] of [...ids, 'asset_deleted', 'asset_empty'].entries()) {
    await pool.query(
      `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject, deleted_at) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner', $2)`,
      [id, id === 'asset_deleted' ? new Date() : null]
    );
    const deliveryRevision = revisions[index] ?? (id === 'asset_empty' ? '0' : '7');
    await pool.query('INSERT INTO asset_source_state (asset_id, state) VALUES ($1, $2)', [
      id,
      { deliveryRevision },
    ]);
  }
}
const deliveryRevisions = async () =>
  Object.fromEntries(
    (
      await pool.query(
        "SELECT asset_id, state->>'deliveryRevision' AS revision FROM asset_source_state ORDER BY asset_id"
      )
    ).rows.map((row: { asset_id: string; revision: string }) => [row.asset_id, row.revision])
  );
const announce = (limit: number) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* MaterializationStore;
        return yield* store.announce(limit);
      }).pipe(
        Effect.provide(
          Layer.fresh(
            materializationPostgresLayer({
              databaseUrl: container.getConnectionUri(),
              maxAttempts: 3,
              retryDelayMs: 1,
              leaseMs: 30000,
            })
          )
        )
      )
    )
  );

it(
  'announces every live Asset in bounded pages when activation changes delivery support',
  drivenAdapterIntegrationTests,
  async () => {
    const url = container.getConnectionUri();
    await Effect.runPromise(activateLifecycle(url, configuration('one', 'a'.repeat(64), [wide])));
    await seedAssets(['1', '41', '99999999999999999999999999999999999999']);
    expect(await announce(100)).toBe(0);
    await Effect.runPromise(
      activateLifecycle(url, configuration('two', 'b'.repeat(64), [wide], 't'.repeat(64)))
    );
    expect(await announce(2)).toBe(2);
    expect(await deliveryRevisions()).toEqual({
      asset_000: '2',
      asset_001: '42',
      asset_002: '99999999999999999999999999999999999999',
      asset_deleted: '7',
      asset_empty: '0',
    });
    // The final page includes the Asset that never accepted a Source, which keeps revision 0.
    expect(await announce(2)).toBe(2);
    expect(await announce(2)).toBe(0);
    expect(await deliveryRevisions()).toEqual({
      asset_000: '2',
      asset_001: '42',
      asset_002: '100000000000000000000000000000000000000',
      asset_deleted: '7',
      asset_empty: '0',
    });
    // Activation alone schedules no generation.
    expect((await pool.query('SELECT 1 FROM materialization_jobs')).rows).toEqual([]);
  }
);

it(
  'announces nothing when activation changes only the materialization targets',
  drivenAdapterIntegrationTests,
  async () => {
    const url = container.getConnectionUri();
    await Effect.runPromise(activateLifecycle(url, configuration('one', 'a'.repeat(64), [wide])));
    await seedAssets(['3']);
    await Effect.runPromise(activateLifecycle(url, configuration('two', 'b'.repeat(64), [])));
    expect(await announce(100)).toBe(0);
    expect((await deliveryRevisions()).asset_000).toBe('3');
  }
);
