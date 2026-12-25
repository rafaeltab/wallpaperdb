import { backfillPageSchema } from '@wallpaperdb/backfill';
import { WallpaperSnapshotSchema } from '@wallpaperdb/events/schemas';
import { Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  Creation,
  CreatorAuthentication,
  type PublishedWallpaper,
  WorkflowFailure,
  WorkflowHealth,
} from '../src/capabilities/creation/index.js';
import { registerCreationHttp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const gateway = { authorization: `Bearer ${token}` };
const wallpaper: PublishedWallpaper = {
  wallpaperId: 'wlp_b',
  contributorId: 'user_ada',
  assetId: 'asset_1',
  firstSourceId: 'source_1',
  initialAnalysisSourceId: 'source_1',
  version: 1,
  publishedAt: '2040-01-20T00:00:00.000Z',
};
type ListPublished = Creation['Service']['listPublished'];
const listing =
  (wallpapers: readonly PublishedWallpaper[]): ListPublished =>
  ({ after = '', limit }) =>
    Effect.succeed(wallpapers.filter(({ wallpaperId }) => wallpaperId > after).slice(0, limit));

/** Asks for the two Wallpapers after `wlp_a`. */
async function request(
  listPublished: ListPublished,
  options: { headers?: Record<string, string>; token?: string } = {}
) {
  const app = Fastify();
  const unexpected = () => Effect.die('Unexpected creation operation');
  await registerCreationHttp(
    app,
    Layer.mergeAll(
      Layer.succeed(CreatorAuthentication, {
        verify: () => Effect.succeed({ namespace: 'authors', subject: 'user_ada' }),
      }),
      Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
      Layer.succeed(Creation, {
        listPublished,
        list: unexpected,
        begin: unexpected,
        get: unexpected,
        expectSource: unexpected,
        assetResult: unexpected,
        sourceAccepted: unexpected,
      })
    ),
    { gatewayBackfill: { token: 'token' in options ? options.token : token } }
  );
  try {
    return await app.inject({
      method: 'POST',
      url: '/internal/backfill/wallpapers',
      headers: options.headers ?? gateway,
      payload: { limit: 2, cursor: 'wlp_a' },
    });
  } finally {
    await app.close();
  }
}

describe('Wallpaper backfill HTTP adapter', drivingAdapterUnitTests, () => {
  it('serves Gateway published Wallpapers at their version, in the shape of their event', async () => {
    const response = await request(listing([wallpaper]));
    expect(response.statusCode).toBe(200);
    const page = backfillPageSchema.parse(response.json());
    expect(page.entities).toEqual([{ id: 'wlp_b', revision: 1, snapshot: wallpaper }]);
    expect(WallpaperSnapshotSchema.parse(page.entities[0]?.snapshot)).toEqual(wallpaper);
  });

  it.each([
    ['ends when no Wallpaper is left', [], [], undefined],
    ['ends on a page that is not full', ['wlp_b'], ['wlp_b'], undefined],
    [
      'ends when exactly the requested number is left',
      ['wlp_b', 'wlp_c'],
      ['wlp_b', 'wlp_c'],
      undefined,
    ],
    [
      'continues after the last served Wallpaper',
      ['wlp_b', 'wlp_c', 'wlp_d'],
      ['wlp_b', 'wlp_c'],
      'wlp_c',
    ],
  ])('%s', async (_case, left, served, nextCursor) => {
    const wallpapers = ['wlp_a', ...left].map((wallpaperId) => ({ ...wallpaper, wallpaperId }));
    const response = await request(listing(wallpapers));
    expect(response.statusCode).toBe(200);
    const page = backfillPageSchema.parse(response.json());
    expect(page.entities.map(({ id }) => id)).toEqual(served);
    expect(page.nextCursor).toBe(nextCursor);
  });

  it.each([
    ['a caller without a credential', { headers: {} }],
    ['a signed-in creator', { headers: { authorization: 'Bearer creator' } }],
    ['every caller while no token is configured', { token: undefined }],
  ])('refuses %s without reading Wallpapers', async (_case, options) => {
    const response = await request(() => Effect.die('Unauthorized read'), options);
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('answers 503 without diagnostics when Wallpapers cannot be read', async () => {
    const response = await request(() =>
      Effect.fail(new WorkflowFailure({ operation: 'list-published', cause: 'private cause' }))
    );
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
  });
});
