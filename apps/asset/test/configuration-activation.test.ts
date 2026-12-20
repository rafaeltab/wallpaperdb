import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { activateLifecycle, initializeLifecycle } from '../src/adapters/lifecycle/index.js';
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
});

const read = async () =>
  (
    await pool.query(
      'SELECT revision, materialization_revision, materialization_targets FROM asset_configuration'
    )
  ).rows;
const wide = '{"width":1920}';
const configuration = (identity: string, revision: string, wallpaper: readonly string[]) => ({
  identity,
  materialization: {
    revision,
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
