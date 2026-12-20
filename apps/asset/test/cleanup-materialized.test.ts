import { createHash } from 'node:crypto';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Clock, Effect, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import {
  Cleanup,
  CleanupBytes,
  CleanupStore,
  cleanupLayer,
  type CleanupWork,
} from '../src/capabilities/cleanup/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import {
  MaterializedBytes,
  MaterializedRecords,
  SourceStore,
  type MaterializedRendition,
} from '../src/capabilities/sources/index.js';
import { limitedSourceStorage } from './fixtures/native.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from './helpers/tags.js';

const bucket = 'cleanup-materialized';
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket(bucket);
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
beforeAll(async () => {
  await tester.setup();
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await Effect.runPromise(activateLifecycle(container.getConnectionUri(), 'materialized-1'));
}, 120000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
  await tester.destroy();
});

const leaseMs = 60000;
const databaseOptions = () => ({
  databaseUrl: container.getConnectionUri(),
  maxAttempts: 5,
  retryDelayMs: 1,
  leaseMs,
});
const storage = () => {
  const s3 = tester.getS3();
  return limitedSourceStorage({
    endpoint: s3.endpoints.fromHost,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket,
    reclamationTimeoutMs: 5000,
  });
};
const sourceFacts = (digest: string) => ({
  digest,
  byteLength: 4,
  mimeType: 'image/png',
  model: 'sdr-png' as const,
  width: 2,
  height: 2,
});
const outputBytes = (seed: string) => new TextEncoder().encode(`materialized:${seed}`);
const rendition = (sourceId: string, sourceDigest: string, seed: string): MaterializedRendition => {
  const bytes = outputBytes(seed);
  return {
    materializedId: createHash('sha256').update(seed).digest('hex'),
    sourceId,
    sourceDigest,
    profileRevision: 'sdr-hq-1',
    facts: {
      width: 1,
      height: 1,
      format: 'png',
      mimeType: 'image/png',
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      orientation: 1,
    },
  };
};
const key = (assetId: string, materializedId: string) =>
  `asset-layout-1/assets/${assetId}/materialized/${materializedId}/output`;
const head = (assetId: string, materializedId: string) =>
  tester.s3
    .getS3Client()
    .send(new HeadObjectCommand({ Bucket: bucket, Key: key(assetId, materializedId) }));
const rows = async (assetId: string) =>
  (
    await pool.query<{ id: string; source_id: string }>(
      'SELECT id, source_id FROM materialized_renditions WHERE asset_id=$1 ORDER BY id',
      [assetId]
    )
  ).rows;

type Runtime = ManagedRuntime.ManagedRuntime<
  SourceStore | MaterializedRecords | MaterializedBytes,
  unknown
>;
async function storeMaterialized(
  runtime: Runtime,
  assetId: string,
  materialized: readonly MaterializedRendition[]
) {
  for (const item of materialized) {
    const bytes = outputBytes(seeds.get(item.materializedId) ?? '');
    await runtime.runPromise(
      MaterializedBytes.use((port) =>
        port.put(assetId, item.materializedId, bytes, item.facts.digest)
      )
    );
    expect(
      await runtime.runPromise(MaterializedRecords.use((records) => records.record(assetId, item)))
    ).toBe('recorded');
  }
}
const seeds = new Map<string, string>();
const renditions = (sourceId: string, digest: string, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const seed = `${sourceId}:${index}`;
    const item = rendition(sourceId, digest, seed);
    seeds.set(item.materializedId, seed);
    return item;
  });
const setSources = (runtime: Runtime, assetId: string, sourceIds: readonly string[]) =>
  runtime.runPromise(
    SourceStore.use((store) =>
      store.transact(assetId, null, (state) => {
        if (!state) throw new Error('Expected Asset');
        state.sources = sourceIds.map((sourceId) => ({
          sourceId,
          layout: 'asset-layout-1' as const,
          facts: sourceFacts(createHash('sha256').update(sourceId).digest('hex')),
        }));
        state.defaultSourceId = sourceIds[0] ?? null;
        return { state, result: undefined };
      })
    )
  );
const digestOf = (sourceId: string) => createHash('sha256').update(sourceId).digest('hex');

it(
  'fences and forgets a retired Source’s Materialized renditions in leased pages and replays a crash between storage and database',
  drivenAdapterIntegrationTests,
  async () => {
    const assetId = crypto.randomUUID(),
      retired = crypto.randomUUID(),
      active = crypto.randomUUID();
    await pool.query(
      "INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'materialized')",
      [assetId]
    );
    const runtime: Runtime = ManagedRuntime.make(
      Layer.merge(sourcePostgresLayer(databaseOptions()), storage())
    );
    const cleanup = ManagedRuntime.make(
      Layer.merge(cleanupPostgresLayer(databaseOptions()), storage())
    );
    const clockRuntime = ManagedRuntime.make(TestClock.layer());
    const clock = await clockRuntime.runPromise(Clock.Clock);
    const at = <A, E>(effect: Effect.Effect<A, E, CleanupStore | CleanupBytes>) =>
      cleanup.runPromise(effect.pipe(Effect.provideService(Clock.Clock, clock)));
    try {
      await setSources(runtime, assetId, [retired, active]);
      const derived = renditions(retired, digestOf(retired), 3),
        kept = renditions(active, digestOf(active), 1);
      await storeMaterialized(runtime, assetId, [...derived, ...kept]);
      await runtime.runPromise(
        SourceStore.use((store) =>
          store.transact(assetId, null, (state) => {
            if (!state) throw new Error('Expected Asset');
            state.sources = state.sources.filter((source) => source.sourceId === active);
            state.defaultSourceId = active;
            return {
              state,
              result: undefined,
              retirement: { sourceId: retired, evidenceExpiresAt: '2000-01-01T00:00:00Z' },
            };
          })
        )
      );
      // Nothing derived from the retired Source can be committed after cleanup is scheduled.
      const late = rendition(retired, digestOf(retired), `${retired}:late`);
      expect(
        await runtime.runPromise(
          MaterializedRecords.use((records) => records.record(assetId, late))
        )
      ).toBe('unavailable');

      // The database records availability at its own commit time.
      await clockRuntime.runPromise(TestClock.setTime(Date.now() + 5000));
      const [first] = await at(CleanupStore.use((store) => store.claim(100)));
      if (first?.id !== `source:${retired}`) throw new Error('Expected the retired Source');
      const page = await at(CleanupStore.use((store) => store.materialized(first, 2)));
      expect(page).toEqual(
        derived
          .map((item) => item.materializedId)
          .sort()
          .slice(0, 2)
      );
      await at(CleanupBytes.use((bytes) => bytes.reclaimMaterialized(assetId, page, first)));
      // The worker dies before forgetting; its claim expires and a new worker replays the page.
      await clockRuntime.runPromise(TestClock.adjust(leaseMs + 1));
      const [second] = await at(CleanupStore.use((store) => store.claim(100)));
      if (second?.id !== first.id) throw new Error('Expected the reclaimed responsibility');
      expect(second.attempts).toBe(2);
      await expect(
        at(CleanupStore.use((store) => store.materialized(first, 2)))
      ).rejects.toBeDefined();
      await expect(
        at(CleanupStore.use((store) => store.forgetMaterialized(first, page)))
      ).rejects.toBeDefined();
      expect(await at(CleanupStore.use((store) => store.materialized(second, 2)))).toEqual(page);
      for (;;) {
        const next = await at(CleanupStore.use((store) => store.materialized(second, 2)));
        if (next.length === 0) break;
        await at(CleanupBytes.use((bytes) => bytes.reclaimMaterialized(assetId, next, second)));
        await at(CleanupStore.use((store) => store.forgetMaterialized(second, next)));
      }
      await at(CleanupStore.use((store) => store.completed(second)));

      expect(await rows(assetId)).toEqual([{ id: kept[0]?.materializedId, source_id: active }]);
      for (const item of derived) {
        const fenced = await head(assetId, item.materializedId);
        expect(fenced.ContentLength).toBe(0);
        expect(fenced.Metadata).toEqual({ reclaimed: 'true' });
      }
      expect((await head(assetId, kept[0]?.materializedId ?? '')).ContentLength).toBe(
        kept[0]?.facts.byteLength
      );
      // A delayed conditional writer cannot restore fenced output bytes.
      const [restored] = derived;
      if (!restored) throw new Error('Expected a derived rendition');
      const writer = await runtime.runPromise(
        MaterializedBytes.use((port) =>
          Effect.exit(
            port.put(
              assetId,
              restored.materializedId,
              outputBytes(seeds.get(restored.materializedId) ?? ''),
              restored.facts.digest
            )
          )
        )
      );
      expect(writer._tag).toBe('Failure');
      expect(
        (await pool.query('SELECT status FROM source_cleanup WHERE id=$1', [first.id])).rows
      ).toEqual([{ status: 'completed' }]);
    } finally {
      await cleanup.dispose();
      await runtime.dispose();
      await clockRuntime.dispose();
    }
  }
);

it(
  'never forgets a Materialized rendition of an active Source, even under a held claim',
  drivenAdapterIntegrationTests,
  async () => {
    const assetId = crypto.randomUUID(),
      active = crypto.randomUUID();
    await pool.query(
      "INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'materialized')",
      [assetId]
    );
    const runtime: Runtime = ManagedRuntime.make(
      Layer.merge(sourcePostgresLayer(databaseOptions()), storage())
    );
    const cleanup = ManagedRuntime.make(cleanupPostgresLayer(databaseOptions()));
    try {
      await setSources(runtime, assetId, [active]);
      const kept = renditions(active, digestOf(active), 1);
      await storeMaterialized(runtime, assetId, kept);
      const work: CleanupWork = {
        id: `source:${active}`,
        assetId,
        leaseId: crypto.randomUUID(),
        attempts: 1,
        target: { kind: 'source', assetId, sourceId: active },
      };
      await pool.query(
        `INSERT INTO source_cleanup (id, asset_id, application_id, target, status, lease_id, attempts)
         VALUES ($1, $2, 'wallpaper', $3, 'reclaiming', $4, 1)
         ON CONFLICT (id) DO UPDATE SET status='reclaiming', lease_id=$4, attempts=1`,
        [work.id, assetId, JSON.stringify(work.target), work.leaseId]
      );
      const ids = kept.map((item) => item.materializedId);
      expect(
        await cleanup.runPromise(CleanupStore.use((store) => store.materialized(work, 10)))
      ).toEqual(ids);
      await expect(
        cleanup.runPromise(CleanupStore.use((store) => store.forgetMaterialized(work, ids)))
      ).rejects.toBeDefined();
      expect(await rows(assetId)).toEqual([{ id: ids[0], source_id: active }]);
    } finally {
      await cleanup.dispose();
      await runtime.dispose();
    }
  }
);

it(
  'removes every Materialized rendition of a purged Asset before finishing its deletion',
  serviceCompositionTests,
  async () => {
    const lifecycle = ManagedRuntime.make(
      lifecyclePostgresLayer({ ...databaseOptions(), revision: 'materialized-1' })
    );
    const runtime: Runtime = ManagedRuntime.make(
      Layer.merge(sourcePostgresLayer(databaseOptions()), storage())
    );
    const persistence = cleanupPostgresLayer(databaseOptions());
    const cleanup = ManagedRuntime.make(
      Layer.merge(
        cleanupLayer.pipe(Layer.provide(Layer.merge(persistence, storage()))),
        persistence
      )
    );
    try {
      const command = {
        revision: 'materialized-1',
        applicationId: 'wallpaper',
        canonical: crypto.randomUUID(),
        correlation: { commandId: crypto.randomUUID(), applicationReference: '' },
        decision: {
          kind: 'create' as const,
          assetType: 'wallpaper',
          owner: { namespace: 'clerk', subject: 'materialized-purge' },
        },
        context: { occurrence: { source: 'https://test/wallpaper', id: crypto.randomUUID() } },
      };
      const created = await lifecycle.runPromise(
        LifecycleStore.use((store) => store.accept(command))
      );
      if (created.outcome !== 'created') throw new Error('Expected Asset');
      const assetId = created.assetId,
        first = crypto.randomUUID(),
        second = crypto.randomUUID();
      await setSources(runtime, assetId, [first, second]);
      // More than one cleanup page for a single Source.
      const materialized = [
        ...renditions(first, digestOf(first), 34),
        ...renditions(second, digestOf(second), 2),
      ];
      await storeMaterialized(runtime, assetId, materialized);
      expect(
        await lifecycle.runPromise(
          LifecycleStore.use((store) =>
            store.accept({
              ...command,
              canonical: crypto.randomUUID(),
              correlation: { ...command.correlation, commandId: crypto.randomUUID() },
              decision: { kind: 'delete', assetId, evidenceRetentionMsByType: { wallpaper: 0 } },
            })
          )
        )
      ).toMatchObject({ outcome: 'deleted' });
      expect(await cleanup.runPromise(Cleanup.use((service) => service.run(100)))).toMatchObject({
        failed: 0,
      });
      expect(
        (
          await pool.query('SELECT id, status FROM source_cleanup WHERE asset_id=$1 ORDER BY id', [
            assetId,
          ])
        ).rows
      ).toEqual([first, second].sort().map((id) => ({ id: `source:${id}`, status: 'completed' })));
      await cleanup.runPromise(CleanupStore.use((store) => store.claim(100)));

      expect(await rows(assetId)).toEqual([]);
      for (const item of materialized) {
        const fenced = await head(assetId, item.materializedId);
        expect(fenced.ContentLength).toBe(0);
        expect(fenced.Metadata).toEqual({ reclaimed: 'true' });
      }
      expect(
        (
          await pool.query('SELECT cleanup_pending FROM asset_deletions WHERE asset_id=$1', [
            assetId,
          ])
        ).rows
      ).toEqual([{ cleanup_pending: false }]);
    } finally {
      await cleanup.dispose();
      await runtime.dispose();
      await lifecycle.dispose();
    }
  }
);
