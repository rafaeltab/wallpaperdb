import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import { ResultOutbox } from '../src/capabilities/lifecycle/index.js';
import { SourceAcceptanceOutbox } from '../src/capabilities/sources/index.js';
import { activateAs } from './fixtures/authority.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('claims from a large outbox', drivenAdapterIntegrationTests, () => {
  const rows = 20_000;
  const delivery = { maxAttempts: 3, retryDelayMs: 1, leaseMs: 60_000 };
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;

  /** Rows of `table` that `work` reads, from the statistics PostgreSQL keeps. */
  async function rowsRead(table: string, work: () => Promise<void>) {
    const total = async (): Promise<number> => {
      await pool.query('SELECT pg_stat_force_next_flush()');
      const result = await pool.query(
        `SELECT (seq_tup_read + idx_tup_fetch)::int AS read FROM pg_stat_user_tables
         WHERE relname = $1`,
        [table]
      );
      return result.rows[0].read;
    };
    const before = await total();
    await work();
    await expect.poll(total).toBeGreaterThan(before);
    return (await total()) - before;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    ({ pool, close: closePool } = openPool(container.getConnectionUri()));
    await migrateAsset(pool);
    await activateAs(container, 'revision-1');
    await pool.query(
      `INSERT INTO source_acceptance_outbox (id, confirmation, occurred_at, status)
       SELECT 'confirmation-' || n, '{}', '2026-01-01'::timestamptz + n * interval '1 second',
         CASE WHEN n > ${rows} THEN 'pending' ELSE 'published' END
       FROM generate_series(1, ${rows} + 100) AS n`
    );
    await pool.query(
      `INSERT INTO asset_result_outbox
         (id, context, application_id, command_id, payload_digest, result, occurred_at)
       SELECT 'result-' || n, '{}', 'user', 'command-' || n, 'digest',
         jsonb_build_object('outcome', 'created', 'assetId', 'asset-' || n,
           'commandId', 'command-' || n, 'applicationReference', 'profile-' || n),
         '2026-01-01'::timestamptz + n * interval '1 second'
       FROM generate_series(1, ${rows}) AS n`
    );
    await pool.query('VACUUM ANALYZE');
  });
  afterAll(async () => {
    await closePool?.();
    await container?.stop();
  });

  it('claims the oldest Source confirmations without reading the published ones', async () => {
    const sources = ManagedRuntime.make(
      sourcePostgresLayer({ databaseUrl: container.getConnectionUri(), ...delivery })
    );
    const read = await rowsRead('source_acceptance_outbox', async () => {
      const claimed = await sources.runPromise(
        SourceAcceptanceOutbox.use((outbox) => outbox.claim(10))
      );
      expect(claimed.map((publication) => publication.id)).toEqual(
        Array.from({ length: 10 }, (_, index) => `confirmation-${rows + 1 + index}`)
      );
      expect(
        await sources.runPromise(SourceAcceptanceOutbox.use((outbox) => outbox.pendingAlerts()))
      ).toEqual([]);
      // PostgreSQL publishes a connection's statistics once it closes.
      await sources.dispose();
    });
    expect(read).toBeLessThan(rows / 10);
  });

  it('claims the oldest command result without reading the whole backlog', async () => {
    const lifecycle = ManagedRuntime.make(
      lifecyclePostgresLayer({
        databaseUrl: container.getConnectionUri(),
        revision: 'revision-1',
        ...delivery,
      })
    );
    const read = await rowsRead('asset_result_outbox', async () => {
      const claimed = await lifecycle.runPromise(ResultOutbox.use((outbox) => outbox.claim(1)));
      expect(claimed.map((publication) => publication.id)).toEqual(['result-1']);
      await lifecycle.dispose();
    });
    expect(read).toBeLessThan(rows / 10);
  });
});
