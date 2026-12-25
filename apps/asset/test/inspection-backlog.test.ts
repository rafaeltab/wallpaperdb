import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { inspectionPostgresLayer } from '../src/adapters/inspection/index.js';
import { InspectionStore } from '../src/capabilities/inspection/index.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('inspection claims from a large backlog', drivenAdapterIntegrationTests, () => {
  const backlog = 20_000;
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  const opened: { dispose: () => Promise<void> }[] = [];
  /** Another Asset instance's inspection store. */
  function instance() {
    const store = ManagedRuntime.make(
      inspectionPostgresLayer({
        databaseUrl: container.getConnectionUri(),
        maxAttempts: 2,
        retryDelayMs: 1,
        leaseMs: 60000,
      })
    );
    opened.push(store);
    return {
      claim: async () =>
        (await store.runPromise(Effect.flatMap(InspectionStore, (port) => port.claim(1)))).map(
          (work) => work.sourceId
        ),
      dispose: () => store.dispose(),
    };
  }
  /** Rows of `table` one claim reads. */
  async function rowsReadByClaim(table: string, expected: string) {
    const rowsRead = async (): Promise<number> => {
      await pool.query('SELECT pg_stat_force_next_flush()');
      const { rows } = await pool.query(
        `SELECT (seq_tup_read + idx_tup_fetch)::int AS read FROM pg_stat_user_tables
         WHERE relname = $1`,
        [table]
      );
      return rows[0].read;
    };
    const store = instance();
    const before = await rowsRead();
    expect(await store.claim()).toEqual([expected]);
    // PostgreSQL publishes a connection's statistics once it closes.
    await store.dispose();
    await expect.poll(rowsRead).toBeGreaterThan(before);
    return (await rowsRead()) - before;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    ({ pool, close: closePool } = openPool(container.getConnectionUri()));
    await migrateAsset(pool);
    // PostgreSQL scans tables this small whole. Plan as it does for a large catalogue instead.
    await pool.query(`ALTER DATABASE "${container.getDatabase()}" SET enable_seqscan = off`);
    // Every Source is queued at the same instant, as migration 0021 queued the existing ones.
    await pool.query(
      `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject)
       SELECT 'asset_' || n, 'wallpaper', 'wallpaper', 'clerk', 'owner'
       FROM generate_series(1, ${backlog}) AS n`
    );
    await pool.query(
      `INSERT INTO asset_source_state (asset_id, state)
       SELECT 'asset_' || n, jsonb_build_object('sources',
         jsonb_build_array(jsonb_build_object('sourceId', 'source_' || lpad(n::text, 6, '0'))))
       FROM generate_series(1, ${backlog}) AS n`
    );
    await pool.query(
      `INSERT INTO immutable_sources (id, asset_id, facts, layout)
       SELECT 'source_' || lpad(n::text, 6, '0'), 'asset_' || n, $1, 'asset-layout-1'
       FROM generate_series(1, ${backlog}) AS n`,
      [
        {
          model: 'sdr-jpeg',
          mimeType: 'image/jpeg',
          width: 400,
          height: 300,
          byteLength: 10,
          digest: 'b'.repeat(64),
          hasAlpha: false,
          orientation: 1,
        },
      ]
    );
  });
  beforeEach(async () => {
    await pool.query(
      `UPDATE owned_assets SET deleted_at = NULL, owner_subject = 'owner' WHERE deleted_at IS NOT NULL`
    );
    await pool.query('TRUNCATE source_inspections');
    await pool.query(
      `INSERT INTO source_inspections (source_id, asset_id, application_id, available_at)
       SELECT id, asset_id, 'wallpaper', now() - interval '1 hour' FROM immutable_sources`
    );
    await pool.query('ANALYZE');
  });
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((store) => store.dispose()));
  });
  afterAll(async () => {
    await closePool?.();
    await container?.stop();
  });

  it('claims the oldest Source without reading the whole backlog', async () => {
    expect(await rowsReadByClaim('source_inspections', 'source_000001')).toBeLessThan(backlog / 10);
  });

  it('checks few Sources for staleness while database statistics predate the backlog', async () => {
    await pool.query(`UPDATE source_inspections SET status = 'inspected'`);
    await pool.query('VACUUM ANALYZE source_inspections');
    await pool.query(`UPDATE source_inspections SET status = 'pending'`);
    expect(await rowsReadByClaim('immutable_sources', 'source_000001')).toBeLessThan(backlog / 10);
  });

  it('claims live work in order past more stale rows than one claim retires, and retires them all', async () => {
    await pool.query(
      `UPDATE owned_assets SET deleted_at = now(), owner_subject = NULL
       WHERE id IN (SELECT 'asset_' || n FROM generate_series(1, 250) AS n)`
    );
    const store = instance();
    const claimed: string[] = [];
    for (let index = 0; index < 4; index++) claimed.push(...(await store.claim()));
    expect(claimed).toEqual(['source_000251', 'source_000252', 'source_000253', 'source_000254']);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS count FROM source_inspections WHERE status = 'obsolete'`
    );
    expect(rows).toEqual([{ count: 250 }]);
  });

  it('gives instances claiming together different Sources from a backlog smaller than one cleanup batch', async () => {
    await pool.query(`DELETE FROM source_inspections WHERE source_id > 'source_000003'`);
    const other = await pool.connect();
    try {
      // Another instance is still committing its claim of the oldest Source.
      await other.query('BEGIN');
      await other.query(
        `SELECT 1 FROM source_inspections WHERE source_id = 'source_000001' FOR UPDATE`
      );
      const instances = [instance(), instance()];
      const claimed = await Promise.all(instances.map((store) => store.claim()));
      expect(claimed.flat().sort()).toEqual(['source_000002', 'source_000003']);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });
});
