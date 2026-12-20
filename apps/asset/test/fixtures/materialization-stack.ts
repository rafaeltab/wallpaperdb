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
import { Context, Effect, Layer, ManagedRuntime } from 'effect';
import { Pool } from 'pg';
import sharp from 'sharp';
import { expect } from 'vitest';
import { AuthorAuthentication } from '../../src/adapters/authors/index.js';
import {
  inspectionPostgresLayer,
  supplementaryInspectorLayer,
} from '../../src/adapters/inspection/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../../src/adapters/lifecycle/index.js';
import { materializationPostgresLayer } from '../../src/adapters/materialization/index.js';
import { NativeWork, nativeWorkLayer } from '../../src/adapters/native/index.js';
import {
  renditionProcessorLayer,
  sourcePostgresLayer,
  sourceStorageLayer,
} from '../../src/adapters/sources/index.js';
import { parseAuthority } from '../../src/authority.js';
import { Availability } from '../../src/capabilities/availability/index.js';
import { AssetDelivery } from '../../src/capabilities/delivery/index.js';
import { Inspection, makeInspectionLayer } from '../../src/capabilities/inspection/index.js';
import { LifecycleStore } from '../../src/capabilities/lifecycle/index.js';
import {
  makeMaterializationLayer,
  Materialization,
  type MaterializationConfiguration,
  type TargetReport,
} from '../../src/capabilities/materialization/index.js';
import {
  MaterializedBytes,
  MaterializedRecords,
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  sourcesLayer,
  type RenditionProcessingJob,
} from '../../src/capabilities/sources/index.js';
import { createHttpApp } from '../../src/http/index.js';
import { authorityFixture } from './authority.js';

export const authority = parseAuthority(authorityFixture());
const owner = { namespace: 'clerk-test', subject: 'owner' };
export const ownerHeaders = { authorization: 'Bearer owner' };

/** One Asset service over real Postgres, S3 and native processing, with seams to observe
 * materialization: a hook before each native job, the identities written, and records that
 * commit and then report a lost connection. */
/** Native files that hold a slot of the stack's one limiter, and the most seen at once. */
function nativeOccupancy() {
  const occupancy = {
    foreground: 0,
    background: 0,
    maxFiles: 0,
    maxBackgroundFiles: 0,
    /** Foreground files admitted while a background file held its slot. */
    foregroundBesideBackground: 0,
    enter(lane: 'foreground' | 'background') {
      occupancy[lane]++;
      if (lane === 'foreground' && occupancy.background > 0) occupancy.foregroundBesideBackground++;
      occupancy.maxFiles = Math.max(
        occupancy.maxFiles,
        occupancy.foreground + occupancy.background
      );
      occupancy.maxBackgroundFiles = Math.max(occupancy.maxBackgroundFiles, occupancy.background);
    },
    leave(lane: 'foreground' | 'background') {
      occupancy[lane]--;
    },
  };
  return occupancy;
}

export async function startMaterializationStack(
  bucket: string,
  options: { readonly timeoutMs?: number } = {}
) {
  const occupancy = nativeOccupancy();
  const Tester = createDefaultTesterBuilder()
    .with(DockerTesterBuilder)
    .with(S3TesterBuilder)
    .build();
  const tester = new Tester().withS3().withS3Bucket(bucket);
  await tester.setup();
  const postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  const pool = new Pool({ connectionString: postgres.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority));
  const s3 = tester.getS3();
  const stagingDir = await mkdtemp(join(tmpdir(), 'materialization-staging-'));
  const hooks: {
    beforeProcess: (job: RenditionProcessingJob) => Promise<unknown>;
    beforeSourceRead: (assetId: string) => Promise<unknown>;
    written: string[];
    ambiguousRecords: number;
  } = {
    /** Runs before each native job the materialization runtime starts. */
    beforeProcess: async () => undefined,
    /** Runs inside the native slot before rendition processing reads Source bytes, as slow
     * storage does. */
    beforeSourceRead: async () => undefined,
    /** Identities the materialization runtime wrote bytes for. */
    written: [],
    /** Records that commit and then report a lost connection. */
    ambiguousRecords: 0,
  };
  const sourceRuntime = () =>
    sourcePostgresLayer({
      databaseUrl: postgres.getConnectionUri(),
      ...authority.delivery,
      leaseMs: 1000,
    });
  // Every runtime of this one service shares one limiter, as the production process does.
  const limiter = ManagedRuntime.make(nativeWorkLayer(authority.nativeProcessing));
  const shared = await limiter.runPromise(NativeWork.use((port) => Effect.succeed(port)));
  const native = Layer.succeed(
    NativeWork,
    NativeWork.of({
      run: (lane, work) =>
        shared.run(
          lane,
          Effect.acquireUseRelease(
            Effect.sync(() => occupancy.enter(lane)),
            () => work,
            () => Effect.sync(() => occupancy.leave(lane))
          )
        ),
    })
  );
  const storage = sourceStorageLayer({
    endpoint: s3.endpoints.fromHost,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket,
  }).pipe(Layer.provide(native));
  const slowSourceReads = Layer.effectContext(
    Effect.gen(function* () {
      const context = yield* Effect.context<SourceBytes | MaterializedBytes>();
      const real = Context.get(context, SourceBytes);
      return Context.add(context, SourceBytes, {
        ...real,
        read: (sourceId, assetId, lifetimeMs) =>
          Effect.promise(() => hooks.beforeSourceRead(assetId)).pipe(
            Effect.andThen(real.read(sourceId, assetId, lifetimeMs))
          ),
      });
    })
  ).pipe(Layer.provide(storage));
  const processor = renditionProcessorLayer({
    timeoutMs: options.timeoutMs ?? authority.renditionProcessing.timeoutMs,
    stagingDir,
  }).pipe(Layer.provide(Layer.merge(native, slowSourceReads)));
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
  const inspection = ManagedRuntime.make(inspectionLayer);
  const observed = Layer.effect(
    RenditionProcessor,
    Effect.gen(function* () {
      const real = yield* RenditionProcessor;
      return RenditionProcessor.of({
        qualification: real.qualification,
        process: (job) =>
          Effect.promise(() => hooks.beforeProcess(job)).pipe(Effect.andThen(real.process(job))),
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
          Effect.sync(() => hooks.written.push(id)).pipe(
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
                hooks.ambiguousRecords-- > 0
                  ? Effect.fail(
                      new SourceFailure({ operation: 'record', cause: 'connection lost' })
                    )
                  : Effect.succeed(outcome)
              )
            ),
      });
    })
  ).pipe(Layer.provide(persistence));
  const materialization = ManagedRuntime.make(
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
  const lifecycle = ManagedRuntime.make(
    lifecyclePostgresLayer({
      databaseUrl: postgres.getConnectionUri(),
      revision: authority.identity,
      ...authority.delivery,
      leaseMs: 1000,
    })
  );
  const app = await createHttpApp(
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
          verify: (token) => Effect.succeed(token === ownerHeaders.authorization ? owner : null),
        })
      ),
      inspectionServices: inspectionLayer,
    }
  );

  let commands = 0;
  const createWallpaper = async () => {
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
  };
  const add = async (assetId: string, revision: string, bytes: Buffer) => {
    const intent = { operation: 'add', expectedSourceSetRevision: revision };
    const candidate = await app.inject({
      method: 'POST',
      url: `/assets/${assetId}/source-candidates`,
      headers: { ...ownerHeaders, 'idempotency-key': `${assetId}-${revision}` },
      payload: intent,
    });
    const id = candidate.json<{ candidateId: string }>().candidateId;
    await app.inject({
      method: 'PUT',
      url: `/assets/${assetId}/source-candidates/${id}/bytes`,
      headers: { ...ownerHeaders, 'content-type': 'application/octet-stream' },
      payload: bytes,
    });
    const accepted = await app.inject({
      method: 'POST',
      url: `/assets/${assetId}/source-candidates/${id}/accept`,
      headers: ownerHeaders,
      payload: intent,
    });
    const body = accepted.json<{ status: string; sourceId: string; sourceSetRevision: string }>();
    expect(body).toMatchObject({ status: 'accepted' });
    return body;
  };
  /** Runs materialization once on a replica started with another activated configuration. */
  const materializeUnder = async (configuration: MaterializationConfiguration) => {
    const replica = ManagedRuntime.make(
      makeMaterializationLayer(configuration, authority.renditionProcessing).pipe(
        Layer.provide(
          Layer.mergeAll(
            materializationPostgresLayer({
              databaseUrl: postgres.getConnectionUri(),
              ...authority.delivery,
              leaseMs: authority.renditionProcessing.timeoutMs + 30000,
            }),
            persistence,
            recordingBytes,
            observed
          )
        )
      )
    );
    try {
      return await replica.runPromise(Materialization.use((port) => port.run(20)));
    } finally {
      await replica.dispose();
    }
  };
  const inspect = () => inspection.runPromise(Inspection.use((port) => port.run(10)));
  const materialize = () => materialization.runPromise(Materialization.use((port) => port.run(20)));
  return {
    postgres,
    pool,
    app,
    hooks,
    occupancy,
    materialization,
    sourceRuntime,
    createWallpaper,
    add,
    inspect,
    materialize,
    materializeUnder,
    reconcile: async () => {
      await inspect();
      return materialize();
    },
    report: (assetId: string) =>
      materialization.runPromise(Materialization.use((port) => port.report(assetId))),
    close: async () => {
      await app.close();
      await inspection.dispose();
      await materialization.dispose();
      await lifecycle.dispose();
      await limiter.dispose();
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await pool.end();
      await postgres.stop();
      await tester.destroy();
    },
  };
}
export type MaterializationStack = Awaited<ReturnType<typeof startMaterializationStack>>;

/** A photo-like JPEG carrying private EXIF metadata, optionally tagged Display P3. */
export const photo = (width: number, height: number, options: { readonly p3?: boolean } = {}) => {
  const image = sharp({
    create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } },
  }).composite([
    {
      input: Buffer.from(
        `<svg width="${width}" height="${height}"><circle cx="${width / 2}" cy="${height / 2}" r="${height / 3}" fill="#e0a030"/></svg>`
      ),
    },
  ]);
  return image
    .withMetadata({
      exif: { IFD0: { Artist: 'Private Person', Copyright: 'Private' } },
      ...(options.p3 ? { icc: 'p3' } : {}),
    })
    .jpeg({ quality: 92 })
    .toBuffer();
};

/** A short name for a target: its dimensions and range. */
export const targetName = ({ target }: TargetReport) => {
  const request: Record<string, unknown> = JSON.parse(target);
  return `${request.width}x${request.height} ${request.range}`;
};
export const outcomeOf = (reports: readonly TargetReport[], name: string) =>
  reports.find((item) => targetName(item) === name)?.outcome;
