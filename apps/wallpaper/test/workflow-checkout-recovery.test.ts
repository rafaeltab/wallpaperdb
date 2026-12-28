import { openPool } from '@wallpaperdb/test-utils/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workflowPostgresLayer } from '../src/adapters/workflow/index.js';
import { WorkflowDelivery } from '../src/capabilities/creation/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('Wallpaper workflow PostgreSQL checkout recovery', drivenAdapterIntegrationTests, () => {
  let container: StartedTestContainer;
  let pool: Pool;
  let closePool: () => Promise<void>;
  const databaseUrl = () =>
    `postgresql://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/wallpaper`;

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

  it('discards a connection terminated during an active query so the next claim succeeds', async () => {
    const runtime = ManagedRuntime.make(
      workflowPostgresLayer({
        databaseUrl: databaseUrl(),
        maxAttempts: 3,
        retryDelayMs: 1,
        leaseMs: 20,
      })
    );
    const blocker = await pool.connect();
    try {
      expect(await runtime.runPromise(WorkflowDelivery.use((s) => s.alerts()))).toEqual([]);
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE wallpaper_workflow_outbox IN ACCESS EXCLUSIVE MODE');

      const pending = runtime.runPromise(
        WorkflowDelivery.use((s) => s.alerts()).pipe(Effect.result)
      );

      let blockedPid: number | undefined;
      await expect
        .poll(async () => {
          const active = await pool.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%wallpaper_workflow_outbox%' AND pid <> pg_backend_pid()"
          );
          blockedPid = active.rows[0]?.pid;
          return active.rowCount;
        })
        .toBe(1);

      await pool.query('SELECT pg_terminate_backend($1)', [blockedPid]);
      const outcome = await pending;
      expect(outcome._tag).toBe('Failure');

      // Start the next call immediately (before the event loop processes the dead socket's FIN)
      // so it would check out the dying client if it had been returned to pg-pool.
      const recovery = runtime.runPromise(
        WorkflowDelivery.use((s) => s.alerts()).pipe(Effect.result)
      );
      await blocker.query('ROLLBACK');
      const recovered = await recovery;
      expect(recovered._tag).toBe('Success');
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      await runtime.dispose();
    }
  });
});
