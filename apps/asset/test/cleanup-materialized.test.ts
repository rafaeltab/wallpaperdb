import { createHash } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Cause, Clock, Effect, Exit, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import { storedOutput } from './fixtures/materialized.js';
import {
  Cleanup,
  CleanupBytes,
  CleanupStore,
  cleanupLayer,
} from '../src/capabilities/cleanup/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import {
  MaterializedBytes,
  MaterializedRecords,
  SourceStore,
  type MaterializedRendition,
} from '../src/capabilities/sources/index.js';
import { activateAs } from './fixtures/authority.js';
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
  await activateAs(container, 'materialized-1');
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
const rendition = (sourceId: string, sourceDigest: string, seed: string): MaterializedRendition =>
  storedOutput({
    materializedId: createHash('sha256').update(seed).digest('hex'),
    sourceId,
    sourceDigest,
    bytes: outputBytes(seed),
    width: 1,
    height: 1,
    format: 'png',
  });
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

const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
const claimLost = { cause: { _tag: 'CleanupClaimLostError' } };

/** An Asset whose `retired` Source left after both Sources stored Materialized renditions. */
async function retiredSourceFixture() {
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
  // The database records claim availability at its own commit time.
  await clockRuntime.runPromise(TestClock.setTime(Date.now() + 5000));
  const at = <A, E>(effect: Effect.Effect<A, E, CleanupStore | CleanupBytes>) =>
    cleanup.runPromise(effect.pipe(Effect.provideService(Clock.Clock, clock)));
  const claim = async () => {
    // Earlier tests share the database, so other responsibilities may be claimable too.
    const work = (await at(CleanupStore.use((store) => store.claim(100)))).find(
      (claimed) => claimed.id === `source:${retired}`
    );
    if (!work) throw new Error('Expected the retired Source');
    return work;
  };
  const read = (item: MaterializedRendition) =>
    runtime.runPromise(
      MaterializedBytes.use((port) =>
        Effect.exit(port.read(assetId, item).pipe(Effect.tap((staged) => staged.close())))
      )
    );
  return {
    assetId,
    retired,
    derived,
    kept,
    runtime,
    at,
    claim,
    read,
    expireLease: () => clockRuntime.runPromise(TestClock.adjust(leaseMs + 1)),
    close: async () => {
      await cleanup.dispose();
      await runtime.dispose();
      await clockRuntime.dispose();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof retiredSourceFixture>>;
const withRetiredSource = (test: (fixture: Fixture) => Promise<void>) => async () => {
  const fixture = await retiredSourceFixture();
  try {
    await test(fixture);
  } finally {
    await fixture.close();
  }
};
const derivedIds = (fixture: Fixture) => fixture.derived.map((item) => item.materializedId).sort();

it(
  'refuses to record a Materialized rendition of a Source whose cleanup is scheduled',
  drivenAdapterIntegrationTests,
  withRetiredSource(async ({ assetId, retired, runtime }) => {
    const late = rendition(retired, digestOf(retired), `${retired}:late`);
    expect(
      await runtime.runPromise(MaterializedRecords.use((records) => records.record(assetId, late)))
    ).toBe('unavailable');
  })
);

it(
  'reclaims a retired Source’s Materialized renditions page by page and keeps the active Source’s',
  drivenAdapterIntegrationTests,
  withRetiredSource(async (fixture) => {
    const { assetId, at, kept, runtime } = fixture;
    const work = await fixture.claim();
    const pages: string[][] = [];
    for (;;) {
      const page = await at(CleanupStore.use((store) => store.materialized(work, 2)));
      if (page.length === 0) break;
      pages.push([...page]);
      await at(CleanupBytes.use((bytes) => bytes.reclaimMaterialized(assetId, page, work)));
      await at(CleanupStore.use((store) => store.forgetMaterialized(work, page)));
    }
    const ids = derivedIds(fixture);
    expect(pages).toEqual([ids.slice(0, 2), ids.slice(2)]);
    for (const item of fixture.derived)
      expect(failureOf(await fixture.read(item))).toMatchObject({ _tag: 'SourceFailure' });
    const [active] = kept;
    if (!active) throw new Error('Expected an active rendition');
    expect(
      await runtime.runPromise(
        MaterializedRecords.use((records) => records.record(assetId, active))
      )
    ).toBe('replayed');
    expect(Exit.isSuccess(await fixture.read(active))).toBe(true);
  })
);

it(
  'fences and forgets output a quarantined materialization wrote but never recorded',
  drivenAdapterIntegrationTests,
  withRetiredSource(async (fixture) => {
    const { assetId, at, retired, runtime } = fixture;
    const orphan = rendition(retired, digestOf(retired), `${retired}:orphan`);
    await runtime.runPromise(
      MaterializedBytes.use((port) =>
        port.put(
          assetId,
          orphan.materializedId,
          outputBytes(`${retired}:orphan`),
          orphan.facts.digest
        )
      )
    );
    await pool.query(
      'INSERT INTO materialization_writes (asset_id, materialized_id, source_id) VALUES ($1, $2, $3)',
      [assetId, orphan.materializedId, retired]
    );
    const work = await fixture.claim();
    const page = await at(CleanupStore.use((store) => store.materialized(work, 100)));
    expect(page).toEqual([...derivedIds(fixture), orphan.materializedId].sort());
    await at(CleanupBytes.use((bytes) => bytes.reclaimMaterialized(assetId, page, work)));
    await at(CleanupStore.use((store) => store.forgetMaterialized(work, page)));
    expect(failureOf(await fixture.read(orphan))).toMatchObject({ _tag: 'SourceFailure' });
    const writes = await pool.query('SELECT 1 FROM materialization_writes WHERE asset_id = $1', [
      assetId,
    ]);
    expect(writes.rowCount).toBe(0);
  })
);

it(
  'replays a page fenced before a crash under the next claim and then forgets it',
  drivenAdapterIntegrationTests,
  withRetiredSource(async (fixture) => {
    const { assetId, at } = fixture;
    const first = await fixture.claim();
    const page = await at(CleanupStore.use((store) => store.materialized(first, 2)));
    await at(CleanupBytes.use((bytes) => bytes.reclaimMaterialized(assetId, page, first)));
    // The worker dies before forgetting; its claim expires and a new worker takes over.
    await fixture.expireLease();
    const second = await fixture.claim();
    expect(await at(CleanupStore.use((store) => store.materialized(second, 2)))).toEqual(page);
    await at(CleanupBytes.use((bytes) => bytes.reclaimMaterialized(assetId, page, second)));
    await at(CleanupStore.use((store) => store.forgetMaterialized(second, page)));
    expect(await at(CleanupStore.use((store) => store.materialized(second, 100)))).toEqual(
      derivedIds(fixture).filter((id) => !page.includes(id))
    );
  })
);

it(
  'rejects listing and forgetting Materialized renditions under an expired claim',
  drivenAdapterIntegrationTests,
  withRetiredSource(async (fixture) => {
    const { at } = fixture;
    const stale = await fixture.claim();
    await fixture.expireLease();
    const current = await fixture.claim();
    const ids = derivedIds(fixture);
    expect(
      failureOf(await at(Effect.exit(CleanupStore.use((store) => store.materialized(stale, 2)))))
    ).toMatchObject(claimLost);
    expect(
      failureOf(
        await at(Effect.exit(CleanupStore.use((store) => store.forgetMaterialized(stale, ids))))
      )
    ).toMatchObject(claimLost);
    expect(await at(CleanupStore.use((store) => store.materialized(current, 100)))).toEqual(ids);
  })
);

it(
  'keeps a delayed conditional writer from restoring fenced Materialized output',
  drivenAdapterIntegrationTests,
  withRetiredSource(async (fixture) => {
    const { assetId, at, runtime } = fixture;
    const [restored] = fixture.derived;
    if (!restored) throw new Error('Expected a derived rendition');
    const work = await fixture.claim();
    await at(
      CleanupBytes.use((bytes) =>
        bytes.reclaimMaterialized(assetId, [restored.materializedId], work)
      )
    );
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
    expect(failureOf(writer)).toMatchObject({ _tag: 'SourceFailure' });
    expect(failureOf(await fixture.read(restored))).toMatchObject({ _tag: 'SourceFailure' });
  })
);

it('removes every Materialized rendition of a purged Asset', serviceCompositionTests, async () => {
  const lifecycle = ManagedRuntime.make(
    lifecyclePostgresLayer({ ...databaseOptions(), revision: 'materialized-1' })
  );
  const runtime: Runtime = ManagedRuntime.make(
    Layer.merge(sourcePostgresLayer(databaseOptions()), storage())
  );
  const persistence = cleanupPostgresLayer(databaseOptions());
  const cleanup = ManagedRuntime.make(
    cleanupLayer.pipe(Layer.provide(Layer.merge(persistence, storage())))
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

    // Materialized rows have no read port once their Asset is purged.
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS count FROM materialized_renditions WHERE asset_id=$1',
          [assetId]
        )
      ).rows
    ).toEqual([{ count: 0 }]);
    for (const item of materialized)
      expect(
        failureOf(
          await runtime.runPromise(
            MaterializedBytes.use((port) => Effect.exit(port.read(assetId, item)))
          )
        )
      ).toMatchObject({ _tag: 'SourceFailure' });
  } finally {
    await cleanup.dispose();
    await runtime.dispose();
    await lifecycle.dispose();
  }
});
