import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import {
  createStagedByteBudget,
  pictureCropLayer,
  sourcePostgresLayer,
  sourceStorageLayer,
} from '../src/adapters/sources/index.js';
import { parseAuthority } from '../src/authority.js';
import { Cleanup, cleanupLayer } from '../src/capabilities/cleanup/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import {
  type PictureCropRegion,
  type SourcePolicy,
  Sources,
  sourcesLayer,
  TemporaryPictures,
  temporaryPicturesLayer,
} from '../src/capabilities/sources/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { unusedRenditionProcessorLayer } from './fixtures/controlled-sources.js';
import {
  compareAppearance,
  cropSquare,
  decodeTransfer,
  mapColor,
  type Raster,
  resample,
  turnAndMirror,
} from './fixtures/hdr-color.js';
import { type Chart, chartSource, drain, pq10 } from './fixtures/hdr-processing.js';
import { decodeAvif, hdrToolchainDir } from './fixtures/hdr-tools.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { serviceCompositionTests } from './helpers/tags.js';

const bucket = 'temporary-pictures-private';
const authority = parseAuthority(authorityFixture());
const picture = authority.assetTypes.picture;
if (!picture) throw new Error('Expected a picture policy');
const owner = { namespace: 'clerk-test', subject: 'owner' };
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket(bucket);
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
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
  await closePool?.();
  await postgres?.stop();
  await tester.destroy();
});

/** One process of the Asset service, as far as pictures need it. */
function service(policy: SourcePolicy = picture) {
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
      temporaryPicturesLayer({ types }),
      cleanupLayer.pipe(Layer.provide(cleanupPostgresLayer(database)))
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          persistence,
          storage,
          unusedRenditionProcessorLayer,
          pictureCropLayer({ timeoutMs: 60000, stagedBudget, hdrToolchainDir }).pipe(
            Layer.provide(native)
          )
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

async function createPicture({ runtime }: Service) {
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

const first = { operation: 'add', expectedSourceSetRevision: '0' } as const;
type Intent = typeof first | { operation: 'replace-set'; expectedSourceSetRevision: string };

async function sendOriginal(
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
  const sent = await runtime.runPromise(
    TemporaryPictures.use((pictures) => pictures.upload(owner, assetId, candidateId, bytes))
  );
  expect(sent).toMatchObject({ kind: 'candidate', candidate: { status: 'awaiting-crop' } });
  return candidateId;
}
const crop = (
  { runtime }: Service,
  assetId: string,
  candidateId: string,
  region: PictureCropRegion
) =>
  runtime.runPromise(
    TemporaryPictures.use((pictures) => pictures.crop(owner, assetId, candidateId, region))
  );
const accept = (
  { runtime }: Service,
  assetId: string,
  candidateId: string,
  intent: Intent = first
) => runtime.runPromise(Sources.use((s) => s.accept(owner, assetId, candidateId, intent)));

async function acceptedBytes({ runtime }: Service, assetId: string) {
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
async function storedInput(candidateId: string) {
  const object = await tester.s3
    .getS3Client()
    .send(new GetObjectCommand(part(candidateId, 'input')));
  return Buffer.from((await object.Body?.transformToByteArray()) ?? []);
}
async function expectReclaimed(candidateId: string) {
  for (const name of ['input', 'canonical'] as const) {
    const head = await tester.s3.getS3Client().send(new HeadObjectCommand(part(candidateId, name)));
    expect([name, head.ContentLength, head.Metadata]).toEqual([name, 0, { reclaimed: 'true' }]);
  }
}

const toLight = (signal: Raster, chart: Chart) =>
  mapColor(signal, (rgb) => decodeTransfer(chart.transfer, chart.gamut, rgb));
/** The fixture-class limits of a 10-bit same-transfer path (see hdr-avif-processor.test.ts). */
const thresholds = {
  deltaEMean: 0.75,
  deltaEP95: 1.5,
  deltaEMax: 4,
  luminanceRelativeP95: 0.035,
  luminanceFloorNits: 0.025,
};
/** The left 64-pixel square of a 96 x 64 chart. */
const leftSquare = { x: 0, y: 0, width: 64 / 96, height: 1 };

describe('temporary pictures in the composed service', serviceCompositionTests, () => {
  it.each([
    { chart: pq10, irot: 0, mirror: 'none' },
    { chart: { ...pq10, transfer: 'hlg', alpha: true }, irot: 1, mirror: 'left-right' },
  ] satisfies { chart: Chart; irot: 0 | 1; mirror: 'none' | 'left-right' }[])(
    'accepts the crop of a $chart.transfer picture where it is displayed, still HDR and without private metadata',
    async ({ chart, irot, mirror }) => {
      const asset = service();
      try {
        const upright = toLight((await decodeAvif(await chartSource(chart))).signal, chart);
        const displayed = turnAndMirror(upright, irot, mirror);
        const body = await chartSource(chart, 0, true, {
          irot,
          ...(mirror === 'none' ? {} : { imir: 1 }),
        });
        expect(body.includes('HDR-FIXTURE-PRIVATE')).toBe(true);
        const assetId = await createPicture(asset);
        const candidateId = await sendOriginal(asset, assetId, body);
        const region = {
          x: 8 / displayed.width,
          y: 16 / displayed.height,
          width: 48 / displayed.width,
          height: 48 / displayed.height,
        };
        expect(await crop(asset, assetId, candidateId, region)).toMatchObject({
          candidate: { status: 'ready' },
        });
        expect(await accept(asset, assetId, candidateId)).toMatchObject({
          candidate: { status: 'accepted' },
        });
        const { facts, bytes } = await acceptedBytes(asset, assetId);
        expect(facts).toMatchObject({
          model: `hdr-${chart.transfer}-avif`,
          width: 512,
          height: 512,
          orientation: 1,
          hasAlpha: chart.alpha,
        });
        expect(bytes.length).toBeLessThanOrEqual(5242880);
        for (const secret of ['HDR-FIXTURE-PRIVATE', 'GPSLatitude'])
          expect(bytes.includes(secret)).toBe(false);
        const decoded = await decodeAvif(bytes);
        const appearance = compareAppearance(
          resample(cropSquare(displayed, 8, 16, 48), 512, 512),
          toLight(decoded.signal, chart),
          chart.gamut,
          thresholds
        );
        expect(appearance.failures).toEqual([]);
        await asset.reclaim();
        await expectReclaimed(candidateId);
        expect((await acceptedBytes(asset, assetId)).bytes).toEqual(bytes);
      } finally {
        await asset.dispose();
      }
    }
  );

  it('keeps the winning picture when two crops replace the same one', async () => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const [pq, hlg] = await Promise.all([
        chartSource(pq10),
        chartSource({ ...pq10, transfer: 'hlg' }),
      ]);
      const initial = await sendOriginal(asset, assetId, pq);
      await crop(asset, assetId, initial, leftSquare);
      await accept(asset, assetId, initial);
      const intent = { operation: 'replace-set', expectedSourceSetRevision: '1' } as const;
      const winner = await sendOriginal(asset, assetId, hlg, intent);
      const loser = await sendOriginal(asset, assetId, pq, intent);
      await crop(asset, assetId, winner, leftSquare);
      await crop(asset, assetId, loser, leftSquare);
      expect(await accept(asset, assetId, winner, intent)).toMatchObject({
        candidate: { status: 'accepted' },
      });
      expect(await accept(asset, assetId, loser, intent)).toEqual({
        kind: 'rejected',
        reason: 'source-set-conflict',
      });
      expect((await acceptedBytes(asset, assetId)).facts.model).toBe('hdr-hlg-avif');
    } finally {
      await asset.dispose();
    }
  });

  it('reclaims a cancelled picture after a restart and keeps an unfinished one', async () => {
    const before = service();
    const body = await chartSource(pq10);
    const assetId = await createPicture(before);
    const cancelled = await sendOriginal(before, assetId, body);
    const unfinished = await sendOriginal(before, assetId, body);
    await crop(before, assetId, cancelled, leftSquare);
    await before.runtime.runPromise(Sources.use((s) => s.cancel(owner, assetId, cancelled)));
    await before.dispose();
    const after = service();
    try {
      await after.reclaim();
      await expectReclaimed(cancelled);
      expect(await storedInput(unfinished)).toEqual(body);
      expect(await crop(after, assetId, unfinished, leftSquare)).toMatchObject({
        candidate: { status: 'ready' },
      });
    } finally {
      await after.dispose();
    }
  });

  it('reclaims a picture whose crop failed and one that was abandoned', async () => {
    const tight = service({
      ...picture,
      admission: { ...picture.admission, maxBytes: 64 },
    });
    const impatient = service({
      ...picture,
      temporaryInput: { ...picture.temporaryInput, abandonedMs: 3600000 },
    });
    try {
      const body = await chartSource(pq10);
      const failed = await createPicture(tight);
      const failedId = await sendOriginal(tight, failed, body);
      expect(await crop(tight, failed, failedId, leftSquare)).toMatchObject({
        candidate: { status: 'rejected', reason: 'encoded-size-limit' },
      });
      const abandoned = await createPicture(impatient);
      const abandonedId = await sendOriginal(impatient, abandoned, body);
      await pool.query(
        "UPDATE source_cleanup SET due_at = due_at - interval '1 hour' WHERE id = $1",
        [`candidate:${abandonedId}`]
      );
      await impatient.dispose();
      const restarted = service();
      try {
        await restarted.reclaim();
        await expectReclaimed(failedId);
        await expectReclaimed(abandonedId);
        expect(
          await restarted.runtime.runPromise(
            Sources.use((s) => s.status(owner, abandoned, abandonedId))
          )
        ).toMatchObject({ candidate: { status: 'rejected', reason: 'temporary-input-expired' } });
      } finally {
        await restarted.dispose();
      }
    } finally {
      await tight.dispose();
      await impatient.dispose();
    }
  });

  it('delivers nothing of a picture that is not accepted yet', async () => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, await chartSource(pq10));
      await crop(asset, assetId, candidateId, leftSquare);
      const request = {
        width: 'inherit',
        height: 'inherit',
        format: 'preserve',
        motion: 'preserve',
        range: 'preserve',
        gamut: 'preserve',
        depth: 'auto',
        transparency: 'preserve',
      } as const;
      expect(
        await asset.runtime.runPromise(
          Sources.use((s) => s.deliver(assetId, request, { bytes: true }))
        )
      ).toEqual({ kind: 'unavailable' });
    } finally {
      await asset.dispose();
    }
  });
});
