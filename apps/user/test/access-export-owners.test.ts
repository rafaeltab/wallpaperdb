import { inspect } from 'node:util';
import { Effect, Layer, Metric } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownedRecordsLayer } from '../src/adapters/access-export/index.js';
import { OwnedRecords } from '../src/capabilities/access-export/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const token = 'export-token-'.padEnd(40, 'x');
const configured = {
  token,
  wallpaperUrl: 'http://wallpaper.test/',
  assetUrl: 'http://asset.test',
};
const wallpaper = (id: string) => ({
  wallpaperId: id,
  state: 'published',
  assetId: 'asset_1',
  sourceId: 'source_1',
  createdAt: '2040-01-02T00:00:00.000Z',
});
const asset = (id: string) => ({
  assetId: id,
  applicationId: 'wallpaper',
  assetType: 'wallpaper',
  createdAt: '2040-01-02T00:00:00.000Z',
});
const read = <A, E>(
  use: (records: OwnedRecords) => Effect.Effect<A, E>,
  services: Parameters<typeof ownedRecordsLayer>[0] = configured
) => Effect.runPromise(OwnedRecords.use(use).pipe(Effect.provide(ownedRecordsLayer(services))));
function respond(...responses: (() => Promise<Response>)[]) {
  const requests: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const next = responses.length > 1 ? responses.shift() : responses[0];
    return next?.() ?? Promise.reject(new Error('Unexpected request'));
  });
  return requests;
}
const json = (body: unknown) => async () => Response.json(body);

afterEach(() => vi.unstubAllGlobals());

describe('owning service reads', drivenAdapterUnitTests, () => {
  it('collects every Wallpaper page with the service credential', async () => {
    const requests = respond(
      json({ wallpapers: [wallpaper('wlp_1')], nextCursor: 'page-2' }),
      json({ wallpapers: [{ ...wallpaper('wlp_2'), attentionRequired: true }] })
    );
    expect(await read((records) => records.wallpapers('user_ada'))).toEqual([
      wallpaper('wlp_1'),
      wallpaper('wlp_2'),
    ]);
    expect(
      requests.map(({ url, init }) => [url, init.method, JSON.parse(String(init.body))])
    ).toEqual([
      [
        'http://wallpaper.test/internal/contributor-wallpapers',
        'POST',
        { contributorId: 'user_ada' },
      ],
      [
        'http://wallpaper.test/internal/contributor-wallpapers',
        'POST',
        { contributorId: 'user_ada', cursor: 'page-2' },
      ],
    ]);
    for (const { init } of requests)
      expect(init.headers).toMatchObject({
        authorization: `Bearer ${token}`,
        traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/),
      });
  });

  it('collects every Asset page', async () => {
    const requests = respond(
      json({ assets: [asset('asset_1')], nextCursor: '1' }),
      json({ assets: [asset('asset_2')] })
    );
    expect(await read((records) => records.assets('user_ada'))).toEqual([
      asset('asset_1'),
      asset('asset_2'),
    ]);
    expect(requests.map(({ url, init }) => [url, JSON.parse(String(init.body))])).toEqual([
      ['http://asset.test/internal/owned-assets', { ownerSubject: 'user_ada' }],
      ['http://asset.test/internal/owned-assets', { ownerSubject: 'user_ada', cursor: '1' }],
    ]);
  });

  it.each([
    ['an error status', async () => new Response('private body', { status: 503 })],
    ['a missing route', async () => new Response('private body', { status: 404 })],
    ['an unreachable service', () => Promise.reject(new Error('private body'))],
    ['an unknown response shape', json({ assets: [{ private: 'private body' }] })],
    ['invalid JSON', async () => new Response('private body')],
  ])(
    'fails after a successful page on %s, without keeping private details',
    async (_case, second) => {
      respond(json({ assets: [asset('asset_1')], nextCursor: '1' }), second);
      const failure = await read((records) => records.assets('user_ada').pipe(Effect.flip));
      expect(failure).toMatchObject({ _tag: 'AccessExportUnavailable', owner: 'asset' });
      expect(inspect(failure, { depth: null })).not.toMatch(/private body|user_ada|export-token/);
    }
  );

  it('fails instead of following a repeated continuation forever', async () => {
    respond(json({ wallpapers: [wallpaper('wlp_1')], nextCursor: 'same' }));
    const failure = await read((records) => records.wallpapers('user_ada').pipe(Effect.flip));
    expect(failure.cause).toEqual({ category: 'continuation' });
  });

  it('fails when an owner exceeds the read deadline', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );
    const failure = await read((records) => records.assets('user_ada').pipe(Effect.flip), {
      ...configured,
      timeoutMs: 5,
    });
    expect(failure.cause).toEqual({ category: 'timeout' });
  });

  it.each([
    ['token', { ...configured, token: undefined }],
    ['service URL', { ...configured, assetUrl: undefined }],
  ])('fails without contacting an owner when its %s is not configured', async (_case, services) => {
    const requests = respond(json({ assets: [] }));
    const failure = await read((records) => records.assets('user_ada').pipe(Effect.flip), services);
    expect(failure.cause).toEqual({ category: 'configuration' });
    expect(requests).toEqual([]);
  });

  it('reports dependency health only for owners it contacted', async () => {
    const observed = (services: Parameters<typeof ownedRecordsLayer>[0]) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* OwnedRecords.use((records) => records.assets('user_ada')).pipe(Effect.exit);
          return yield* Metric.snapshot;
        }).pipe(
          Effect.provide(ownedRecordsLayer(services)),
          Effect.provide(Layer.succeed(Metric.MetricRegistry, new Map()))
        )
      );
    respond(async () => new Response(null, { status: 500 }));
    expect(await observed(configured)).toContainEqual(
      expect.objectContaining({
        id: 'user.dependency.last_operation_healthy',
        attributes: { dependency: 'asset' },
        state: { value: 0 },
      })
    );
    expect(await observed({ ...configured, token: undefined })).toEqual([]);
  });
});
