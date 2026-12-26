import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { activateAs } from './fixtures/authority.js';
import { claimAt } from './fixtures/cleanup.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('Asset PostgreSQL checkout recovery', drivenAdapterIntegrationTests, () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    ({ pool, close: closePool } = openPool(container.getConnectionUri()));
    await migrateAsset(pool);
    await activateAs(container, 'checkout-recovery-1');
  });

  afterAll(async () => {
    await closePool?.();
    await container?.stop();
  });

  it('discards a connection terminated during an active query so the next cleanup call succeeds', async () => {
    const runtime = ManagedRuntime.make(
      cleanupPostgresLayer({
        databaseUrl: container.getConnectionUri(),
        maxAttempts: 2,
        retryDelayMs: 1,
        leaseMs: 1000,
      })
    );
    const blocker = await pool.connect();
    try {
      // Warm one pooled connection, then block the next query with a table lock so Postgres
      // terminates it with FATAL 57P01 while activeQuery is set.
      expect(await runtime.runPromise(claimAt(Date.UTC(2026, 0, 1)))).toEqual([]);
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE source_cleanup IN ACCESS EXCLUSIVE MODE');

      const pending = runtime.runPromise(claimAt(Date.UTC(2026, 0, 1)).pipe(Effect.result));

      let blockedPid: number | undefined;
      await expect
        .poll(async () => {
          const active = await pool.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%source_cleanup%' AND pid <> pg_backend_pid()"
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
      const recovery = runtime.runPromise(claimAt(Date.UTC(2026, 0, 1)).pipe(Effect.result));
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
