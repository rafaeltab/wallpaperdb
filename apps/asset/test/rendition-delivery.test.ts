import { connect, createServer, type Socket } from 'node:net';
import { get } from 'node:http';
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
  operation: 'add' | 'replace-set',
  revision: string,
  bytes: Buffer
) {
  const intent = { operation, expectedSourceSetRevision: revision };
  const candidate = await app.inject({
    method: 'POST',
    url: `/assets/${assetId}/source-candidates`,
    headers: { ...headers, 'idempotency-key': `${assetId}-${revision}` },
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
  expect(accepted.json()).toMatchObject({ status: 'accepted' });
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

  // Capabilities now report qualified proportional SDR resizing.
  const caps = (await app.inject({ url: `${url}/capabilities` })).json();
  expect(caps.capabilities).toEqual([
    expect.objectContaining({
      kind: 'qualified',
      format: 'jpg',
      motion: 'static',
      range: 'sdr',
      gamut: 'p3',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
    }),
  ]);
  expect(caps.limits).toEqual([
    {
      maxWidth: authority.renditionProcessing.maxWidth,
      maxHeight: authority.renditionProcessing.maxHeight,
      maxPixels: authority.renditionProcessing.maxPixels,
      fits: [],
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
