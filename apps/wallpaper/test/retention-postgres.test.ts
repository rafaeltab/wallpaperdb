import { openPool } from '@wallpaperdb/test-utils/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { publishedOutboxLayer } from '../src/adapters/retention/index.js';
import { workflowPostgresLayer } from '../src/adapters/workflow/index.js';
import { WorkflowDelivery, WorkflowStore } from '../src/capabilities/creation/index.js';
import { PublishedOutbox } from '../src/capabilities/retention/index.js';
import { publishedOutboxContract } from './contracts/published-outbox.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: StartedTestContainer;
const databaseUrl = () =>
  `postgresql://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/wallpaper`;
let pool: Pool;
let closePool: () => Promise<void>;
beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
    .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'wallpaper' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  ({ pool, close: closePool } = openPool(databaseUrl()));
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
});
afterAll(async () => {
  await closePool?.();
  await container?.stop();
});

async function open() {
  await pool.query(
    'TRUNCATE wallpaper_workflow_outbox, wallpaper_source_intents, wallpaper_intents'
  );
  await pool.query(
    "INSERT INTO wallpaper_intents (id, owner_namespace, contributor_id, request_key, state) VALUES ('wallpaper', 'authors', 'creator', 'key', '{}')"
  );
  const runtime = ManagedRuntime.make(publishedOutboxLayer({ databaseUrl: databaseUrl() }));
  const outbox = await runtime.runPromise(PublishedOutbox);
  return {
    prune: outbox.prune,
    add: (id: string, status: string, availableAt: Date) =>
      pool.query(
        "INSERT INTO wallpaper_workflow_outbox (id, wallpaper_id, destination, event, status, available_at) VALUES ($1, 'wallpaper', 'publication', '{}', $2, $3)",
        [id, status, availableAt]
      ),
    remaining: async () =>
      (
        await pool.query<{ id: string }>('SELECT id FROM wallpaper_workflow_outbox ORDER BY id')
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
      await holder.query("SELECT 1 FROM wallpaper_workflow_outbox WHERE id = 'held' FOR UPDATE");
      expect(await Effect.runPromise(outbox.prune(new Date(2)))).toBe(1);
      expect(await outbox.remaining()).toEqual(['held']);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await outbox.close();
    }
  }
);

it(
  'dates a publication made through the workflow no earlier than its acknowledgement',
  drivenAdapterIntegrationTests,
  async () => {
    const outbox = await open();
    const leaseMs = 30_000;
    const workflow = ManagedRuntime.make(
      workflowPostgresLayer({
        databaseUrl: databaseUrl(),
        maxAttempts: 2,
        retryDelayMs: 1,
        leaseMs,
      })
    );
    try {
      await workflow.runPromise(
        WorkflowStore.use((store) =>
          store.begin({ namespace: 'authors', subject: 'creator' }, 'published')
        )
      );
      const [publication] = await workflow.runPromise(WorkflowDelivery.use((d) => d.claim()));
      if (!publication) throw new Error('Expected a publication');
      await workflow.runPromise(WorkflowDelivery.use((d) => d.complete(publication)));
      const acknowledged = Date.now();
      expect(await Effect.runPromise(outbox.prune(new Date(acknowledged)))).toBe(0);
      expect(await Effect.runPromise(outbox.prune(new Date(acknowledged + leaseMs)))).toBe(1);
    } finally {
      await workflow.dispose();
      await outbox.close();
    }
  }
);
