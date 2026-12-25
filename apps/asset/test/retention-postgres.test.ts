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
  // Announcements are published without a lease, so they have no such status.
  capability_announcements:
    "INSERT INTO capability_announcements (id, asset_id, application_id, revision, snapshot, status, available_at) VALUES ($1, $1, 'user', '1', '{}', replace($2, 'publishing', 'pending'), $3)",
};

describe.each([
  'asset_result_outbox',
  'source_acceptance_outbox',
  'capability_announcements',
] as const)('%s', (table) => {
  async function open() {
    await pool.query(`TRUNCATE ${Object.keys(inserts).join(', ')}`);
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

describe('Asset records that share an outbox', drivenAdapterIntegrationTests, () => {
  const cutoff = new Date('2030-01-08T00:00:00.000Z');
  const prune = async () => {
    const runtime = ManagedRuntime.make(
      publishedOutboxLayer({ databaseUrl: container.getConnectionUri() })
    );
    try {
      return await runtime.runPromise(PublishedOutbox.use((outbox) => outbox.prune(cutoff)));
    } finally {
      await runtime.dispose();
    }
  };

  it('deletes a quarantined snapshot only once its Asset has a newer one', async () => {
    await pool.query('TRUNCATE capability_announcements');
    const announce = (id: string, assetId: string, status: string, daysAfterCutoff: number) =>
      pool.query(
        "INSERT INTO capability_announcements (id, asset_id, application_id, revision, snapshot, status, available_at) VALUES ($1, $2, 'wallpaper', $1, '{}', $3, $4)",
        [id, assetId, status, new Date(cutoff.getTime() + daysAfterCutoff * 86_400_000)]
      );
    await announce('superseded', 'one', 'quarantined', -2);
    await announce('pending', 'one', 'pending', -1);
    await announce('newest', 'two', 'quarantined', -2);
    await announce('recent', 'three', 'quarantined', 1);
    await announce('recent-newer', 'three', 'published', 1);
    await announce('superseded-with-newer', 'four', 'quarantined', -2);
    await announce('newer', 'four', 'published', -1);
    expect(await prune()).toBe(3);
    expect((await pool.query('SELECT id FROM capability_announcements ORDER BY id')).rows).toEqual([
      { id: 'newest' },
      { id: 'pending' },
      { id: 'recent' },
      { id: 'recent-newer' },
    ]);
  });

  it('keeps every published analysis input', async () => {
    await pool.query(
      "INSERT INTO analysis_inputs (id, asset_id, source_id, purpose, context, published_at) VALUES ('input', 'asset', 'source', 'color', '{}', $1)",
      [new Date(0)]
    );
    await prune();
    expect((await pool.query('SELECT id FROM analysis_inputs')).rows).toEqual([{ id: 'input' }]);
  });
});
