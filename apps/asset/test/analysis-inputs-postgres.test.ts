import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { analysisInputPostgresLayer } from '../src/adapters/analysis-inputs/index.js';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import {
  AnalysisInputOutbox,
  AnalysisInputStore,
} from '../src/capabilities/analysis-inputs/index.js';
import { CleanupStore } from '../src/capabilities/cleanup/index.js';
import { SourceStore } from '../src/capabilities/sources/index.js';
import { analysisInputs, immutableSources, ownedAssets, sourceCleanup } from '../src/db/schema.js';
import {
  analysisFacts,
  analysisInputStoreContract,
  analysisNotice,
  type AnalysisInputStoreFixture,
} from './contracts/analysis-input-store.js';
import { activateAs } from './fixtures/authority.js';
import { claimAt } from './fixtures/cleanup.js';
import { controlledBytes } from './fixtures/controlled-bytes.js';
import { sourcesHarness } from './fixtures/sources-harness.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
let fixture: AnalysisInputStoreFixture;
const open = () => {
  const options = {
    databaseUrl: container.getConnectionUri(),
    maxAttempts: 3,
    retryDelayMs: 1,
    leaseMs: 1000,
  };
  return ManagedRuntime.make(
    Layer.mergeAll(
      analysisInputPostgresLayer(options),
      cleanupPostgresLayer(options),
      sourcePostgresLayer(options)
    )
  );
};
let runtime: ReturnType<typeof open>;

const insertAsset = (assetId: string) =>
  drizzle(pool).insert(ownedAssets).values({
    id: assetId,
    applicationId: 'wallpaper',
    assetType: 'wallpaper',
    ownerNamespace: 'clerk',
    ownerSubject: 'owner',
  });
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrateAsset(pool);
  await activateAs(container, 'revision-1');
  runtime = open();
  const db = drizzle(pool);
  fixture = {
    port: await runtime.runPromise(AnalysisInputStore),
    outbox: await runtime.runPromise(AnalysisInputOutbox),
    accept: async (input, facts) => {
      await insertAsset(input.assetId);
      await db
        .insert(immutableSources)
        .values({ id: input.sourceId, assetId: input.assetId, facts, layout: 'asset-layout-1' });
      await db.insert(sourceCleanup).values({
        id: `source:${input.sourceId}`,
        assetId: input.assetId,
        applicationId: 'wallpaper',
        target: { kind: 'source', assetId: input.assetId, sourceId: input.sourceId },
      });
      await db.insert(analysisInputs).values({
        id: input.analysisInputId,
        assetId: input.assetId,
        sourceId: input.sourceId,
        purpose: input.purpose,
        context: input.context,
        acceptedAt: new Date(input.acceptedAt),
      });
    },
    retire: async (_assetId, sourceId, expiresAt) => {
      const at = new Date(expiresAt);
      await db
        .update(immutableSources)
        .set({ evidenceExpiresAt: at })
        .where(sql`${immutableSources.id} = ${sourceId}`);
      await db
        .update(sourceCleanup)
        .set({ dueAt: at, availableAt: new Date(0) })
        .where(sql`${sourceCleanup.id} = ${`source:${sourceId}`}`);
    },
    reclaim: async (_assetId, sourceId) => {
      const work = (await runtime.runPromise(claimAt(Date.now()))).find(
        (item) => item.id === `source:${sourceId}`
      );
      if (!work) throw new Error('Cleanup could not claim the Source');
      await runtime.runPromise(CleanupStore.use((store) => store.completed(work)));
    },
    deleteAsset: (assetId) =>
      db
        .update(ownedAssets)
        .set({ deletedAt: new Date() })
        .where(sql`${ownedAssets.id} = ${assetId}`),
  };
}, 60000);
afterAll(async () => {
  await runtime?.dispose();
  await closePool?.();
  await container?.stop();
});
analysisInputStoreContract(drivenAdapterIntegrationTests, () => fixture);

const claims = async (sourceId: string, at: number) =>
  (await runtime.runPromise(claimAt(at))).some((work) => work.id === `source:${sourceId}`);

it(
  'fences byte cleanup for an admitted transfer without moving the recorded expiry',
  drivenAdapterIntegrationTests,
  async () => {
    const input = analysisNotice();
    const expiry = Date.now() - 1000;
    await fixture.accept(input, analysisFacts);
    await fixture.retire(input.assetId, input.sourceId, expiry);
    const readId = randomUUID();
    const admitted = await Effect.runPromise(
      fixture.port.admit({
        analysisInputId: input.analysisInputId,
        purpose: 'wallpaper-colors',
        now: expiry - 1,
        protection: { readId, expiresAt: Date.now() + 60000 },
      })
    );
    expect(admitted.kind).toBe('available');
    expect(await claims(input.sourceId, Date.now())).toBe(false);
    const recorded = await pool.query(
      'SELECT evidence_expires_at FROM immutable_sources WHERE id = $1',
      [input.sourceId]
    );
    expect(recorded.rows[0].evidence_expires_at).toEqual(new Date(expiry));
    await runtime.runPromise(SourceStore.use((store) => store.releaseRead(readId)));
    expect(await claims(input.sourceId, Date.now())).toBe(true);
  }
);

it(
  'lets cleanup proceed once an abandoned transfer reaches its bounded lifetime',
  drivenAdapterIntegrationTests,
  async () => {
    const input = analysisNotice();
    const now = Date.now();
    await fixture.accept(input, analysisFacts);
    await fixture.retire(input.assetId, input.sourceId, now - 1);
    await Effect.runPromise(
      fixture.port.admit({
        analysisInputId: input.analysisInputId,
        purpose: 'wallpaper-colors',
        now: now - 2,
        protection: { readId: randomUUID(), expiresAt: now + 60000 },
      })
    );
    expect(await claims(input.sourceId, now + 59999)).toBe(false);
    expect(await claims(input.sourceId, now + 60000)).toBe(true);
  }
);

it(
  'gives a contested Source either to the transfer or to cleanup, never to both',
  drivenAdapterIntegrationTests,
  async () => {
    for (let round = 0; round < 10; round++) {
      const input = analysisNotice();
      const now = Date.now();
      await fixture.accept(input, analysisFacts);
      await fixture.retire(input.assetId, input.sourceId, now);
      const [admitted, claimed] = await Promise.all([
        Effect.runPromise(
          fixture.port.admit({
            analysisInputId: input.analysisInputId,
            purpose: 'wallpaper-colors',
            now: now - 1,
            protection: { readId: randomUUID(), expiresAt: now + 60000 },
          })
        ),
        claims(input.sourceId, now),
      ]);
      expect(admitted.kind).toBe(claimed ? 'unavailable' : 'available');
    }
  }
);

it(
  'commits one analysis input when real first acceptances race, and rolls it back with them',
  drivenAdapterIntegrationTests,
  async () => {
    const assetId = `asset_${randomUUID()}`;
    await insertAsset(assetId);
    const store = await runtime.runPromise(SourceStore);
    const sources = sourcesHarness(store, controlledBytes());
    const recorded = async () =>
      (await pool.query('SELECT source_id FROM analysis_inputs WHERE asset_id = $1', [assetId]))
        .rows;
    try {
      const candidates = [
        await sources.prepare(assetId, 'one', { operation: 'add' }, '0'),
        await sources.prepare(assetId, 'two', { operation: 'add' }, '0'),
      ];
      await expect(
        Effect.runPromise(
          store.transact(assetId, null, (state) => ({
            state,
            result: null,
            analysisInput: {
              analysisInputId: 'analysis_not-default',
              sourceId: 'source_not-default',
              purpose: 'wallpaper-colors',
              context: { occurrence: { source: 'https://test', id: 'invalid' } },
            },
          }))
        )
      ).rejects.toThrow();
      expect(await recorded()).toEqual([]);
      const outcomes = await Promise.all(candidates.map((candidate) => candidate.accept()));
      const winner = outcomes.find((outcome) => outcome.kind === 'candidate');
      if (winner?.kind !== 'candidate') throw new Error('Expected one accepted Source');
      expect(outcomes.filter((outcome) => outcome.kind === 'candidate')).toHaveLength(1);
      await sources.accept(assetId, 'later', { operation: 'add' }, '1');
      expect(await recorded()).toEqual([{ source_id: winner.candidate.sourceId }]);
    } finally {
      await sources.dispose();
    }
  }
);
