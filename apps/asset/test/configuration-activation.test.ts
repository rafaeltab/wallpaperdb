import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  activateLifecycle,
  initializeLifecycle,
  type ActivatedConfiguration,
} from '../src/adapters/lifecycle/index.js';
import { activation } from './fixtures/authority.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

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

const read = async () =>
  (
    await pool.query(
      'SELECT revision, materialization_revision, materialization_targets FROM asset_configuration'
    )
  ).rows;
const row = ({ identity, materialization }: ActivatedConfiguration) => ({
  revision: identity,
  materialization_revision: materialization.revision,
  materialization_targets: Object.fromEntries(
    Object.entries(materialization.targets).map(([type, targets]) => [
      type,
      targets.map((target) => target.identity),
    ])
  ),
});

it(
  'persists the activated materialization revision and normalized target identities',
  drivenAdapterIntegrationTests,
  async () => {
    const initial = activation('revision-1');
    await Effect.runPromise(initializeLifecycle(container.getConnectionUri(), initial));
    expect(await read()).toEqual([row(initial)]);
    const targets = (await read())[0]?.materialization_targets;
    expect(targets.wallpaper).toHaveLength(25);
    expect(targets.picture).toHaveLength(28);
    expect(targets.picture[0]).toBe(
      '{"depth":"auto","fit":"none","format":"inherit","gamut":"inherit","height":104,' +
        '"motion":"preserve","range":"hdr","transparency":"preserve","width":104}'
    );

    const changed: ActivatedConfiguration = {
      identity: 'revision-2',
      materialization: { revision: 'b'.repeat(64), targets: { wallpaper: [] } },
    };
    await Effect.runPromise(activateLifecycle(container.getConnectionUri(), changed));
    expect(await read()).toEqual([
      {
        revision: 'revision-2',
        materialization_revision: 'b'.repeat(64),
        materialization_targets: { wallpaper: [] },
      },
    ]);
    await expect(
      Effect.runPromise(initializeLifecycle(container.getConnectionUri(), initial))
    ).rejects.toThrow();
    expect(await read()).toEqual([row(changed)]);
  }
);
