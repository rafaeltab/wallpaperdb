import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect } from 'vitest';
import { cleanupPostgresLayer } from '../../src/adapters/cleanup/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../../src/adapters/lifecycle/index.js';
import { nativeWorkLayer } from '../../src/adapters/native/index.js';
import {
  createStagedByteBudget,
  pictureCropLayer,
  sourcePostgresLayer,
  sourceStorageLayer,
} from '../../src/adapters/sources/index.js';
import { parseAuthority } from '../../src/authority.js';
import { Cleanup, cleanupLayer } from '../../src/capabilities/cleanup/index.js';
import { LifecycleStore } from '../../src/capabilities/lifecycle/index.js';
import {
  type PictureCropRegion,
  type SourcePolicy,
  Sources,
  sourcesLayer,
} from '../../src/capabilities/sources/index.js';
import { authorityFixture } from '../fixtures/authority.js';
import { unusedRenditionProcessorLayer } from '../fixtures/controlled-sources.js';
import { decodeTransfer, mapColor, type Raster } from '../fixtures/hdr-color.js';
import { type Chart, drain, removeHdrScratch } from '../fixtures/hdr-processing.js';
import { hdrToolchainDir } from '../fixtures/hdr-tools.js';
import { migrateAsset, openPool } from './postgres.js';

const bucket = 'temporary-pictures-private';
const authority = parseAuthority(authorityFixture());
const configured = authority.assetTypes.picture;
if (!configured) throw new Error('Expected a picture policy');
export const picture: SourcePolicy = configured;
export const owner = { namespace: 'clerk-test', subject: 'owner' };
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket(bucket);
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
export let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
/** Starts Postgres and object storage for the suite that calls it. */
export function useTemporaryPictureServices() {
  beforeAll(async () => {
    [postgres] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      tester.setup(),
    ]);
    ({ pool, close: closePool } = openPool(postgres.getConnectionUri()));
    await migrateAsset(pool);
    await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority));
  }, 60000);
  afterAll(async () => {
    await removeHdrScratch();
    await closePool?.();
    await postgres?.stop();
    await tester.destroy();
  });
}

/** One process of the Asset service, as far as pictures need it. */
export function service(policy: SourcePolicy = picture, stagingDir?: string) {
  const database = {
    databaseUrl: postgres.getConnectionUri(),
    ...authority.delivery,
    leaseMs: 1000,
  };
  const s3 = tester.getS3();
  const stagedBudget = createStagedByteBudget(268435456);
  const native = nativeWorkLayer();
  const persistence = sourcePostgresLayer(database);
  const storage = sourceStorageLayer({
    endpoint: s3.endpoints.fromHost,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket,
    stagedBudget,
    hdrToolchainDir,
  }).pipe(Layer.provide(native));
  const types = { picture: policy };
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      lifecyclePostgresLayer({ ...database, revision: authority.identity }),
      sourcesLayer({ revision: authority.identity, types }),
      cleanupLayer.pipe(Layer.provide(cleanupPostgresLayer(database)))
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          persistence,
          storage,
          unusedRenditionProcessorLayer,
          pictureCropLayer({
            timeoutMs: 60000,
            stagedBudget,
            hdrToolchainDir,
            ...(stagingDir ? { stagingDir } : {}),
          }).pipe(Layer.provide(native))
        )
      )
    )
  );
  return {
    runtime,
    reclaim: () => runtime.runPromise(Cleanup.use((cleanup) => cleanup.run(100))),
    dispose: () => runtime.dispose(),
  };
}
type Service = ReturnType<typeof service>;

export async function createPicture({ runtime }: Service) {
  const id = crypto.randomUUID();
  const created = await runtime.runPromise(
    LifecycleStore.use((store) =>
      store.accept({
        revision: authority.identity,
        applicationId: 'user',
        canonical: id,
        correlation: { commandId: id, applicationReference: id },
        decision: { kind: 'create', assetType: 'picture', owner },
        context: { occurrence: { source: 'https://test/user', id } },
      })
    )
  );
  if (created.outcome !== 'created') throw new Error('Expected a picture Asset');
  return created.assetId;
}

export const first = { operation: 'add', expectedSourceSetRevision: '0' } as const;
type Intent = typeof first | { operation: 'replace-set'; expectedSourceSetRevision: string };

/** Uploads an original and returns whatever the service made of it. */
export async function attemptOriginal(
  { runtime }: Service,
  assetId: string,
  body: Buffer,
  intent: Intent = first
) {
  const proposed = await runtime.runPromise(
    Sources.use((s) => s.create(owner, assetId, { ...intent, idempotencyKey: crypto.randomUUID() }))
  );
  if (proposed.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(proposed)}`);
  const { candidateId } = proposed.candidate;
  const bytes = Object.assign(
    (async function* () {
      yield body;
    })(),
    { cancel: () => {} }
  );
  return runtime.runPromise(
    Sources.use((sources) => sources.uploadTemporary(owner, assetId, candidateId, bytes))
  );
}
export async function sendOriginal(...args: Parameters<typeof attemptOriginal>) {
  const sent = await attemptOriginal(...args);
  if (sent.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(sent)}`);
  expect(sent.candidate).toMatchObject({ status: 'awaiting-crop' });
  return sent.candidate.candidateId;
}
export const crop = (
  { runtime }: Service,
  assetId: string,
  candidateId: string,
  region: PictureCropRegion
) =>
  runtime.runPromise(Sources.use((sources) => sources.crop(owner, assetId, candidateId, region)));
export const accept = (
  { runtime }: Service,
  assetId: string,
  candidateId: string,
  intent: Intent = first
) => runtime.runPromise(Sources.use((s) => s.accept(owner, assetId, candidateId, intent)));

export async function acceptedBytes({ runtime }: Service, assetId: string) {
  const listed = await runtime.runPromise(Sources.use((s) => s.list(owner, assetId)));
  if (listed.kind !== 'found') throw new Error('Expected the Asset');
  const [source, ...others] = listed.asset.sources;
  if (!source || others.length > 0) throw new Error('Expected one Source');
  const original = await runtime.runPromise(
    Sources.use((s) => s.original(owner, assetId, source.sourceId))
  );
  if (original.kind !== 'original') throw new Error('Expected the Source');
  return { facts: source.facts, bytes: await drain(original.bytes) };
}

const part = (candidateId: string, name: 'input' | 'canonical') => ({
  Bucket: bucket,
  Key: `asset-layout-1/private/candidates/${candidateId}/${name}`,
});
export async function storedInput(candidateId: string) {
  const object = await tester.s3
    .getS3Client()
    .send(new GetObjectCommand(part(candidateId, 'input')));
  return Buffer.from((await object.Body?.transformToByteArray()) ?? []);
}
export async function expectReclaimed(candidateId: string) {
  for (const name of ['input', 'canonical'] as const) {
    const head = await tester.s3.getS3Client().send(new HeadObjectCommand(part(candidateId, name)));
    expect([name, head.ContentLength, head.Metadata]).toEqual([name, 0, { reclaimed: 'true' }]);
  }
}

export const toLight = (signal: Raster, chart: Chart) =>
  mapColor(signal, (rgb) => decodeTransfer(chart.transfer, chart.gamut, rgb));
/** The fixture-class limits of a 10-bit same-transfer path (see hdr-avif-processor.test.ts). */
export const thresholds = {
  deltaEMean: 0.75,
  deltaEP95: 1.5,
  deltaEMax: 4,
  luminanceRelativeP95: 0.035,
  luminanceFloorNits: 0.025,
};
/** The left 64-pixel square of a 96 x 64 chart. */
export const leftSquare = { x: 0, y: 0, width: 64 / 96, height: 1 };
