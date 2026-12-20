import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Exit, Layer, ManagedRuntime } from 'effect';
import { Pool } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import {
  inspectionPostgresLayer,
  supplementaryInspectorLayer,
} from '../src/adapters/inspection/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { materializationPostgresLayer } from '../src/adapters/materialization/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import {
  renditionProcessorLayer,
  sourcePostgresLayer,
  sourceStorageLayer,
} from '../src/adapters/sources/index.js';
import { parseAuthority } from '../src/authority.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import { Inspection, makeInspectionLayer } from '../src/capabilities/inspection/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import {
  makeMaterializationLayer,
  Materialization,
  MaterializationStore,
  type TargetReport,
} from '../src/capabilities/materialization/index.js';
import {
  MaterializedBytes,
  MaterializedRecords,
  RenditionProcessor,
  SourceFailure,
  SourceStore,
  sourcesLayer,
  type RenditionProcessingJob,
} from '../src/capabilities/sources/index.js';
import { createHttpApp } from '../src/http/index.js';
import { materializationStoreContract } from './contracts/materialization-store.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from './helpers/tags.js';

const authority = parseAuthority(authorityFixture());
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('materialization-private');
const owner = { namespace: 'clerk-test', subject: 'owner' };
const headers = { authorization: 'Bearer owner' };
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let stagingDir: string;
let lifecycle: ManagedRuntime.ManagedRuntime<LifecycleStore, unknown>;
let inspection: ManagedRuntime.ManagedRuntime<Inspection, unknown>;
let materialization: ManagedRuntime.ManagedRuntime<Materialization | MaterializedBytes, unknown>;
let app: Awaited<ReturnType<typeof createHttpApp>>;
/** Runs before each native job the materialization runtime starts. */
let beforeProcess: (job: RenditionProcessingJob) => Promise<void> = async () => undefined;
/** Identities the materialization runtime wrote bytes for. */
const written: string[] = [];
/** Records that commit and then report a lost connection. */
let ambiguousRecords = 0;

const sourceRuntime = () =>
  sourcePostgresLayer({
    databaseUrl: postgres.getConnectionUri(),
    ...authority.delivery,
    leaseMs: 1000,
  });

beforeAll(async () => {
  await tester.setup();
  postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: postgres.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority));
  const s3 = tester.getS3();
  stagingDir = await mkdtemp(join(tmpdir(), 'materialization-staging-'));
  const native = nativeWorkLayer(authority.nativeProcessing);
  const storage = sourceStorageLayer({
    endpoint: s3.endpoints.fromHost,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket: 'materialization-private',
  }).pipe(Layer.provide(native));
  const processor = renditionProcessorLayer({
    timeoutMs: authority.renditionProcessing.timeoutMs,
    stagingDir,
  }).pipe(Layer.provide(Layer.merge(native, storage)));
  const persistence = sourceRuntime();
  const services = sourcesLayer({
    revision: authority.identity,
    types: authority.assetTypes,
    renditionLimits: authority.renditionProcessing,
  }).pipe(Layer.provide(Layer.mergeAll(persistence, storage, processor)));
  const inspectionLayer = makeInspectionLayer(authority.renditionProcessing).pipe(
    Layer.provide(processor),
    Layer.provide(
      Layer.merge(
        inspectionPostgresLayer({
          databaseUrl: postgres.getConnectionUri(),
          ...authority.delivery,
          leaseMs: authority.inspection.timeoutMs + 30000,
        }),
        supplementaryInspectorLayer(authority.inspection).pipe(
          Layer.provide(Layer.merge(native, storage))
        )
      )
    )
  );
  inspection = ManagedRuntime.make(inspectionLayer);
  const observed = Layer.effect(
    RenditionProcessor,
    Effect.gen(function* () {
      const real = yield* RenditionProcessor;
      return RenditionProcessor.of({
        qualification: real.qualification,
        process: (job) =>
          Effect.promise(() => beforeProcess(job)).pipe(Effect.andThen(real.process(job))),
      });
    })
  ).pipe(Layer.provide(processor));
  const recordingBytes = Layer.effect(
    MaterializedBytes,
    Effect.gen(function* () {
      const real = yield* MaterializedBytes;
      return MaterializedBytes.of({
        ...real,
        put: (assetId, id, bytes, digest) =>
          Effect.sync(() => written.push(id)).pipe(
            Effect.andThen(real.put(assetId, id, bytes, digest))
          ),
      });
    })
  ).pipe(Layer.provide(storage));
  const ambiguous = Layer.effect(
    MaterializedRecords,
    Effect.gen(function* () {
      const real = yield* MaterializedRecords;
      return MaterializedRecords.of({
        record: (assetId, rendition) =>
          real
            .record(assetId, rendition)
            .pipe(
              Effect.andThen((outcome) =>
                ambiguousRecords-- > 0
                  ? Effect.fail(
                      new SourceFailure({ operation: 'record', cause: 'connection lost' })
                    )
                  : Effect.succeed(outcome)
              )
            ),
      });
    })
  ).pipe(Layer.provide(persistence));
  materialization = ManagedRuntime.make(
    Layer.merge(
      makeMaterializationLayer(authority.materialization, authority.renditionProcessing).pipe(
        Layer.provide(
          Layer.mergeAll(
            materializationPostgresLayer({
              databaseUrl: postgres.getConnectionUri(),
              ...authority.delivery,
              retryDelayMs: 1,
              leaseMs: authority.renditionProcessing.timeoutMs + 30000,
            }),
            persistence,
            recordingBytes,
            ambiguous,
            observed
          )
        )
      ),
      storage
    )
  );
  lifecycle = ManagedRuntime.make(
    lifecyclePostgresLayer({
      databaseUrl: postgres.getConnectionUri(),
      revision: authority.identity,
      ...authority.delivery,
      leaseMs: 1000,
    })
  );
  app = await createHttpApp(
    { nodeEnv: 'test', port: 3003 },
    Layer.merge(
      Layer.succeed(Availability, {
        health: () => Effect.die('unused'),
        ready: () => Effect.die('unused'),
      }),
      Layer.succeed(AssetDelivery, {
        wallpaper: () => Effect.die('unused'),
        picture: () => Effect.die('unused'),
      })
    ),
    {
      sourceServices: Layer.merge(
        services,
        Layer.succeed(AuthorAuthentication, {
          verify: (token) => Effect.succeed(token === headers.authorization ? owner : null),
        })
      ),
      inspectionServices: inspectionLayer,
    }
  );
}, 180000);
afterAll(async () => {
  await app?.close();
  await inspection?.dispose();
  await materialization?.dispose();
  await lifecycle?.dispose();
  await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  await pool?.end();
  await postgres?.stop();
  await tester.destroy();
});

let commands = 0;
async function createWallpaper() {
  const id = `materialization-${++commands}`;
  const created = await lifecycle.runPromise(
    LifecycleStore.use((store) =>
      store.accept({
        revision: authority.identity,
        applicationId: 'wallpaper',
        canonical: id,
        correlation: { commandId: id, applicationReference: id },
        decision: { kind: 'create', assetType: 'wallpaper', owner },
        context: { occurrence: { source: 'https://test/application', id } },
      })
    )
  );
  if (created.outcome !== 'created') throw new Error('Expected Asset');
  return created.assetId;
}

async function add(assetId: string, revision: string, bytes: Buffer) {
  const intent = { operation: 'add', expectedSourceSetRevision: revision };
  const candidate = await app.inject({
    method: 'POST',
    url: `/assets/${assetId}/source-candidates`,
    headers: { ...headers, 'idempotency-key': `${assetId}-${revision}` },
    payload: intent,
  });
  const id = candidate.json<{ candidateId: string }>().candidateId;
  await app.inject({
    method: 'PUT',
    url: `/assets/${assetId}/source-candidates/${id}/bytes`,
    headers: { ...headers, 'content-type': 'application/octet-stream' },
    payload: bytes,
  });
  const accepted = await app.inject({
    method: 'POST',
    url: `/assets/${assetId}/source-candidates/${id}/accept`,
    headers,
    payload: intent,
  });
  const body = accepted.json<{ status: string; sourceId: string; sourceSetRevision: string }>();
  expect(body).toMatchObject({ status: 'accepted' });
  return body;
}

/** A photo-like JPEG carrying private EXIF metadata. */
const photo = (width: number, height: number) =>
  sharp({
    create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } },
  })
    .composite([
      {
        input: Buffer.from(
          `<svg width="${width}" height="${height}"><circle cx="${width / 2}" cy="${height / 2}" r="${height / 3}" fill="#e0a030"/></svg>`
        ),
      },
    ])
    .withMetadata({ exif: { IFD0: { Artist: 'Private Person', Copyright: 'Private' } } })
    .jpeg({ quality: 92 })
    .toBuffer();

const reconcile = async () => {
  await inspection.runPromise(Inspection.use((port) => port.run(10)));
  return materialization.runPromise(Materialization.use((port) => port.run(20)));
};
const report = (assetId: string) =>
  materialization.runPromise(Materialization.use((port) => port.report(assetId)));
const target = ({ target }: TargetReport) => {
  const request: Record<string, unknown> = JSON.parse(target);
  return `${request.width}x${request.height} ${request.range}`;
};
const outcomeOf = (reports: readonly TargetReport[], name: string) =>
  reports.find((item) => target(item) === name)?.outcome;

describe('materialization after Source acceptance', serviceCompositionTests, () => {
  it('stores applicable SDR targets without private metadata, and delivery serves them', {
    timeout: 180000,
  }, async () => {
    const assetId = await createWallpaper();
    const input = await photo(2560, 1440);
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const source = await add(assetId, '0', input);
    await reconcile();

    const reports = await report(assetId);
    const counts: Record<string, number> = {};
    for (const { outcome } of reports) counts[outcome.kind] = (counts[outcome.kind] ?? 0) + 1;
    expect(counts).toEqual({ materialized: 3, source: 2, inapplicable: 8, unqualified: 12 });
    expect(outcomeOf(reports, '3840x2160 sdr')).toEqual({
      kind: 'inapplicable',
      reason: 'no-full-frame-source',
    });
    expect(outcomeOf(reports, '2560x1440 sdr')).toEqual({
      kind: 'source',
      sourceId: source.sourceId,
    });
    const stored = outcomeOf(reports, '1920x1080 sdr');
    if (stored?.kind !== 'materialized') throw new Error('Expected a stored rendition');

    const delivered = await app.inject({ url: `/assets/${assetId}?w=1920&h=1080` });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.headers['content-type']).toBe('image/jpeg');
    expect(String(delivered.headers.etag)).toContain(stored.materializedId);
    const output = await sharp(delivered.rawPayload).metadata();
    expect(output).toMatchObject({ width: 1920, height: 1080, format: 'jpeg' });
    expect(output.exif).toBeUndefined();
    expect(output.xmp).toBeUndefined();
    expect(output.iptc).toBeUndefined();
  });

  it('commits once across an ambiguous record and replays the same identities', {
    timeout: 180000,
  }, async () => {
    const assetId = await createWallpaper();
    await add(assetId, '0', await photo(1920, 1080));
    written.length = 0;
    ambiguousRecords = 1;
    await reconcile();
    // The retry finds the committed record and reuses its identity.
    const settled = async () => {
      const reports = await report(assetId);
      return reports.length > 0 && reports.every(({ outcome }) => outcome.kind !== 'failed');
    };
    for (let attempt = 0; attempt < 5 && !(await settled()); attempt++)
      await materialization.runPromise(Materialization.use((port) => port.run(20)));
    const reports = await report(assetId);
    const stored = reports.flatMap((item) =>
      item.outcome.kind === 'materialized' ? [{ size: target(item), ...item.outcome }] : []
    );
    expect(stored.map((item) => item.size).sort()).toEqual(['1280x720 sdr', '1600x900 sdr']);
    // Each identity was written once: the replay did not generate again.
    expect([...written].sort()).toEqual(stored.map((item) => item.materializedId).sort());
    for (const { size, materializedId } of stored) {
      const [width, height] = (size.split(' ')[0] ?? '').split('x');
      const delivered = await app.inject({ url: `/assets/${assetId}?w=${width}&h=${height}` });
      expect(String(delivered.headers.etag)).toContain(materializedId);
    }
  });

  it('never makes output of a Source withdrawn during generation eligible', {
    timeout: 180000,
  }, async () => {
    const assetId = await createWallpaper();
    const first = await add(assetId, '0', await photo(2560, 1440));
    const second = await add(assetId, first.sourceSetRevision, await photo(1920, 1080));
    await inspection.runPromise(Inspection.use((port) => port.run(10)));
    written.length = 0;
    beforeProcess = async (job) => {
      if (job.sourceId !== second.sourceId || job.width !== 1280) return;
      const withdrawn = await app.inject({
        method: 'DELETE',
        url: `/assets/${assetId}/sources/${second.sourceId}`,
        headers,
        payload: { expectedSourceSetRevision: second.sourceSetRevision },
      });
      expect(withdrawn.statusCode).toBe(200);
    };
    try {
      await materialization.runPromise(Materialization.use((port) => port.run(20)));
    } finally {
      beforeProcess = async () => undefined;
    }
    expect(outcomeOf(await report(assetId), '1280x720 sdr')).toEqual({
      kind: 'inapplicable',
      reason: 'source-withdrawn',
    });
    const late = written[0];
    if (!late) throw new Error('Expected written output');
    const delivered = await app.inject({ url: `/assets/${assetId}?w=1280&h=720` });
    expect(delivered.statusCode).toBe(200);
    expect(String(delivered.headers.etag)).not.toContain(late);
    expect(String(delivered.headers.etag)).not.toContain(second.sourceId);
    // The fence outlasts the refusal: a delayed writer cannot restore the output.
    const bytes = new Uint8Array([1]);
    const restore = await materialization.runPromiseExit(
      MaterializedBytes.use((port) =>
        port.put(assetId, late, bytes, createHash('sha256').update(bytes).digest('hex'))
      )
    );
    expect(Exit.isFailure(restore)).toBe(true);
  });
});

materializationStoreContract(drivenAdapterIntegrationTests, async () => {
  const runtime = ManagedRuntime.make(
    Layer.merge(
      materializationPostgresLayer({
        databaseUrl: postgres.getConnectionUri(),
        maxAttempts: 3,
        retryDelayMs: 1,
        leaseMs: 30000,
      }),
      sourceRuntime()
    )
  );
  const port = await runtime.runPromise(MaterializationStore);
  const sources = await runtime.runPromise(SourceStore);
  return {
    port,
    revision: authority.materialization.revision,
    schedule: async (assetId) => {
      await pool.query(
        `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner') ON CONFLICT DO NOTHING`,
        [assetId]
      );
      const sourceId = `source_${randomUUID()}`;
      await Effect.runPromise(
        sources.transact(assetId, null, (state) => {
          if (!state) throw new Error('Missing Asset');
          state.sources.push({
            sourceId,
            layout: 'asset-layout-1',
            facts: {
              model: 'sdr-jpeg',
              mimeType: 'image/jpeg',
              width: 1920,
              height: 1080,
              byteLength: 100,
              digest: '1'.repeat(64),
            },
          });
          state.defaultSourceId ??= sourceId;
          return { state, result: undefined };
        })
      );
    },
    expireLease: async (assetId) => {
      await pool.query(
        "UPDATE materialization_jobs SET available_at = now() - interval '1 second' WHERE asset_id = $1 AND status = 'running'",
        [assetId]
      );
    },
    close: () => runtime.dispose(),
  };
});
