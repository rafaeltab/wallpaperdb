import { get } from 'node:http';
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import {
  SourceFailure,
  Sources,
  type RenditionOutcome,
  type RenditionRead,
  type RenditionRequest,
  type SourcesPort,
} from '../src/capabilities/sources/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const rendition = {
  sourceId: 'source_1',
  validator: '7.source 1.abc',
  mimeType: 'image/webp',
  extension: 'webp',
  byteLength: 4,
};
interface Call {
  readonly assetId: string;
  readonly request: RenditionRequest;
  readonly read: RenditionRead;
}
const unused = () => Effect.die('unused');
async function service(
  deliver: (call: Call) => Effect.Effect<RenditionOutcome, SourceFailure>,
  nodeEnv: 'development' | 'test' = 'test'
) {
  const calls: Call[] = [];
  const sources: SourcesPort = {
    selectDefault: unused,
    withdraw: unused,
    policy: unused,
    list: unused,
    create: unused,
    status: unused,
    cancel: unused,
    upload: unused,
    accept: unused,
    original: unused,
    deliver: (assetId, request, read) => {
      calls.push({ assetId, request, read });
      return deliver({ assetId, request, read });
    },
  };
  const app = await createHttpApp(
    { nodeEnv, port: 3003 },
    Layer.merge(
      Layer.succeed(Availability, { health: unused, ready: unused }),
      Layer.succeed(AssetDelivery, { wallpaper: unused, picture: unused })
    ),
    {
      sourceServices: Layer.merge(
        Layer.succeed(AuthorAuthentication, { verify: () => Effect.succeed(null) }),
        Layer.succeed(Sources, sources)
      ),
    }
  );
  apps.push(app);
  return { app, calls };
}
const apps: Awaited<ReturnType<typeof createHttpApp>>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
const bytes = (close: () => void = () => {}) => ({
  bytes: (async function* () {
    yield new Uint8Array([1, 2, 3, 4]);
  })(),
  close: () => Effect.sync(close),
});

describe('GET /assets/:assetId', drivingAdapterUnitTests, () => {
  it('streams an exact Rendition without owner credentials', async () => {
    let closed = false;
    const { app, calls } = await service(() =>
      Effect.succeed({
        kind: 'rendition',
        rendition,
        body: bytes(() => {
          closed = true;
        }),
      })
    );
    const response = await app.inject({ url: '/assets/asset_1?w=512&format=webp' });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(response.headers).toMatchObject({
      'content-type': 'image/webp',
      'content-length': '4',
      'content-disposition': 'inline; filename="asset_1.webp"',
      'cache-control': 'no-cache',
      etag: '"7.source%201.abc"',
    });
    expect(calls).toEqual([
      {
        assetId: 'asset_1',
        request: expect.objectContaining({ width: 512, height: 'inherit', format: 'webp' }),
        read: { bytes: true },
      },
    ]);
    await expect.poll(() => closed).toBe(true);
  });

  it('describes HEAD without requesting bytes', async () => {
    const { app, calls } = await service(() => Effect.succeed({ kind: 'rendition', rendition }));
    const response = await app.inject({ method: 'HEAD', url: '/assets/asset_1' });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toHaveLength(0);
    expect(response.headers).toMatchObject({
      'content-type': 'image/webp',
      'content-length': '4',
      'content-disposition': 'inline; filename="asset_1.webp"',
      'cache-control': 'no-cache',
      etag: '"7.source%201.abc"',
    });
    expect(calls[0]?.read).toEqual({ bytes: false });
  });

  it.each([
    ['W/"a", "7.source%201.abc", "%E0"', ['a', '7.source 1.abc']],
    [' * ', 'any'],
  ])('passes If-None-Match %s for weak comparison and answers 304', async (header, expected) => {
    const { app, calls } = await service(() => Effect.succeed({ kind: 'not-modified', rendition }));
    const response = await app.inject({
      url: '/assets/asset_1',
      headers: { 'if-none-match': header },
    });
    expect(response.statusCode).toBe(304);
    expect(response.rawPayload).toHaveLength(0);
    expect(response.headers).toMatchObject({
      'cache-control': 'no-cache',
      etag: '"7.source%201.abc"',
    });
    expect(calls[0]?.read).toEqual({ bytes: true, knownValidators: expected });
  });

  it.each([
    ['a duplicate selector', '/assets/asset_1?w=1&w=1'],
    ['an unknown selector', '/assets/asset_1?quality=80'],
    ['both aliases', '/assets/asset_1?w=1&width=1'],
    ['padding outside contain', '/assets/asset_1?padding=%23000000'],
    ['padding with inside', '/assets/asset_1?fit=inside&padding=%23000000'],
    ['padding with cover', '/assets/asset_1?fit=cover&padding=transparent'],
    ['padding with fill', '/assets/asset_1?fit=fill&padding=rgb(0,0,0)'],
  ])('rejects %s before delivery', async (_name, url) => {
    const { app, calls } = await service(unused);
    const response = await app.inject({ url });
    expect(response.statusCode).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({
      type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/invalid-rendition-request.md',
      status: 400,
    });
    expect(calls).toEqual([]);
  });

  it('forwards normalized explicit fit modes and contain padding colors to delivery', async () => {
    const { app, calls } = await service(() => Effect.succeed({ kind: 'rendition', rendition }));
    for (const [url, expected] of [
      ['/assets/asset_1?w=320&h=160&fit=inside', { width: 320, height: 160, fit: 'inside' }],
      [
        '/assets/asset_1?w=320&h=160&fit=contain',
        { width: 320, height: 160, fit: 'contain', padding: '#000000' },
      ],
      [
        '/assets/asset_1?w=320&h=160&fit=contain&padding=%23FF8800',
        { width: 320, height: 160, fit: 'contain', padding: '#ff8800' },
      ],
      [
        '/assets/asset_1?w=320&h=160&fit=contain&padding=rgb(1,2,3)',
        { width: 320, height: 160, fit: 'contain', padding: '#010203' },
      ],
      [
        '/assets/asset_1?w=320&h=160&fit=contain&padding=transparent',
        { width: 320, height: 160, fit: 'contain', padding: 'transparent' },
      ],
      ['/assets/asset_1?w=320&h=160&fit=cover', { width: 320, height: 160, fit: 'cover' }],
      ['/assets/asset_1?w=320&h=160&fit=fill', { width: 320, height: 160, fit: 'fill' }],
    ] as const) {
      const response = await app.inject({ method: 'HEAD', url });
      expect(response.statusCode).toBe(200);
      expect(calls.at(-1)?.request).toMatchObject(expected);
    }
  });

  it('omits ETag and Content-Length on HEAD when values require generation', async () => {
    const { app, calls } = await service(() =>
      Effect.succeed({
        kind: 'rendition',
        rendition: { sourceId: 'source_1', mimeType: 'image/jpeg', extension: 'jpg' },
      })
    );
    const response = await app.inject({ method: 'HEAD', url: '/assets/asset_1?w=640' });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toHaveLength(0);
    expect(response.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'content-disposition': 'inline; filename="asset_1.jpg"',
      'cache-control': 'no-cache',
    });
    expect(response.headers.etag).toBeUndefined();
    expect(response.headers['content-length']).toBeUndefined();
    expect(calls[0]?.read).toEqual({ bytes: false });
  });

  it.each([
    [
      'unavailable',
      Effect.succeed({ kind: 'unavailable' } as const),
      404,
      'asset-not-found',
      undefined,
    ],
    [
      'unsupported',
      Effect.succeed({ kind: 'unsupported' } as const),
      422,
      'unsupported-rendition',
      undefined,
    ],
    [
      'output-limit-exceeded',
      Effect.succeed({ kind: 'output-limit-exceeded' } as const),
      422,
      'output-limit-exceeded',
      undefined,
    ],
    [
      'source-uninspectable',
      Effect.succeed({ kind: 'source-uninspectable' } as const),
      422,
      'source-uninspectable',
      undefined,
    ],
    [
      'inspection-failed',
      Effect.succeed({ kind: 'inspection-failed' } as const),
      500,
      'inspection-failed',
      undefined,
    ],
    [
      'metadata-pending',
      Effect.succeed({ kind: 'metadata-pending', retryAfterSeconds: 9 } as const),
      503,
      'metadata-pending',
      '9',
    ],
    [
      'failed',
      Effect.fail(new SourceFailure({ operation: 'read', cause: 'private storage detail' })),
      503,
      'processing-unavailable',
      '5',
    ],
    [
      'deadline-bounded failure',
      Effect.fail(
        new SourceFailure({ operation: 'deliver', cause: 'private deadline', bound: 'deadline' })
      ),
      503,
      'processing-unavailable',
      '5',
    ],
    [
      'shutdown-bounded failure',
      Effect.fail(
        new SourceFailure({ operation: 'resize', cause: 'private shutdown', bound: 'shutdown' })
      ),
      503,
      'processing-unavailable',
      '5',
    ],
    [
      'persistent processing failure',
      Effect.fail(
        new SourceFailure({ operation: 'resize', cause: 'private decode detail', persistent: true })
      ),
      500,
      'processing-failed',
      undefined,
    ],
  ])('maps %s delivery to a safe problem', async (_name, outcome, status, problem, retry) => {
    const { app } = await service(() => outcome);
    const response = await app.inject({ url: '/assets/asset_1' });
    expect(response.statusCode).toBe(status);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['retry-after']).toBe(retry);
    expect(response.headers.etag).toBeUndefined();
    expect(response.body).not.toContain('private');
    expect(response.json()).toMatchObject({
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${problem}.md`,
      status,
    });
  });

  it('treats a malformed Asset ID as not found without delivery', async () => {
    const { app, calls } = await service(unused);
    const response = await app.inject({ url: `/assets/${'a'.repeat(65)}` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ status: 404 });
    expect(calls).toEqual([]);
  });

  it('exposes validator, filename and retry headers and accepts cross-origin validators', async () => {
    const { app } = await service(
      () => Effect.succeed({ kind: 'rendition', rendition }),
      'development'
    );
    const response = await app.inject({
      method: 'HEAD',
      url: '/assets/asset_1',
      headers: { origin: 'http://localhost:5173' },
    });
    const exposed = String(response.headers['access-control-expose-headers'])
      .split(',')
      .map((name) => name.trim().toLowerCase());
    expect(exposed).toEqual(expect.arrayContaining(['etag', 'content-disposition', 'retry-after']));
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/assets/asset_1',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'if-none-match',
      },
    });
    expect(
      String(preflight.headers['access-control-allow-headers'])
        .split(',')
        .map((name) => name.trim().toLowerCase())
    ).toContain('if-none-match');
  });

  it('closes the selected stream when the client cancels the response', async () => {
    let closed = false,
      returned = false;
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app } = await service(() =>
      Effect.succeed({
        kind: 'rendition',
        rendition: { ...rendition, byteLength: 1048576 },
        body: {
          bytes: (async function* () {
            try {
              yield new Uint8Array([1, 2, 3, 4]);
              await stalled;
            } finally {
              returned = true;
            }
          })(),
          close: () =>
            Effect.sync(() => {
              closed = true;
              release();
            }),
        },
      })
    );
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve, reject) => {
        const request = get(`${address}/assets/asset_1`, (response) => {
          response.once('data', () => {
            response.destroy();
            resolve();
          });
          response.once('error', () => {});
        });
        request.once('error', reject);
      });
      await expect.poll(() => closed && returned).toBe(true);
    } finally {
      release();
    }
  });

  it('closes a rendition body immediately when the client already disconnected before response handoff', async () => {
    let closed = false;
    let bytesOpened = false;
    let destroyResponse: (() => void) | undefined;
    const { app } = await service(() =>
      Effect.sync(() => {
        // Destroy the underlying response right as delivery hands off the body.
        destroyResponse?.();
        return {
          kind: 'rendition' as const,
          rendition,
          body: {
            bytes: {
              async *[Symbol.asyncIterator]() {
                bytesOpened = true;
                yield new Uint8Array([1, 2, 3, 4]);
              },
            },
            close: () =>
              Effect.sync(() => {
                closed = true;
              }),
          },
        };
      })
    );
    app.server.prependOnceListener('request', (_req, res) => {
      destroyResponse = () => res.destroy();
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => {
      const request = get(`${address}/assets/asset_1`);
      request.once('error', () => resolve());
      request.once('close', () => resolve());
    });
    await expect.poll(() => closed).toBe(true);
    expect(bytesOpened).toBe(false);
  });
});
