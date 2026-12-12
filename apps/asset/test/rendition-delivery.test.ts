import { connect, createServer, type Socket } from 'node:net';
import { get } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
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
import { sourcesLayer } from '../src/capabilities/sources/index.js';
import { createHttpApp } from '../src/http/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { animatedWebp } from './fixtures/animation.js';
import { serviceCompositionTests } from './helpers/tags.js';

const authority = parseAuthority(authorityFixture());
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('rendition-private');
const owner = { namespace: 'clerk-test', subject: 'owner' };
const headers = { authorization: 'Bearer owner' };
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let lifecycle: ManagedRuntime.ManagedRuntime<LifecycleStore, unknown>;
let inspectionRunner: ManagedRuntime.ManagedRuntime<Inspection, unknown>;
let stagingDir: string;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let storageOnline = true;
const sockets = new Set<Socket>();
const proxy = createServer((client) => {
  if (!storageOnline) {
    client.destroy();
    return;
  }
  const upstream = new URL(tester.getS3().endpoints.fromHost);
  const server = connect(Number(upstream.port), upstream.hostname);
  for (const socket of [client, server]) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {
      client.destroy();
      server.destroy();
    });
  }
  client.pipe(server).pipe(client);
});
function setStorage(online: boolean) {
  storageOnline = online;
  if (!online) for (const socket of sockets) socket.destroy();
}

beforeAll(async () => {
  await tester.setup();
  postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: postgres.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority.identity));
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('Missing proxy');
  const s3 = tester.getS3();
  stagingDir = await mkdtemp(join(tmpdir(), 'rendition-delivery-staging-'));
  const native = nativeWorkLayer(authority.nativeProcessing);
  const storage = sourceStorageLayer({
    endpoint: `http://127.0.0.1:${address.port}`,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket: 'rendition-private',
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
  await lifecycle?.dispose();
  await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  for (const socket of sockets) socket.destroy();
  await pool?.end();
  await postgres?.stop();
  await tester.destroy();
});

let commands = 0;
async function createAsset(assetType: 'picture' | 'wallpaper') {
  const id = `rendition-${++commands}`;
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
async function deleteAsset(assetId: string, assetType: 'picture' | 'wallpaper') {
  const id = `rendition-${++commands}`;
  const deleted = await lifecycle.runPromise(
    LifecycleStore.use((store) =>
      store.accept({
        revision: authority.identity,
        applicationId: assetType === 'picture' ? 'user' : 'wallpaper',
        canonical: id,
        correlation: { commandId: id, applicationReference: id },
        decision: { kind: 'delete', assetId, evidenceRetentionMsByType: { [assetType]: 0 } },
        context: { occurrence: { source: 'https://test/application', id } },
      })
    )
  );
  expect(deleted.outcome).toBe('deleted');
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
const picture = (background: string) =>
  sharp({ create: { width: 512, height: 512, channels: 3, background } })
    .webp()
    .toBuffer();
const photograph = () =>
  sharp({ create: { width: 640, height: 480, channels: 3, background: 'orange' } })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Copyright: 'Owner metadata' } } })
    .toBuffer();
const reservations = async () =>
  Number((await pool.query('SELECT count(*) FROM source_reads')).rows[0].count);

it('revalidates the same Asset URL across replacement, deletion and a fresh Asset', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assetId = await createAsset('picture');
  const url = `/assets/${assetId}`;
  expect((await app.inject({ url })).statusCode).toBe(404);
  const red = await picture('red');
  await accept(assetId, 'add', '0', red);

  const first = await app.inject({ url });
  expect(first.statusCode).toBe(200);
  expect(first.rawPayload).toEqual(red);
  expect(first.headers).toMatchObject({
    'content-type': 'image/webp',
    'content-length': String(red.length),
    'content-disposition': `inline; filename="${assetId}.webp"`,
    'cache-control': 'no-cache',
  });
  const etag = String(first.headers.etag);
  expect(etag).toMatch(/^"[^"]+"$/);
  const head = await app.inject({ method: 'HEAD', url: `${url}?w=512&h=512&format=webp` });
  expect(head.statusCode).toBe(200);
  expect(head.rawPayload).toHaveLength(0);
  expect(head.headers).toMatchObject({ etag, 'content-length': String(red.length) });
  const unchanged = await app.inject({ url, headers: { 'if-none-match': etag } });
  expect(unchanged.statusCode).toBe(304);
  expect(unchanged.rawPayload).toHaveLength(0);
  expect(unchanged.headers.etag).toBe(etag);
  const unchangedHead = await app.inject({
    method: 'HEAD',
    url,
    headers: { 'if-none-match': `W/${etag}` },
  });
  expect(unchangedHead.statusCode).toBe(304);
  expect(unchangedHead.rawPayload).toHaveLength(0);
  expect(unchangedHead.headers).toMatchObject({ etag, 'cache-control': 'no-cache' });
  // Pending inspection blocks affected resize with 503 metadata-pending; upscaling is 422.
  const pendingResize = await app.inject({ url: `${url}?w=256` });
  expect(pendingResize.statusCode).toBe(503);
  expect(pendingResize.json().type).toContain('/docs/problems/metadata-pending.md');
  expect(Number(pendingResize.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  expect((await app.inject({ url: `${url}?w=1024` })).statusCode).toBe(422);

  const blue = await picture('blue');
  await accept(assetId, 'replace-set', '1', blue);
  for (const method of ['GET', 'HEAD'] as const) {
    const replaced = await app.inject({ method, url, headers: { 'if-none-match': etag } });
    expect(replaced.statusCode).toBe(200);
    expect(replaced.headers.etag).not.toBe(etag);
    if (method === 'GET') expect(replaced.rawPayload).toEqual(blue);
  }
  const replacementTag = String((await app.inject({ method: 'HEAD', url })).headers.etag);
  await expect.poll(reservations).toBe(0);

  await deleteAsset(assetId, 'picture');
  for (const method of ['GET', 'HEAD'] as const) {
    const deleted = await app.inject({
      method,
      url,
      headers: { 'if-none-match': replacementTag },
    });
    expect(deleted.statusCode).toBe(404);
    expect(deleted.headers['cache-control']).toBe('no-store');
    expect(deleted.headers.etag).toBeUndefined();
  }

  const fresh = await createAsset('picture');
  expect(fresh).not.toBe(assetId);
  const green = await picture('green');
  await accept(fresh, 'add', '0', green);
  const recreated = await app.inject({
    url: `/assets/${fresh}`,
    headers: { 'if-none-match': replacementTag },
  });
  expect(recreated.statusCode).toBe(200);
  expect(recreated.rawPayload).toEqual(green);
  expect(recreated.headers['content-disposition']).toBe(`inline; filename="${fresh}.webp"`);
  expect((await app.inject({ url })).statusCode).toBe(404);
});

it('reports a storage outage as temporary and recovers unchanged bytes at the same URL', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assetId = await createAsset('wallpaper');
  const bytes = await photograph();
  await accept(assetId, 'add', '0', bytes);
  const url = `/assets/${assetId}`;
  const etag = String((await app.inject({ method: 'HEAD', url })).headers.etag);
  setStorage(false);
  try {
    const outage = await app.inject({ url });
    expect(outage.statusCode).toBe(503);
    expect(outage.headers).toMatchObject({ 'cache-control': 'no-store', 'retry-after': '5' });
    expect(outage.json()).toMatchObject({
      type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/processing-unavailable.md',
    });
    expect(outage.headers.etag).toBeUndefined();
  } finally {
    setStorage(true);
  }
  await expect.poll(reservations).toBe(0);
  const recovered = await app.inject({ url });
  expect(recovered.statusCode).toBe(200);
  expect(recovered.rawPayload).toEqual(bytes);
  expect(recovered.rawPayload.includes('Owner metadata')).toBe(true);
  expect(recovered.headers).toMatchObject({
    etag,
    'content-type': 'image/jpeg',
    'content-disposition': `inline; filename="${assetId}.jpg"`,
  });
});

it('releases the read reservation when a client cancels a streaming response', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assetId = await createAsset('wallpaper');
  const noise = Buffer.alloc(2048 * 2048 * 3);
  for (let index = 0; index < noise.length; index++) noise[index] = (index * 2654435761) >>> 24;
  const bytes = await sharp(noise, { raw: { width: 2048, height: 2048, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  await accept(assetId, 'add', '0', bytes);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  let received = 0;
  await new Promise<void>((resolve, reject) => {
    const request = get(`${address}/assets/${assetId}`, (response) => {
      expect(response.statusCode).toBe(200);
      response.once('data', (chunk: Buffer) => {
        received += chunk.length;
        response.destroy();
        resolve();
      });
      response.once('error', () => {});
    });
    request.once('error', reject);
  });
  expect(received).toBeLessThan(bytes.length);
  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
});

it('serves proportional SDR resizes end-to-end with metadata privacy, 1-px correction, HEAD omission, 304 validation, and output cap enforcement', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assetId = await createAsset('wallpaper');
  // Stored 358x640 rotated 90 deg (EXIF orientation 6) -> displayed 640x358 with P3 ICC and private EXIF.
  const sourceBytes = await sharp({
    create: { width: 358, height: 640, channels: 3, background: '#336699' },
  })
    .withMetadata({
      orientation: 6,
      exif: { IFD0: { Copyright: 'Owner Secret Copyright' } },
    })
    .withIccProfile('p3')
    .jpeg()
    .toBuffer();
  await accept(assetId, 'add', '0', sourceBytes);
  const url = `/assets/${assetId}`;

  // Before inspection: resize returns 503 metadata-pending while exact no-op serves original with EXIF.
  const pending = await app.inject({ url: `${url}?w=320` });
  expect(pending.statusCode).toBe(503);
  expect(pending.json().type).toContain('/docs/problems/metadata-pending.md');
  const exact = await app.inject({ url });
  expect(exact.statusCode).toBe(200);
  expect(exact.rawPayload).toEqual(sourceBytes);
  expect(exact.rawPayload.includes('Owner Secret Copyright')).toBe(true);

  // Run supplementary inspection.
  const ran = await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));
  expect(ran.completed).toBeGreaterThanOrEqual(1);

  // Capabilities now report qualified resizing and conversions, its own facts included.
  const caps = (await app.inject({ url: `${url}/capabilities` })).json();
  expect(caps.capabilities).toHaveLength(10);
  expect(caps.capabilities).toContainEqual({
    kind: 'qualified',
    format: 'jpg',
    motion: 'static',
    range: 'sdr',
    gamut: 'p3',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
  });
  expect(caps.limits).toEqual([
    {
      maxWidth: authority.renditionProcessing.maxWidth,
      maxHeight: authority.renditionProcessing.maxHeight,
      maxPixels: authority.renditionProcessing.maxPixels,
      maxAnimationFrames: authority.renditionProcessing.maxAnimationFrames,
      maxAnimationPixels: authority.renditionProcessing.maxAnimationPixels,
      maxOutputBytes: authority.renditionProcessing.maxOutputBytes,
      fits: ['inside', 'contain', 'cover', 'fill'],
    },
  ]);

  // HEAD on generated resize omits ETag and Content-Length without running native work.
  const headResized = await app.inject({ method: 'HEAD', url: `${url}?w=320` });
  expect(headResized.statusCode).toBe(200);
  expect(headResized.rawPayload).toHaveLength(0);
  expect(headResized.headers).toMatchObject({
    'content-type': 'image/jpeg',
    'content-disposition': `inline; filename="${assetId}.jpg"`,
    'cache-control': 'no-cache',
  });
  expect(headResized.headers.etag).toBeUndefined();
  expect(headResized.headers['content-length']).toBeUndefined();

  // Width-only 320 from displayed 640x358 -> exact 320x179, upright, EXIF stripped, P3 ICC preserved.
  const resized = await app.inject({ url: `${url}?w=320` });
  expect(resized.statusCode).toBe(200);
  expect(resized.headers).toMatchObject({
    'content-type': 'image/jpeg',
    'content-length': String(resized.rawPayload.length),
    'content-disposition': `inline; filename="${assetId}.jpg"`,
    'cache-control': 'no-cache',
  });
  const resizedTag = String(resized.headers.etag);
  expect(resizedTag).toMatch(/^"[^"]+"$/);
  expect(resized.rawPayload.includes('Owner Secret Copyright')).toBe(false);
  const resizedMeta = await sharp(resized.rawPayload).metadata();
  expect(resizedMeta.width).toBe(320);
  expect(resizedMeta.height).toBe(179);
  expect(resizedMeta.orientation).toBeUndefined();
  expect(resizedMeta.icc).toBeDefined();

  // Conditional GET with generated ETag returns 304 Not Modified and cleans up transient staging.
  const notModified = await app.inject({
    url: `${url}?w=320`,
    headers: { 'if-none-match': resizedTag },
  });
  expect(notModified.statusCode).toBe(304);
  expect(notModified.rawPayload).toHaveLength(0);
  expect(notModified.headers.etag).toBe(resizedTag);

  // Explicit pair 320x180 accepts the allowed 1-pixel correction from 320x179.
  const snapped = await app.inject({ url: `${url}?w=320&h=180` });
  expect(snapped.statusCode).toBe(200);
  const snappedMeta = await sharp(snapped.rawPayload).metadata();
  expect(snappedMeta.width).toBe(320);
  expect(snappedMeta.height).toBe(180);

  // Two pixels beyond proportional (320x181) and upscaling (w=641) reject with 422.
  expect((await app.inject({ url: `${url}?w=320&h=181` })).statusCode).toBe(422);
  expect((await app.inject({ url: `${url}?w=641` })).statusCode).toBe(422);

  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);

  // Configurable encoded output cap rejects oversized generated output with 422 before success headers.
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('Missing proxy');
  const s3 = tester.getS3();
  const cappedStaging = await mkdtemp(join(tmpdir(), 'rendition-cap-staging-'));
  const cappedNative = nativeWorkLayer(authority.nativeProcessing);
  const cappedStorage = sourceStorageLayer({
    endpoint: `http://127.0.0.1:${address.port}`,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket: 'rendition-private',
  }).pipe(Layer.provide(cappedNative));
  const cappedApp = await createHttpApp(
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
        sourcesLayer({
          revision: authority.identity,
          types: authority.assetTypes,
          renditionLimits: { ...authority.renditionProcessing, maxOutputBytes: 256 },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              sourcePostgresLayer({
                databaseUrl: postgres.getConnectionUri(),
                ...authority.delivery,
                leaseMs: 1000,
              }),
              cappedStorage,
              renditionProcessorLayer({
                timeoutMs: authority.renditionProcessing.timeoutMs,
                stagingDir: cappedStaging,
              }).pipe(Layer.provide(Layer.merge(cappedNative, cappedStorage)))
            )
          )
        ),
        Layer.succeed(AuthorAuthentication, { verify: () => Effect.succeed(null) })
      ),
    }
  );
  try {
    const oversized = await cappedApp.inject({ url: `${url}?w=320` });
    expect(oversized.statusCode).toBe(422);
    expect(oversized.headers['cache-control']).toBe('no-store');
    expect(oversized.headers.etag).toBeUndefined();
    expect(oversized.headers['retry-after']).toBeUndefined();
    expect(oversized.json()).toMatchObject({
      type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/output-limit-exceeded.md',
      status: 422,
    });
    expect(await readdir(cappedStaging)).toEqual([]);
  } finally {
    await cappedApp.close();
    await rm(cappedStaging, { recursive: true, force: true });
  }
  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
});

it('selects faithful Sources across additions, Default changes, replacement and withdrawal at a stable Asset URL', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assetId = await createAsset('wallpaper');
  const url = `/assets/${assetId}`;

  const jpg1280 = await sharp({
    create: { width: 1280, height: 720, channels: 3, background: '#aa2222' },
  })
    .withMetadata({ exif: { IFD0: { Copyright: 'Source-1280' } } })
    .jpeg()
    .toBuffer();
  const s1 = await accept(assetId, 'add', '0', jpg1280);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));

  // Initial state: w=640 resizes 1280x720 Default JPEG (stripping EXIF).
  const initial640 = await app.inject({ url: `${url}?w=640` });
  expect(initial640.statusCode).toBe(200);
  expect(initial640.rawPayload.includes('Source-1280')).toBe(false);
  const etagInitial640 = String(initial640.headers.etag);
  expect(await sharp(initial640.rawPayload).metadata()).toMatchObject({ width: 640, height: 360 });

  // Addition 1: add exact 640x360 JPEG -> stable URL switches from resize to exact Source bytes.
  const jpg640 = await sharp({
    create: { width: 640, height: 360, channels: 3, background: '#22aa22' },
  })
    .withMetadata({ exif: { IFD0: { Copyright: 'Exact-640-Source' } } })
    .jpeg()
    .toBuffer();
  const s2 = await accept(assetId, 'add', s1.sourceSetRevision, jpg640);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));

  const exact640 = await app.inject({
    url: `${url}?w=640`,
    headers: { 'if-none-match': etagInitial640 },
  });
  expect(exact640.statusCode).toBe(200);
  expect(exact640.rawPayload).toEqual(jpg640);
  expect(exact640.rawPayload.includes('Exact-640-Source')).toBe(true);
  const etagExact640 = String(exact640.headers.etag);
  expect(etagExact640).not.toBe(etagInitial640);
  // Both axes inherit still delivers Default (s1).
  expect((await app.inject({ url })).rawPayload).toEqual(jpg1280);

  // Addition 2: add 1920x1080 P3 PNG -> serves explicit PNG+P3 and, converted to the Default's
  // preserved JPEG/sRGB encoding, targets beyond the Default's own size.
  const png1920 = await sharp({
    create: { width: 1920, height: 1080, channels: 3, background: '#2222aa' },
  })
    .withIccProfile('p3')
    .png()
    .toBuffer();
  const s3 = await accept(assetId, 'add', s2.sourceSetRevision, png1920);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));

  const preserved = await app.inject({ url: `${url}?w=1600` });
  expect(preserved.statusCode).toBe(200);
  expect(preserved.headers['content-disposition']).toBe(`inline; filename="${assetId}.jpg"`);
  expect(await sharp(preserved.rawPayload).metadata()).toMatchObject({
    format: 'jpeg',
    width: 1600,
    height: 900,
  });
  const explicitPng = await app.inject({ url: `${url}?w=1600&format=png&gamut=p3` });
  expect(explicitPng.statusCode).toBe(200);
  expect(explicitPng.headers['content-disposition']).toBe(`inline; filename="${assetId}.png"`);
  expect(await sharp(explicitPng.rawPayload).metadata()).toMatchObject({
    width: 1600,
    height: 900,
  });

  // Default change: switch Default to s3 (1920x1080 P3 PNG).
  const switched = await app.inject({
    method: 'PUT',
    url: `/assets/${assetId}/default-source`,
    headers,
    payload: { sourceId: s3.sourceId, expectedSourceSetRevision: s3.sourceSetRevision },
  });
  expect(switched.statusCode).toBe(200);
  const revAfterDefault = switched.json<{ sourceSetRevision: string }>().sourceSetRevision;

  const newDefault = await app.inject({ url });
  expect(newDefault.statusCode).toBe(200);
  expect(newDefault.rawPayload).toEqual(png1920);
  expect(newDefault.headers).toMatchObject({
    'content-type': 'image/png',
    'content-disposition': `inline; filename="${assetId}.png"`,
  });
  const etagDefaultS3 = String(newDefault.headers.etag);
  // Omitted format/gamut now preserve the new Default (PNG, P3), so w=1600 succeeds!
  const preservedPng = await app.inject({ url: `${url}?w=1600` });
  expect(preservedPng.statusCode).toBe(200);
  expect(preservedPng.headers['content-type']).toBe('image/png');
  expect((await sharp(preservedPng.rawPayload).metadata()).icc).toBeDefined();

  // Replacement (non-Default): replace s2 with new 640x360 JPEG -> invalidates old ETag.
  const jpg640Replaced = await sharp({
    create: { width: 640, height: 360, channels: 3, background: '#aaaa22' },
  })
    .withMetadata({ exif: { IFD0: { Copyright: 'Replaced-640-Source' } } })
    .jpeg()
    .toBuffer();
  const s2b = await accept(assetId, 'replace-one', revAfterDefault, jpg640Replaced, s2.sourceId);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));

  const replaced640 = await app.inject({
    url: `${url}?w=640&format=jpg&gamut=srgb`,
    headers: { 'if-none-match': etagExact640 },
  });
  expect(replaced640.statusCode).toBe(200);
  expect(replaced640.rawPayload).toEqual(jpg640Replaced);
  expect(replaced640.headers.etag).not.toBe(etagExact640);

  // Replacement (Default): replace Default s3 -> replacement inherits Default designation.
  const png1920Replaced = await sharp({
    create: { width: 1920, height: 1080, channels: 3, background: '#9933cc' },
  })
    .withIccProfile('p3')
    .png()
    .toBuffer();
  const s3b = await accept(
    assetId,
    'replace-one',
    s2b.sourceSetRevision,
    png1920Replaced,
    s3.sourceId
  );
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(10)));

  const replacedDefault = await app.inject({
    url,
    headers: { 'if-none-match': etagDefaultS3 },
  });
  expect(replacedDefault.statusCode).toBe(200);
  expect(replacedDefault.rawPayload).toEqual(png1920Replaced);
  expect(replacedDefault.headers.etag).not.toBe(etagDefaultS3);

  // Withdrawal 1: withdraw s2b -> w=640&format=jpg&gamut=srgb falls back to resizing s1.
  const w1 = await app.inject({
    method: 'DELETE',
    url: `/assets/${assetId}/sources/${s2b.sourceId}`,
    headers,
    payload: { expectedSourceSetRevision: s3b.sourceSetRevision },
  });
  expect(w1.statusCode).toBe(200);
  const revAfterW1 = w1.json<{ sourceSetRevision: string }>().sourceSetRevision;

  const fallback640 = await app.inject({
    url: `${url}?w=640&format=jpg&gamut=srgb`,
    headers: { 'if-none-match': String(replaced640.headers.etag) },
  });
  expect(fallback640.statusCode).toBe(200);
  expect(fallback640.rawPayload.includes('Replaced-640-Source')).toBe(false);
  expect(fallback640.rawPayload.includes('Source-1280')).toBe(false);
  expect(await sharp(fallback640.rawPayload).metadata()).toMatchObject({ width: 640, height: 360 });

  // Withdrawal 2: withdraw s1 -> no JPEG Source remains, so format=jpg converts the P3 PNG Default.
  const w2 = await app.inject({
    method: 'DELETE',
    url: `/assets/${assetId}/sources/${s1.sourceId}`,
    headers,
    payload: { expectedSourceSetRevision: revAfterW1 },
  });
  expect(w2.statusCode).toBe(200);

  const convertedJpeg = await app.inject({ url: `${url}?w=640&format=jpg&gamut=srgb` });
  expect(convertedJpeg.statusCode).toBe(200);
  expect(convertedJpeg.headers['content-disposition']).toBe(`inline; filename="${assetId}.jpg"`);
  expect(await sharp(convertedJpeg.rawPayload).metadata()).toMatchObject({
    format: 'jpeg',
    width: 640,
    height: 360,
  });
  expect((await app.inject({ url: `${url}?w=640&format=jpg&gamut=rec2020` })).statusCode).toBe(422);
  expect((await app.inject({ url })).rawPayload).toEqual(png1920Replaced);
  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});

it('prefers a smaller faithful Source over larger ineligible Sources across real multi-Source uploads', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const assetId = await createAsset('wallpaper');
  const url = `/assets/${assetId}`;

  // Default: 640x360 PNG with fractional alpha (alpha=128) and P3 ICC.
  const defPng = await sharp({
    create: {
      width: 640,
      height: 360,
      channels: 4,
      background: { r: 20, g: 20, b: 20, alpha: 0.5 },
    },
  })
    .withIccProfile('p3')
    .png()
    .toBuffer();
  const def = await accept(assetId, 'add', '0', defPng);

  // Larger ineligible #1: 1920x1080 opaque PNG (red, P3) -> lost alpha!
  const bigOpaqueRed = await sharp({
    create: { width: 1920, height: 1080, channels: 3, background: { r: 240, g: 20, b: 20 } },
  })
    .withIccProfile('p3')
    .png()
    .toBuffer();
  const sOpaque = await accept(assetId, 'add', def.sourceSetRevision, bigOpaqueRed);

  // Larger ineligible #2: 1920x1080 fractional-alpha PNG (green, sRGB) -> lost P3 gamut!
  const bigSrgbGreen = await sharp({
    create: {
      width: 1920,
      height: 1080,
      channels: 4,
      background: { r: 20, g: 240, b: 20, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer();
  const sSrgb = await accept(assetId, 'add', sOpaque.sourceSetRevision, bigSrgbGreen);

  // Smaller faithful: 1280x720 fractional-alpha PNG (blue, P3) -> preserves both alpha and P3!
  const smallFaithfulBlue = await sharp({
    create: {
      width: 1280,
      height: 720,
      channels: 4,
      background: { r: 20, g: 40, b: 240, alpha: 0.5 },
    },
  })
    .withIccProfile('p3')
    .png()
    .toBuffer();
  const sFaithful = await accept(assetId, 'add', sSrgb.sourceSetRevision, smallFaithfulBlue);

  // Add a 640x360 WebP with fractional alpha + P3 so we can also test both-axes-inherit with ineligible Default.
  const defWebp = await sharp({
    create: {
      width: 640,
      height: 360,
      channels: 4,
      background: { r: 80, g: 80, b: 80, alpha: 0.5 },
    },
  })
    .withIccProfile('p3')
    .webp({ lossless: true })
    .toBuffer();
  const sWebp = await accept(assetId, 'add', sFaithful.sourceSetRevision, defWebp);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(20)));

  // Request w=960 (preserves PNG, P3, fractional alpha): must resize smallFaithfulBlue (blue, alpha~128), NOT either 1080p!
  const resized = await app.inject({ url: `${url}?w=960` });
  expect(resized.statusCode).toBe(200);
  const meta = await sharp(resized.rawPayload).metadata();
  expect(meta).toMatchObject({ width: 960, height: 540, format: 'png' });
  expect(meta.icc).toBeDefined();
  const pixel = await sharp(resized.rawPayload)
    .extract({ left: 480, top: 270, width: 1, height: 1 })
    .raw()
    .toBuffer();
  expect(pixel[2]).toBeGreaterThan(200); // blue channel from smallFaithfulBlue
  expect(pixel[0]).toBeLessThan(80);
  expect(pixel[1]).toBeLessThan(80);
  expect(pixel[3]).toBeGreaterThan(100);
  expect(pixel[3]).toBeLessThan(160); // fractional alpha preserved

  // Switch Default to sWebp (640x360 WebP, P3, fractional alpha), then request format=png with both axes inherit:
  // the Default converts to PNG and, being eligible, wins over every larger PNG Source.
  const switched = await app.inject({
    method: 'PUT',
    url: `/assets/${assetId}/default-source`,
    headers,
    payload: { sourceId: sWebp.sourceId, expectedSourceSetRevision: sWebp.sourceSetRevision },
  });
  expect(switched.statusCode).toBe(200);

  const inheritedPng = await app.inject({ url: `${url}?format=png` });
  expect(inheritedPng.statusCode).toBe(200);
  const inheritedMeta = await sharp(inheritedPng.rawPayload).metadata();
  expect(inheritedMeta).toMatchObject({ format: 'png', width: 640, height: 360 });
  expect(inheritedMeta.icc).toBeDefined();
  const inheritedPixel = await sharp(inheritedPng.rawPayload)
    .extract({ left: 320, top: 180, width: 1, height: 1 })
    .raw()
    .toBuffer();
  expect(inheritedPixel[3]).toBe(128);
  // Converting a larger target still selects the faithful 1280x720 PNG over the ineligible 1080p ones.
  const convertedWebp = await app.inject({ url: `${url}?w=1280` });
  expect(convertedWebp.statusCode).toBe(200);
  expect(await sharp(convertedWebp.rawPayload).metadata()).toMatchObject({
    format: 'webp',
    width: 1280,
    height: 720,
  });
  const bluePixel = await sharp(convertedWebp.rawPayload)
    .extract({ left: 640, top: 360, width: 1, height: 1 })
    .raw()
    .toBuffer();
  expect(bluePixel[2]).toBeGreaterThan(200);
  expect(bluePixel[0]).toBeLessThan(80);
  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});

it('delivers explicit inside, contain (black, sRGB, transparent), cover and fill over HTTP with real native verification', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  // 1. 3:2 (600x400) fractional-alpha PNG to verify inside, contain black/sRGB alpha preservation, cover, fill, bounds, and ETags.
  const alphaPng = await sharp({
    create: {
      width: 600,
      height: 400,
      channels: 4,
      background: { r: 20, g: 180, b: 90, alpha: 0.5 },
    },
  })
    .withMetadata({ exif: { IFD0: { Copyright: 'Fit Mode Secret' } } })
    .png()
    .toBuffer();
  const assetId = await createAsset('wallpaper');
  await accept(assetId, 'add', '0', alphaPng);

  // 2. 3:2 (600x400) opaque PNG and JPEG assets to verify transparent padding on opaque PNG vs 422 on JPEG.
  const opaquePng = await sharp({
    create: { width: 600, height: 400, channels: 3, background: { r: 40, g: 100, b: 200 } },
  })
    .png()
    .toBuffer();
  const opaquePngAsset = await createAsset('wallpaper');
  await accept(opaquePngAsset, 'add', '0', opaquePng);

  const jpegSrc = await sharp({
    create: { width: 600, height: 400, channels: 3, background: { r: 180, g: 90, b: 40 } },
  })
    .jpeg()
    .toBuffer();
  const jpegAsset = await createAsset('wallpaper');
  await accept(jpegAsset, 'add', '0', jpegSrc);

  await inspectionRunner.runPromise(Inspection.use((i) => i.run(20)));
  const url = `/assets/${assetId}`;

  // Omitted fit rejects different ratio (3:2 -> 320x160); explicit padding outside contain is 400.
  expect((await app.inject({ url: `${url}?w=320&h=160` })).statusCode).toBe(422);
  expect(
    (await app.inject({ url: `${url}?w=320&h=160&fit=cover&padding=%23000000` })).statusCode
  ).toBe(400);

  // Explicit inside produces 240x160 (proportional within 320x160 without padding).
  const inside = await app.inject({ url: `${url}?w=320&h=160&fit=inside` });
  expect(inside.statusCode).toBe(200);
  expect(inside.rawPayload.includes('Fit Mode Secret')).toBe(false);
  expect(await sharp(inside.rawPayload).metadata()).toMatchObject({
    width: 240,
    height: 160,
    format: 'png',
  });

  // Explicit contain defaults to centered opaque black padding while preserving Source fractional alpha.
  const containBlack = await app.inject({ url: `${url}?w=320&h=160&fit=contain` });
  expect(containBlack.statusCode).toBe(200);
  const blackRaw = await sharp(containBlack.rawPayload).raw().toBuffer({ resolveWithObject: true });
  expect(blackRaw.info).toMatchObject({ width: 320, height: 160, channels: 4 });
  expect([...blackRaw.data.subarray((80 * 320 + 5) * 4, (80 * 320 + 5) * 4 + 4)]).toEqual([
    0, 0, 0, 255,
  ]);
  expect(blackRaw.data[(80 * 320 + 160) * 4 + 3]).toBe(128);
  // 240-wide content is centered: padding spans x 0-39 and 280-319.
  for (const x of [39, 280, 314])
    expect([...blackRaw.data.subarray((80 * 320 + x) * 4, (80 * 320 + x) * 4 + 4)]).toEqual([
      0, 0, 0, 255,
    ]);
  for (const x of [40, 279]) expect(blackRaw.data[(80 * 320 + x) * 4 + 3]).toBe(128);

  // Explicit contain with sRGB color produces exact colored padding and a distinct strong ETag + 304.
  const containColor = await app.inject({
    url: `${url}?w=320&h=160&fit=contain&padding=%23ff8800`,
  });
  expect(containColor.statusCode).toBe(200);
  expect(containColor.headers.etag).not.toBe(containBlack.headers.etag);
  const colorRaw = await sharp(containColor.rawPayload).raw().toBuffer({ resolveWithObject: true });
  expect([...colorRaw.data.subarray((80 * 320 + 5) * 4, (80 * 320 + 5) * 4 + 4)]).toEqual([
    255, 136, 0, 255,
  ]);
  expect(
    (
      await app.inject({
        url: `${url}?w=320&h=160&fit=contain&padding=%23ff8800`,
        headers: { 'if-none-match': String(containColor.headers.etag) },
      })
    ).statusCode
  ).toBe(304);

  // Cover and fill both produce exact 320x160 outputs that keep Source fractional alpha.
  for (const fit of ['cover', 'fill'] as const) {
    const res = await app.inject({ url: `${url}?w=320&h=160&fit=${fit}` });
    expect(res.statusCode).toBe(200);
    expect(await sharp(res.rawPayload).metadata()).toMatchObject({
      width: 320,
      height: 160,
      format: 'png',
    });
    const raw = await sharp(res.rawPayload).raw().toBuffer({ resolveWithObject: true });
    expect(raw.info.channels).toBe(4);
    expect(raw.data[(80 * 320 + 160) * 4 + 3]).toBe(128);
  }

  // Entire contain canvas cannot exceed supplying Source (600x450 > 600x400 height).
  expect((await app.inject({ url: `${url}?w=600&h=450&fit=contain` })).statusCode).toBe(422);

  // Opaque PNG acquires transparent padding alpha; JPEG fails 422 even with transparency=coerce.
  const transPng = await app.inject({
    url: `/assets/${opaquePngAsset}?w=320&h=160&fit=contain&padding=transparent`,
  });
  expect(transPng.statusCode).toBe(200);
  const transRaw = await sharp(transPng.rawPayload).raw().toBuffer({ resolveWithObject: true });
  expect(transRaw.data[(80 * 320 + 5) * 4 + 3]).toBe(0);
  expect(transRaw.data[(80 * 320 + 160) * 4 + 3]).toBe(255);

  const jpegTrans = await app.inject({
    url: `/assets/${jpegAsset}?w=320&h=160&fit=contain&padding=transparent&transparency=coerce`,
  });
  expect(jpegTrans.statusCode).toBe(422);
  expect(jpegTrans.json().type).toContain('/docs/problems/unsupported-rendition.md');

  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});

it('delivers qualified format, gamut, depth and transparency conversions over HTTP with real native verification', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const alphaPng = await sharp({
    create: {
      width: 600,
      height: 400,
      channels: 4,
      background: { r: 20, g: 180, b: 90, alpha: 0.5 },
    },
  })
    .withMetadata({ exif: { IFD0: { Copyright: 'Conversion Secret' } } })
    .png()
    .toBuffer();
  const assetId = await createAsset('wallpaper');
  await accept(assetId, 'add', '0', alphaPng);
  const jpegAsset = await createAsset('wallpaper');
  await accept(
    jpegAsset,
    'add',
    '0',
    await sharp({ create: { width: 600, height: 400, channels: 3, background: '#336699' } })
      .jpeg()
      .toBuffer()
  );
  const url = `/assets/${assetId}`;
  expect((await app.inject({ url: `${url}?format=avif` })).statusCode).toBe(503);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(20)));

  const deliver = async (query: string, extension: string, sharpFormat: string) => {
    const res = await app.inject({ url: `${url}?${query}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': `image/${extension === 'jpg' ? 'jpeg' : extension}`,
      'content-length': String(res.rawPayload.length),
      'content-disposition': `inline; filename="${assetId}.${extension}"`,
      'cache-control': 'no-cache',
    });
    expect(res.rawPayload.includes('Conversion Secret')).toBe(false);
    const meta = await sharp(res.rawPayload).metadata();
    expect(meta).toMatchObject({ format: sharpFormat, width: 600, height: 400 });
    expect(meta.exif).toBeUndefined();
    const raw = await sharp(res.rawPayload).raw().toBuffer({ resolveWithObject: true });
    const center = (200 * 600 + 300) * raw.info.channels;
    return { res, meta, pixel: [...raw.data.subarray(center, center + raw.info.channels)] };
  };
  const near = (actual: number[], expected: number[], tolerance: number) => {
    expect(actual).toHaveLength(expected.length);
    for (const [index, value] of expected.entries())
      expect(Math.abs((actual[index] ?? Number.NaN) - value)).toBeLessThanOrEqual(tolerance);
  };

  // AVIF and WebP keep the fractional Source alpha; the response names the actual encoding.
  near((await deliver('format=avif', 'avif', 'heif')).pixel, [20, 180, 90, 128], 4);
  near((await deliver('format=webp', 'webp', 'webp')).pixel, [20, 180, 90, 128], 4);
  const head = await app.inject({ method: 'HEAD', url: `${url}?format=avif` });
  expect(head.headers).toMatchObject({
    'content-type': 'image/avif',
    'content-disposition': `inline; filename="${assetId}.avif"`,
  });
  expect(head.headers.etag).toBeUndefined();

  // Coerce drops alpha for JPEG keeping the underlying color and makes GIF alpha binary.
  near((await deliver('format=jpg&transparency=coerce', 'jpg', 'jpeg')).pixel, [20, 180, 90], 4);
  near(
    (await deliver('format=gif&transparency=coerce', 'gif', 'gif')).pixel,
    [20, 180, 90, 255],
    8
  );
  // An explicit opaque background composites the Source alpha.
  near((await deliver('transparency=%23ffffff', 'png', 'png')).pixel, [138, 218, 173], 2);

  // Explicit Display-P3 converts through the output profile; explicit 16-bit PNG adds precision.
  const p3 = await deliver('gamut=p3&format=png', 'png', 'png');
  expect(p3.meta.icc).toBeDefined();
  near(p3.pixel, [20, 180, 90, 128], 2);
  expect((await deliver('depth=16', 'png', 'png')).meta.depth).toBe('ushort');

  // Unsupported combinations are explicit 422 problems, never weakened.
  for (const query of [
    'format=gif',
    'format=jpg',
    'depth=10',
    'range=hdr',
    'gamut=rec2020',
    'format=gif&gamut=p3&transparency=coerce',
  ]) {
    const rejected = await app.inject({ url: `${url}?${query}` });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().type).toContain('/docs/problems/unsupported-rendition.md');
  }
  const jpegBackground = await app.inject({
    url: `/assets/${jpegAsset}?format=png&transparency=%23ffffff`,
  });
  expect(jpegBackground.statusCode).toBe(422);

  const caps = (await app.inject({ url: `${url}/capabilities` })).json();
  expect(caps.capabilities).toContainEqual({
    kind: 'qualified',
    format: 'gif',
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'binary',
    coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
  });

  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});

it('converts an admitted PNG whose sRGB cICP overrides a Display-P3 profile over HTTP', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  // cICP declares the samples sRGB, so viewers show them as stored rather than through the
  // Display-P3 profile beside it.
  const tagged = await sharp(
    Buffer.from(Array.from({ length: 64 * 48 }, () => [234, 51, 35]).flat()),
    {
      raw: { width: 64, height: 48, channels: 3 },
    }
  )
    .withIccProfile('p3')
    .png()
    .toBuffer();
  const stored = await sharp(tagged).keepIccProfile().raw().toBuffer();
  const body = Buffer.from([1, 13, 0, 1]);
  const chunk = Buffer.alloc(16);
  chunk.writeUInt32BE(4, 0);
  chunk.write('cICP', 4, 'ascii');
  body.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 12)) >>> 0, 12);
  const assetId = await createAsset('wallpaper');
  await accept(
    assetId,
    'add',
    '0',
    Buffer.concat([tagged.subarray(0, 33), chunk, tagged.subarray(33)])
  );
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(20)));
  const url = `/assets/${assetId}`;

  const caps = (await app.inject({ url: `${url}/capabilities` })).json();
  expect(caps.capabilities).toContainEqual({
    kind: 'qualified',
    format: 'webp',
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
  });
  for (const format of ['webp', 'jpg', 'avif']) {
    const res = await app.inject({ url: `${url}?format=${format}` });
    expect(res.statusCode).toBe(200);
    const { data } = await sharp(res.rawPayload)
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    for (const [index, value] of [...stored.subarray(0, 3)].entries())
      expect(
        Math.abs((data[(24 * 64 + 32) * 3 + index] ?? Number.NaN) - value)
      ).toBeLessThanOrEqual(4);
  }
  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});

it('delivers animations and their first frames over HTTP with real native verification', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const animation = await animatedWebp(512, 512, 3, [
    { fill: { r: 255, g: 0, b: 0, alpha: 1 }, delayMs: 100 },
    {
      fill: { r: 0, g: 255, b: 0, alpha: 0.5 },
      delayMs: 40,
      rect: { x: 128, y: 128, width: 256, height: 256 },
    },
    {
      fill: { r: 0, g: 0, b: 0, alpha: 0 },
      delayMs: 60,
      rect: { x: 0, y: 0, width: 64, height: 64 },
      replace: true,
    },
  ]);
  const assetId = await createAsset('picture');
  await accept(assetId, 'add', '0', animation);
  const stillId = await createAsset('picture');
  await accept(stillId, 'add', '0', await picture('#336699'));
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(20)));
  const url = `/assets/${assetId}`;

  const deliver = async (path: string, extension: string) => {
    const res = await app.inject({ url: path });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': `image/${extension}`,
      'content-disposition': `inline; filename="${path.split('?')[0]?.split('/')[2]}.${extension}"`,
    });
    const meta = await sharp(res.rawPayload, { animated: true }).metadata();
    const raw = await sharp(res.rawPayload, { animated: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pageHeight = meta.pageHeight ?? raw.info.height;
    const pixel = (frame: number, x: number, y: number) => {
      const offset = ((frame * pageHeight + y) * raw.info.width + x) * 4;
      return [...raw.data.subarray(offset, offset + 4)];
    };
    return { meta, pixel };
  };
  const near = (actual: number[], expected: number[], tolerance: number) => {
    for (const [index, value] of expected.entries())
      expect(Math.abs((actual[index] ?? Number.NaN) - value)).toBeLessThanOrEqual(tolerance);
  };

  // Resized WebP and converted GIF keep every composed frame, delay and the play count.
  const resized = await deliver(`${url}?w=256`, 'webp');
  expect(resized.meta).toMatchObject({ pages: 3, pageHeight: 256, loop: 3, delay: [100, 40, 60] });
  near(resized.pixel(1, 128, 128), [127, 128, 0, 255], 12);
  expect(resized.pixel(2, 0, 0)[3]).toBe(0);
  near(resized.pixel(2, 128, 128), [127, 128, 0, 255], 12);
  const gif = await deliver(`${url}?format=gif`, 'gif');
  expect(gif.meta).toMatchObject({ pages: 3, pageHeight: 512, loop: 3, delay: [100, 40, 60] });
  near(gif.pixel(1, 256, 256), [127, 128, 0, 255], 8);
  expect(gif.pixel(2, 10, 10)[3]).toBe(0);

  // Static output is the first fully composed frame.
  const first = await deliver(`${url}?motion=static&format=avif&w=128`, 'avif');
  expect(first.meta.pages ?? 1).toBe(1);
  near(first.pixel(0, 64, 64), [255, 0, 0, 255], 12);

  // A static Source encodes as a single-frame GIF; animation needs an animated Source and an
  // animation-capable encoder.
  const single = await deliver(`/assets/${stillId}?format=gif`, 'gif');
  expect(single.meta.pages ?? 1).toBe(1);
  for (const path of [`${url}?format=avif`, `${url}?format=png&motion=animated`]) {
    const rejected = await app.inject({ url: path });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().type).toContain('/docs/problems/unsupported-rendition.md');
  }
  expect(
    (await app.inject({ url: `/assets/${stillId}?format=gif&motion=animated` })).statusCode
  ).toBe(422);

  const caps = (await app.inject({ url: `${url}/capabilities` })).json();
  for (const format of ['webp', 'gif'])
    expect(caps.capabilities).toContainEqual(
      expect.objectContaining({ kind: 'qualified', format, motion: 'animated', gamut: 'srgb' })
    );

  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});

it('rejects animations the encoders collapse to a single frame as unsupported', {
  ...serviceCompositionTests,
  timeout: 120000,
}, async () => {
  const red = { r: 255, g: 0, b: 0, alpha: 1 };
  const identical = await animatedWebp(512, 512, 0, [
    { fill: red, delayMs: 100 },
    { fill: red, delayMs: 50, rect: { x: 64, y: 64, width: 128, height: 128 } },
  ]);
  const corner = await animatedWebp(512, 512, 0, [
    { fill: red, delayMs: 100 },
    {
      fill: { r: 0, g: 0, b: 255, alpha: 1 },
      delayMs: 50,
      rect: { x: 0, y: 0, width: 64, height: 64 },
    },
  ]);
  const identicalId = await createAsset('picture');
  await accept(identicalId, 'add', '0', identical);
  const cornerId = await createAsset('picture');
  await accept(cornerId, 'add', '0', corner);
  await inspectionRunner.runPromise(Inspection.use((i) => i.run(20)));

  // Identical Source frames, and frames a cover crop makes identical, leave no timeline to
  // encode; the failure is permanent, so it is not a retryable delivery failure.
  for (const path of [
    `/assets/${identicalId}?format=gif`,
    `/assets/${identicalId}?w=256`,
    `/assets/${cornerId}?w=128&h=512&fit=cover`,
  ]) {
    const rejected = await app.inject({ url: path });
    expect(rejected.statusCode, path).toBe(422);
    expect(rejected.json().type).toContain('/docs/problems/unsupported-rendition.md');
  }
  // The uncropped animation and every first frame are still delivered.
  expect((await app.inject({ url: `/assets/${cornerId}?w=128` })).statusCode).toBe(200);
  for (const path of [
    `/assets/${identicalId}?motion=static`,
    `/assets/${cornerId}?w=128&h=512&fit=cover&motion=static`,
  ])
    expect((await app.inject({ url: path })).statusCode, path).toBe(200);

  await expect.poll(reservations, { timeout: 10000 }).toBe(0);
  await expect.poll(async () => (await readdir(stagingDir)).length, { timeout: 10000 }).toBe(0);
});
