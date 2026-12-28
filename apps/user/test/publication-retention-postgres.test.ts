import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { openPool } from '@wallpaperdb/test-utils/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { eventStoreLayer } from '../src/adapters/events/index.js';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import { publishedOutboxContract } from './contracts/published-outbox.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: StartedPostgreSqlContainer;
let pool: Pool;
let closePool: () => Promise<void>;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
});
afterAll(async () => {
  await closePool?.();
  await container?.stop();
});

async function open() {
  await pool.query('TRUNCATE profiles CASCADE');
  await pool.query(
    "INSERT INTO profiles (id, display_name, handle) VALUES ('owner', 'Owner', 'owner')"
  );
  await pool.query(
    "INSERT INTO picture_attachment_intents (id, profile_id, request_key, state) VALUES ('intent', 'owner', 'key', '{}')"
  );
  const runtime = ManagedRuntime.make(
    eventStoreLayer().pipe(
      Layer.provide(databaseLayer({ databaseUrl: container.getConnectionUri() }))
    )
  );
  const store = await runtime.runPromise(MaintenanceStore);
  return {
    prune: store.prunePublishedAttachments,
    add: (id: string, status: string, availableAt: Date) =>
      pool.query(
        "INSERT INTO picture_attachment_outbox (id, attachment_id, destination, event, status, available_at) VALUES ($1, 'intent', 'asset-create', '{}', $2, $3)",
        [id, status, availableAt]
      ),
    remaining: async () =>
      (
        await pool.query<{ id: string }>('SELECT id FROM picture_attachment_outbox ORDER BY id')
      ).rows.map((row) => row.id),
    close: () => runtime.dispose(),
  };
}

publishedOutboxContract(drivenAdapterIntegrationTests, open);

it(
  'skips a publication another transaction holds instead of waiting for it',
  drivenAdapterIntegrationTests,
  async () => {
    const outbox = await open();
    const holder = await pool.connect();
    try {
      await outbox.add('held', 'published', new Date(0));
      await outbox.add('free', 'published', new Date(1));
      await holder.query('BEGIN');
      await holder.query("SELECT 1 FROM picture_attachment_outbox WHERE id = 'held' FOR UPDATE");
      expect(await Effect.runPromise(outbox.prune(new Date(2)))).toBe(1);
      expect(await outbox.remaining()).toEqual(['held']);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await outbox.close();
    }
  }
);
