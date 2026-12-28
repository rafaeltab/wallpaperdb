import { openPool } from '@wallpaperdb/test-utils/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { workflowPostgresLayer } from '../src/adapters/workflow/index.js';
import { WorkflowDelivery, type WorkflowStore } from '../src/capabilities/creation/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';
import { beginWallpaper } from './helpers/wallpapers.js';

let container: StartedTestContainer;
let pool: Pool;
let closePool: () => Promise<void>;
let runtime: ManagedRuntime.ManagedRuntime<WorkflowStore | WorkflowDelivery, unknown>;
beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
    .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements'])
    .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'wallpaper' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  const databaseUrl = `postgresql://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/wallpaper`;
  ({ pool, close: closePool } = openPool(databaseUrl));
  await pool.query('CREATE EXTENSION pg_stat_statements');
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  runtime = ManagedRuntime.make(
    workflowPostgresLayer({ databaseUrl, maxAttempts: 3, retryDelayMs: 1, leaseMs: 60_000 })
  );
});
afterAll(async () => {
  await runtime?.dispose();
  await closePool?.();
  await container?.stop();
});

it(
  "does not scan other Wallpapers' publications during Wallpaper reconciliation",
  drivenAdapterIntegrationTests,
  async () => {
    await pool.query(
      `INSERT INTO wallpaper_intents(id,owner_namespace,contributor_id,request_key,state)
      SELECT 'other-' || n, 'authors', 'other', 'request-' || n, '{}' FROM generate_series(1,5000) n`
    );
    await pool.query(
      `INSERT INTO wallpaper_workflow_outbox(id,wallpaper_id,destination,event,status)
      SELECT 'event-' || n, 'other-' || n, 'publication', '{}', 'published' FROM generate_series(1,5000) n`
    );
    await pool.query('ANALYZE wallpaper_workflow_outbox');
    const owner = { namespace: 'authors', subject: 'isolated' };
    const wallpaper = await runtime.runPromise(beginWallpaper(owner, 'request'));
    const [publication] = await runtime.runPromise(WorkflowDelivery.use((s) => s.claim()));
    if (!publication) throw new Error('Missing creation publication');
    expect(publication.wallpaperId).toBe(wallpaper.id);
    await pool.query('SELECT pg_stat_statements_reset()');
    await runtime.runPromise(WorkflowDelivery.use((s) => s.complete(publication)));
    const reads = await pool.query(
      `SELECT coalesce(sum(calls),0)::int as calls,
        coalesce(sum(shared_blks_hit + shared_blks_read),0)::int as blocks
      FROM pg_stat_statements
      WHERE query LIKE 'select "status" from "wallpaper_workflow_outbox"%'`
    );
    const [work] = reads.rows;
    expect(work.calls).toBeGreaterThan(0);
    // Sixteen 8-KiB pages per lookup allow index traversal but cannot cover 5,000 publications.
    expect(work.blocks).toBeLessThanOrEqual(work.calls * 16);
  }
);
