import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Pool } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import {
  inspectionPostgresLayer,
  supplementaryInspectorLayer,
} from '../src/adapters/inspection/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { encodeStored, nativeWorkLayer } from '../src/adapters/native/index.js';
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
  MaterializedBytes,
  MaterializedRecords,
  sourcesLayer,
  type MaterializedRendition,
} from '../src/capabilities/sources/index.js';
import { createHttpApp } from '../src/http/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { serviceCompositionTests } from './helpers/tags.js';

const authority = parseAuthority(authorityFixture());
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('materialized-private');
const owner = { namespace: 'clerk-test', subject: 'owner' };
const headers = { authorization: 'Bearer owner' };
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let lifecycle: ManagedRuntime.ManagedRuntime<LifecycleStore, unknown>;
let inspectionRunner: ManagedRuntime.ManagedRuntime<Inspection, unknown>;
let stagingDir: string;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let stored: ManagedRuntime.ManagedRuntime<MaterializedRecords | MaterializedBytes, unknown>;
beforeAll(async () => {
  await tester.setup();
  postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: postgres.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority));
  const s3 = tester.getS3();
  stagingDir = await mkdtemp(join(tmpdir(), 'materialized-delivery-staging-'));
  const native = nativeWorkLayer(authority.nativeProcessing);
  const storage = sourceStorageLayer({
    endpoint: tester.getS3().endpoints.fromHost,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket: 'materialized-private',
  }).pipe(Layer.provide(native));
  const processor = renditionProcessorLayer({
    timeoutMs: authority.renditionProcessing.timeoutMs,
    stagingDir,
  }).pipe(Layer.provide(Layer.merge(native, storage)));
  const services = sourcesLayer({
    revision: authority.identity,
    types: authority.assetTypes,
    renditionLimits: authority.renditionProcessing,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        sourcePostgresLayer({
          databaseUrl: postgres.getConnectionUri(),
          ...authority.delivery,
          leaseMs: 1000,
        }),
        storage,
        processor
      )
    )
  );
  const inspection = makeInspectionLayer(authority.renditionProcessing).pipe(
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
  inspectionRunner = ManagedRuntime.make(inspection);
  // The test stands in for #457 generation, writing through the production record and byte ports.
  stored = ManagedRuntime.make(
    Layer.merge(
      sourcePostgresLayer({
        databaseUrl: postgres.getConnectionUri(),
        ...authority.delivery,
        leaseMs: 1000,
      }),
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
      inspectionServices: inspection,
    }
  );
}, 120000);
afterAll(async () => {
  await app?.close();
  await inspectionRunner?.dispose();
  await stored?.dispose();
  await lifecycle?.dispose();
  await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  await pool?.end();
  await postgres?.stop();
  await tester.destroy();
});

let commands = 0;
async function createAsset(assetType: 'picture' | 'wallpaper') {
  const id = `materialized-${++commands}`;
  const created = await lifecycle.runPromise(
    LifecycleStore.use((store) =>
      store.accept({
        revision: authority.identity,
        applicationId: assetType === 'picture' ? 'user' : 'wallpaper',
        canonical: id,
        correlation: { commandId: id, applicationReference: id },
        decision: { kind: 'create', assetType, owner },
        context: { occurrence: { source: 'https://test/application', id } },
      })
    )
  );
  if (created.outcome !== 'created') throw new Error('Expected Asset');
  return created.assetId;
}
async function accept(
  assetId: string,
  operation: 'add' | 'replace-one' | 'replace-set',
  revision: string,
  bytes: Buffer,
  targetSourceId?: string
) {
  const intent = {
    operation,
    expectedSourceSetRevision: revision,
    ...(targetSourceId ? { targetSourceId } : {}),
  };
  const candidate = await app.inject({
    method: 'POST',
    url: `/assets/${assetId}/source-candidates`,
    headers: { ...headers, 'idempotency-key': `${assetId}-${revision}-${operation}` },
    payload: intent,
  });
  const id = candidate.json<{ candidateId: string }>().candidateId;
  const uploaded = await app.inject({
    method: 'PUT',
    url: `/assets/${assetId}/source-candidates/${id}/bytes`,
    headers: { ...headers, 'content-type': 'application/octet-stream' },
    payload: bytes,
  });
  expect(uploaded.json()).toEqual(expect.objectContaining({ status: 'ready' }));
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

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const gate = authority.renditionReuse;

/** Gradients with grain: content where re-encoding and resampling differences show. */
function grainy(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 7;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const grain = (seed >> 16) % 48;
      raw[i] = ((x * 255) / width + grain) & 255;
      raw[i + 1] = ((y * 255) / height + grain) & 255;
      raw[i + 2] = (((x + y) % 256) + grain) & 255;
    }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 92 })
    .toBuffer();
}

/** PSNR against the unencoded direct resize and the 99.9th-percentile channel error. */
async function fidelity(bytes: Buffer, reference: Buffer) {
  const pixels = await sharp(bytes).removeAlpha().raw().toBuffer();
  const histogram = new Uint32Array(256);
  let squared = 0;
  for (let i = 0; i < pixels.length; i++) {
    const difference = Math.abs((pixels[i] ?? 0) - (reference[i] ?? 0));
    squared += difference * difference;
    histogram[difference] = (histogram[difference] ?? 0) + 1;
  }
  let seen = 0;
  let p999 = 0;
  for (; p999 < 255; p999++) {
    seen += histogram[p999] ?? 0;
    if (seen >= pixels.length * 0.999) break;
  }
  const mse = squared / pixels.length;
  return { psnrDb: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), p999 };
}

/** The configured lossy gate: reuse may cost at most the configured PSNR and p99.9 margins. */
async function expectFaithful(reused: Buffer, direct: Buffer, reference: Buffer) {
  const r = await fidelity(reused, reference);
  const d = await fidelity(direct, reference);
  expect(r.psnrDb).toBeGreaterThanOrEqual(d.psnrDb - gate.lossyMaxPsnrLossDb);
  expect(r.p999).toBeLessThanOrEqual(d.p999 + gate.lossyMaxP999IncreaseLevels);
}

async function storeRendition(
  assetId: string,
  sourceId: string,
  sourceDigest: string,
  materializedId: string,
  bytes: Buffer | undefined,
  facts: { readonly bytes: Buffer; readonly width: number; readonly height: number }
) {
  const rendition: MaterializedRendition = {
    materializedId,
    sourceId,
    sourceDigest,
    profileRevision: 'sdr-hq-1',
    provenance: {
      path: 'sdr-resize',
      sdrPrecedence: 'authored-sdr',
      privacy: 'generated-output-1',
    },
    facts: {
      width: facts.width,
      height: facts.height,
      format: 'jpg',
      mimeType: 'image/jpeg',
      byteLength: facts.bytes.length,
      digest: sha256(facts.bytes),
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      orientation: 1,
    },
  };
  if (bytes)
    await stored.runPromise(
      MaterializedBytes.use((port) => port.put(assetId, materializedId, bytes, sha256(bytes)))
    );
  expect(
    await stored.runPromise(MaterializedRecords.use((port) => port.record(assetId, rendition)))
  ).toBe('recorded');
  return rendition;
}

const storedRows = async () =>
  Number((await pool.query('SELECT count(*) FROM materialized_renditions')).rows[0].count);

/** Two identical Assets; only the first holds a real sdr-hq-1 output stored from its Source.
 * Stored identities are global, so each case names its own. */
async function storedAndDirectAssets(materializedId: string) {
  const source = await grainy(1280, 720);
  const sourceDigest = sha256(source);
  const reused = await createAsset('wallpaper');
  const direct = await createAsset('wallpaper');
  const reusedSource = await accept(reused, 'add', '0', source);
  await accept(direct, 'add', '0', source);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));
  const capabilitiesBefore = (await app.inject({ url: `/assets/${reused}/capabilities` })).json();
  // Generated directly from the Source like #457 will.
  const storedBytes = await encodeStored(
    sharp(source).resize(640, 360, { fit: 'fill' }),
    'jpg',
    'sdr-hq-1'
  ).toBuffer();
  const facts = { bytes: storedBytes, width: 640, height: 360 };
  const good = await storeRendition(
    reused,
    reusedSource.sourceId,
    sourceDigest,
    materializedId,
    storedBytes,
    facts
  );
  const reference = await sharp(source).resize(640, 360, { fit: 'fill' }).raw().toBuffer();
  return {
    source,
    sourceDigest,
    reused,
    direct,
    reusedSource,
    storedBytes,
    facts,
    good,
    reference,
    capabilitiesBefore,
  };
}

it('serves a faithful exact stored output after falling back past unsuitable ones', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assets = await storedAndDirectAssets('c'.repeat(64));
  const { source, sourceDigest, reused, direct, reusedSource, storedBytes, facts, good } = assets;
  // Lower identities rank first: one has no bytes, the other's bytes differ from its facts.
  await storeRendition(
    reused,
    reusedSource.sourceId,
    sourceDigest,
    '0'.repeat(64),
    undefined,
    facts
  );
  const other = await encodeStored(
    sharp(source).resize(640, 360).negate(),
    'jpg',
    'sdr-hq-1'
  ).toBuffer();
  await stored.runPromise(
    MaterializedBytes.use((port) => port.put(reused, '1'.repeat(64), other, sha256(other)))
  );
  await storeRendition(
    reused,
    reusedSource.sourceId,
    sourceDigest,
    '1'.repeat(64),
    undefined,
    facts
  );
  const rows = await storedRows();

  // Capability reads stay independent of stored inventory.
  expect((await app.inject({ url: `/assets/${reused}/capabilities` })).json()).toEqual(
    assets.capabilitiesBefore
  );

  const exact = await app.inject({ url: `/assets/${reused}?w=640` });
  expect(exact.statusCode).toBe(200);
  expect(exact.rawPayload).toEqual(storedBytes);
  const exactTag = String(exact.headers.etag);
  expect(exactTag).toContain(good.materializedId);
  expect(exactTag).toContain(reusedSource.sourceId);
  expect(exact.headers).toMatchObject({
    'content-type': 'image/jpeg',
    'content-length': String(storedBytes.length),
    'content-disposition': `inline; filename="${reused}.jpg"`,
    'cache-control': 'no-cache',
  });
  // HEAD cannot verify stored bytes, so it claims no validator for them.
  const head = await app.inject({ method: 'HEAD', url: `/assets/${reused}?w=640` });
  expect(head.statusCode).toBe(200);
  expect(head.rawPayload).toHaveLength(0);
  expect(head.headers.etag).toBeUndefined();
  expect(head.headers['content-length']).toBeUndefined();
  const notModified = await app.inject({
    url: `/assets/${reused}?w=640`,
    headers: { 'if-none-match': exactTag },
  });
  expect(notModified.statusCode).toBe(304);

  // Faithful against direct Source processing of the matched request on an identical Asset.
  const directJpeg = await app.inject({ url: `/assets/${direct}?w=640` });
  expect(String(directJpeg.headers.etag)).not.toContain(good.materializedId);
  await expectFaithful(exact.rawPayload, directJpeg.rawPayload, assets.reference);

  // On-request output stays transient.
  expect(await storedRows()).toBe(rows);
  expect(await readdir(stagingDir)).toEqual([]);
});

it('processes stored inputs only within the gate and retires them with their Source', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const { reused, direct, reusedSource, storedBytes, good, reference } =
    await storedAndDirectAssets('e'.repeat(64));
  const rows = await storedRows();

  // HEAD names the representation without reading stored bytes or generating output.
  const headWebp = await app.inject({ method: 'HEAD', url: `/assets/${reused}?w=640&format=webp` });
  expect(headWebp.statusCode).toBe(200);
  expect(headWebp.rawPayload).toHaveLength(0);
  expect(headWebp.headers).toMatchObject({
    'content-type': 'image/webp',
    'cache-control': 'no-cache',
  });
  expect(headWebp.headers.etag).toBeUndefined();
  expect(await readdir(stagingDir)).toEqual([]);

  // A qualified same-size re-encode processes the stored input instead of the Source.
  const webp = await app.inject({ url: `/assets/${reused}?w=640&format=webp` });
  expect(webp.statusCode).toBe(200);
  expect(webp.headers['content-type']).toBe('image/webp');
  expect(webp.headers['content-disposition']).toBe(`inline; filename="${reused}.webp"`);
  expect(String(webp.headers.etag)).toContain(`${good.materializedId}.640x360.`);
  const directWebp = await app.inject({ url: `/assets/${direct}?w=640&format=webp` });
  await expectFaithful(webp.rawPayload, directWebp.rawPayload, reference);

  // JPEG downscaling from a stored JPEG fails the strict gate, so the Source is processed.
  const smaller = await app.inject({ url: `/assets/${reused}?w=320` });
  expect(smaller.statusCode).toBe(200);
  expect(String(smaller.headers.etag)).not.toContain(good.materializedId);

  // Replacing the Source retires its stored descendants from delivery.
  const replacement = await accept(
    reused,
    'replace-one',
    reusedSource.sourceSetRevision,
    await grainy(1280, 720).then((bytes) => sharp(bytes).negate().jpeg().toBuffer()),
    reusedSource.sourceId
  );
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));
  const stale = await app.inject({ url: `/assets/${reused}?w=640` });
  expect(stale.statusCode).toBe(200);
  expect(String(stale.headers.etag)).toContain(replacement.sourceId);
  expect(String(stale.headers.etag)).not.toContain(good.materializedId);
  expect(stale.rawPayload).not.toEqual(storedBytes);

  expect(await storedRows()).toBe(rows);
  expect(await readdir(stagingDir)).toEqual([]);
});
