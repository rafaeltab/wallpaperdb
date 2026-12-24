import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publishedOutboxLayer } from '../src/adapters/retention/index.js';
import { PublishedOutbox } from '../src/capabilities/retention/index.js';
import { publishedOutboxContract } from './contracts/published-outbox.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: StartedPostgreSqlContainer;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrateAsset(pool);
});
afterAll(async () => {
  await closePool?.();
  await container?.stop();
});

const inserts = {
  asset_result_outbox:
    "INSERT INTO asset_result_outbox (id, context, application_id, command_id, payload_digest, result, status, available_at) VALUES ($1, '{}', 'user', 'command', 'digest', '{}', $2, $3)",
  source_acceptance_outbox:
    "INSERT INTO source_acceptance_outbox (id, confirmation, status, available_at) VALUES ($1, '{}', $2, $3)",
};

describe.each(['asset_result_outbox', 'source_acceptance_outbox'] as const)('%s', (table) => {
  async function open() {
    await pool.query('TRUNCATE asset_result_outbox, source_acceptance_outbox');
    const runtime = ManagedRuntime.make(
      publishedOutboxLayer({ databaseUrl: container.getConnectionUri() })
    );
    const outbox = await runtime.runPromise(PublishedOutbox);
    return {
      prune: outbox.prune,
      add: (id: string, status: string, availableAt: Date) =>
        pool.query(inserts[table], [id, status, availableAt]),
      remaining: async () =>
        (await pool.query<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).rows.map(
          (row) => row.id
        ),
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
        await holder.query(`SELECT 1 FROM ${table} WHERE id = 'held' FOR UPDATE`);
        expect(await Effect.runPromise(outbox.prune(new Date(2)))).toBe(1);
        expect(await outbox.remaining()).toEqual(['held']);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await outbox.close();
      }
    }
  );
});
