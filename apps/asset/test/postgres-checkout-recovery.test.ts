import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analysisInputPostgresLayer } from '../src/adapters/analysis-inputs/index.js';
import {
  announcedCapabilitiesPostgresLayer,
  announcementPostgresLayer,
} from '../src/adapters/announcements/index.js';
import { bulkGenerationPostgresLayer } from '../src/adapters/bulk-generation/index.js';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { reconciliationPostgresLayer } from '../src/adapters/reconciliation/index.js';
import { publishedOutboxLayer } from '../src/adapters/retention/index.js';
import {
  AnalysisInputOutbox,
  AnalysisInputStore,
} from '../src/capabilities/analysis-inputs/index.js';
import {
  AnnouncedCapabilities,
  AnnouncementOutbox,
} from '../src/capabilities/announcements/index.js';
import { BulkGenerationStore } from '../src/capabilities/bulk-generation/index.js';
import { ReconciliationStore } from '../src/capabilities/reconciliation/index.js';
import { PublishedOutbox } from '../src/capabilities/retention/index.js';
import { activateAs } from './fixtures/authority.js';
import { claimAt } from './fixtures/cleanup.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const stores = (databaseUrl: string) => {
  const options = { databaseUrl, maxAttempts: 2, retryDelayMs: 1, leaseMs: 1000 };
  return Layer.mergeAll(
    analysisInputPostgresLayer(options),
    announcedCapabilitiesPostgresLayer(options),
    announcementPostgresLayer(options),
    bulkGenerationPostgresLayer(options),
    cleanupPostgresLayer(options),
    publishedOutboxLayer(options),
    reconciliationPostgresLayer(options)
  );
};
interface Operation {
  readonly name: string;
  /** Locked to hold the operation's query in PostgreSQL. */
  readonly table: string;
  readonly run: Effect.Effect<unknown, unknown, Layer.Success<ReturnType<typeof stores>>>;
  readonly result: unknown;
  readonly failure: { readonly _tag: string; readonly operation: string };
}
const operations: readonly Operation[] = [
  {
    name: 'cleanup claim',
    table: 'source_cleanup',
    run: claimAt(Date.UTC(2026, 0, 1)),
    result: [],
    failure: { _tag: 'CleanupFailure', operation: 'claim' },
  },
  {
    name: 'analysis input admission',
    table: 'analysis_inputs',
    run: AnalysisInputStore.use((store) =>
      store.admit({ analysisInputId: 'missing', purpose: 'wallpaper-colors', now: 0 })
    ),
    result: { kind: 'unknown' },
    failure: { _tag: 'SourceFailure', operation: 'admit' },
  },
  {
    name: 'analysis input listing',
    table: 'analysis_inputs',
    run: AnalysisInputOutbox.use((outbox) => outbox.pending(1)),
    result: [],
    failure: { _tag: 'SourceFailure', operation: 'pending' },
  },
  {
    name: 'bulk generation plan read',
    table: 'bulk_generation_plans',
    run: BulkGenerationStore.use((store) => store.read('missing')),
    result: undefined,
    failure: { _tag: 'BulkGenerationFailure', operation: 'read' },
  },
  {
    name: 'reconciliation settlement',
    table: 'source_cleanup',
    run: ReconciliationStore.use((store) =>
      store.settle([{ kind: 'source', assetId: 'missing', sourceId: 'missing' }])
    ),
    result: ['unowned'],
    failure: { _tag: 'ReconciliationFailure', operation: 'settle' },
  },
  {
    name: 'announced capability listing',
    table: 'announced_capabilities',
    run: AnnouncedCapabilities.use((announced) => announced.list({ after: undefined, limit: 1 })),
    result: [],
    failure: { _tag: 'AnnouncementFailure', operation: 'list-announced' },
  },
  {
    name: 'announcement listing',
    table: 'capability_announcements',
    run: AnnouncementOutbox.use((outbox) => outbox.pending(1)),
    result: [],
    failure: { _tag: 'AnnouncementFailure', operation: 'pending' },
  },
  {
    name: 'outbox pruning',
    table: 'asset_result_outbox',
    run: PublishedOutbox.use((outbox) => outbox.prune(new Date(0))),
    result: 0,
    failure: { _tag: 'RetentionFailure', operation: 'prune' },
  },
];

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

  it.each(operations)(
    'fails only the $name whose connection drops, so the next one succeeds',
    async ({ table, run, result, failure }) => {
      const runtime = ManagedRuntime.make(stores(container.getConnectionUri()));
      const blocker = await pool.connect();
      try {
        // Warm one pooled connection, then block the next query with a table lock so Postgres
        // terminates it with FATAL 57P01 while activeQuery is set.
        expect(await runtime.runPromise(run)).toEqual(result);
        await blocker.query('BEGIN');
        await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);

        const pending = runtime.runPromise(Effect.flip(run));

        let blockedPid: number | undefined;
        await expect
          .poll(async () => {
            const active = await pool.query<{ pid: number }>(
              "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1 AND pid <> pg_backend_pid()",
              [`%${table}%`]
            );
            blockedPid = active.rows[0]?.pid;
            return active.rowCount;
          })
          .toBe(1);

        await pool.query('SELECT pg_terminate_backend($1)', [blockedPid]);
        expect(await pending).toMatchObject(failure);

        // Start the next call immediately (before the event loop processes the dead socket's FIN)
        // so it would check out the dying client if it had been returned to pg-pool.
        const recovery = runtime.runPromise(run);
        await blocker.query('ROLLBACK');
        expect(await recovery).toEqual(result);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
        await runtime.dispose();
      }
    }
  );
});
