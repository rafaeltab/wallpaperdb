import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Layer, ManagedRuntime } from 'effect';
import type { connect } from 'nats';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import {
  SourceConfirmationHealth,
  sourceConfirmationsLayer,
  sourcePostgresLayer,
} from '../src/adapters/sources/index.js';
import { ResultOutbox } from '../src/capabilities/lifecycle/index.js';
import { SourceAcceptanceOutbox } from '../src/capabilities/sources/index.js';
import { activateAs } from './fixtures/authority.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const backlog = 90;
const ids = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `row-${from + index}`);

describe('order of outbox publication', drivenAdapterIntegrationTests, () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  const opened: { dispose: () => Promise<void> }[] = [];

  const delivery = (leaseMs: number) => ({
    databaseUrl: container.getConnectionUri(),
    maxAttempts: 3,
    retryDelayMs: 1,
    leaseMs,
  });
  const confirmations = (leaseMs: number) => sourcePostgresLayer(delivery(leaseMs));

  /** Another Asset instance's claims, each as large as its worker makes them. */
  const instances = {
    confirmations: (leaseMs = 60_000) => {
      const store = ManagedRuntime.make(confirmations(leaseMs));
      opened.push(store);
      return () => store.runPromise(SourceAcceptanceOutbox.use((outbox) => outbox.claim(10)));
    },
    results: (leaseMs = 60_000) => {
      const store = ManagedRuntime.make(
        lifecyclePostgresLayer({ ...delivery(leaseMs), revision: 'revision-1' })
      );
      opened.push(store);
      return () => store.runPromise(ResultOutbox.use((outbox) => outbox.claim(1)));
    },
  };
  const outboxes = [
    { kind: 'confirmations', table: 'source_acceptance_outbox', size: 10 },
    { kind: 'results', table: 'asset_result_outbox', size: 1 },
  ] as const;

  /** An Asset instance's confirmation worker, connected to a broker that `store`s its messages. */
  async function publisher(leaseMs: number, store: (id: string) => Promise<void>) {
    const connection = {
      jetstream: () => ({
        publish: (_subject: string, _body: string, { msgID }: { msgID: string }) => store(msgID),
      }),
      drain: async () => {},
      close: async () => {},
      isClosed: () => false,
    } as unknown as Awaited<ReturnType<typeof connect>>;
    const worker = ManagedRuntime.make(
      sourceConfirmationsLayer(
        {
          url: 'nats://controlled.test:4222',
          credential: { password: 'test' },
          applications: { wallpaper: { id: 'wallpaper', serviceUser: 'test' } },
          retryDelayMs: 1,
          pollMs: 10,
          shutdownTimeoutMs: 100,
        },
        async () => connection
      ).pipe(Layer.provide(confirmations(leaseMs)))
    );
    opened.push(worker);
    await worker.runPromise(SourceConfirmationHealth);
    return worker;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    ({ pool, close: closePool } = openPool(container.getConnectionUri()));
    await migrateAsset(pool);
    await activateAs(container, 'revision-1');
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE source_acceptance_outbox, asset_result_outbox');
    // Stored out of order, so only the claim itself can put the rows in order.
    const stored = `FROM generate_series(1, ${backlog}) AS n ORDER BY md5(n::text)`;
    await pool.query(
      `INSERT INTO source_acceptance_outbox (id, confirmation, occurred_at)
       SELECT 'row-' || n, jsonb_build_object('id', 'row-' || n, 'applicationId', 'wallpaper',
           'assetId', 'asset-' || n, 'assetType', 'wallpaper', 'candidateId', 'candidate-' || n,
           'sourceId', 'source-' || n, 'sourceSetRevision', '1', 'deliveryRevision', '1',
           'defaultSourceId', 'source-' || n, 'initialAnalysisSourceId', 'source-' || n,
           'context', jsonb_build_object('occurrence',
             jsonb_build_object('source', 'https://test/author', 'id', 'accept-' || n))),
         '2026-01-01'::timestamptz + n * interval '1 second' ${stored}`
    );
    await pool.query(
      `INSERT INTO asset_result_outbox
         (id, context, application_id, command_id, payload_digest, result, occurred_at)
       SELECT 'row-' || n, '{}', 'wallpaper', 'command-' || n, 'digest',
         jsonb_build_object('outcome', 'created', 'assetId', 'asset-' || n,
           'commandId', 'command-' || n, 'applicationReference', 'wallpaper-' || n),
         '2026-01-01'::timestamptz + n * interval '1 second' ${stored}`
    );
    await pool.query('ANALYZE source_acceptance_outbox, asset_result_outbox');
  });
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((runtime) => runtime.dispose()));
  });
  afterAll(async () => {
    await closePool?.();
    await container?.stop();
  });

  it.each(outboxes)(
    'gives instances claiming $kind together the oldest rows, each once and in order',
    async ({ kind, size }) => {
      const claims = Array.from({ length: 3 }, () => instances[kind]());
      const position = (id: string) => Number(id.slice('row-'.length));
      for (let round = 0; round < 3; round++) {
        const claimed = await Promise.all(claims.map((claim) => claim()));
        for (const batch of claimed) {
          const positions = batch.map((row) => position(row.id));
          expect(positions).toEqual([...positions].sort((a, b) => a - b));
        }
        const all = claimed.flat().map((row) => row.id);
        expect([...all].sort((a, b) => position(a) - position(b))).toEqual(
          ids(round * 3 * size + 1, (round + 1) * 3 * size)
        );
      }
    }
  );

  it.each(outboxes)(
    'claims the next-oldest $kind while another instance is still committing the oldest',
    async ({ kind, table, size }) => {
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query(
          `SELECT id FROM ${table} ORDER BY occurred_at LIMIT ${size} FOR UPDATE SKIP LOCKED`
        );
        expect((await instances[kind]()()).map((row) => row.id)).toEqual(ids(size + 1, 2 * size));
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }
    }
  );

  it.each(outboxes)(
    'offers $kind an instance never recorded as sent again, before younger ones',
    async ({ kind, size }) => {
      // The lease ends at once, as if the instance had stopped long ago.
      const lost = await instances[kind](0)();
      const repeated = await instances[kind]()();
      expect(repeated.map(({ id, attempts }) => ({ id, attempts }))).toEqual(
        ids(1, size).map((id) => ({ id, attempts: 2 }))
      );
      expect(repeated.map((row) => row.leaseId)).not.toEqual(lost.map((row) => row.leaseId));
    }
  );

  it('publishes a backlog of several batches from oldest to youngest', async () => {
    const stored: string[] = [];
    await publisher(60_000, async (id) => void stored.push(id));
    await expect.poll(() => stored.length, { timeout: 10_000 }).toBe(backlog);
    expect(stored).toEqual(ids(1, backlog));
  });

  it('repeats a confirmation in its place when an instance stops between publishing and recording it', async () => {
    const stored: string[] = [];
    let unanswered = () => {};
    const stopping = new Promise<void>((resolve) => {
      unanswered = resolve;
    });
    // The broker stores the twelfth message, but the instance stops before the reply arrives.
    const stopped = await publisher(0, (id) => {
      stored.push(id);
      if (id !== 'row-12') return Promise.resolve();
      unanswered();
      return new Promise(() => {});
    });
    await stopping;
    await stopped.dispose();
    expect(stored).toEqual(ids(1, 12));

    await publisher(60_000, async (id) => void stored.push(id));
    await expect.poll(() => stored.length, { timeout: 10_000 }).toBe(backlog + 1);
    // Under its own ID again, so JetStream and the consumers recognise the repetition.
    expect(stored.slice(12)).toEqual(ids(12, backlog));
  });
});
