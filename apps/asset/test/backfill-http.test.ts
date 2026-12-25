import { backfillPageSchema } from '@wallpaperdb/backfill';
import { AnnouncedAssetCapabilitiesSchema } from '@wallpaperdb/events/schemas';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  AnnouncedCapabilities,
  type AnnouncedCapabilitiesPort,
  type AnnouncedSnapshot,
  AnnouncementFailure,
} from '../src/capabilities/announcements/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const gateway = { authorization: `Bearer ${token}` };
const announced = (assetId: string, revision = '1', terminal = false): AnnouncedSnapshot => ({
  announcedAt: '2040-01-20T00:00:00.000Z',
  snapshot: { assetId, revision, terminal, nativeCoverage: [], limits: [], capabilities: [] },
});
type List = AnnouncedCapabilitiesPort['list'];
/** Holds one type of Asset, in ID order. */
const listing =
  (assets: readonly AnnouncedSnapshot[], type = 'wallpaper'): List =>
  ({ assetType, after = '', limit }) =>
    Effect.succeed(
      assetType === type
        ? assets.filter(({ snapshot }) => snapshot.assetId > after).slice(0, limit)
        : []
    );

/** Asks for the two Assets after `asset_a`. */
async function request(
  list: List,
  options: { headers?: Record<string, string>; token?: string } = {}
) {
  const unexpected = () => Effect.die('Unexpected operation');
  const app = await createHttpApp(
    { nodeEnv: 'test', port: 0 },
    Layer.succeed(Availability, { health: unexpected, ready: unexpected }),
    {
      backfillServices: Layer.succeed(AnnouncedCapabilities, { list }),
      gatewayBackfillServiceToken: 'token' in options ? options.token : token,
    }
  );
  try {
    return await app.inject({
      method: 'POST',
      url: '/internal/backfill/wallpaper-assets',
      headers: options.headers ?? gateway,
      payload: { limit: 2, cursor: 'asset_a' },
    });
  } finally {
    await app.close();
  }
}

describe('Asset backfill HTTP adapter', drivingAdapterUnitTests, () => {
  it('serves live and ended Assets at their exact announced revision', async () => {
    const live = announced('asset_b', '900719925474099301');
    const ended = announced('asset_c', '900719925474099302', true);
    const response = await request(listing([live, ended]));
    expect(response.statusCode).toBe(200);
    const { entities } = backfillPageSchema.parse(response.json());
    expect(entities.map(({ id, revision }) => [id, revision])).toEqual([
      ['asset_b', '900719925474099301'],
      ['asset_c', '900719925474099302'],
    ]);
    expect(
      entities.map(({ snapshot }) => AnnouncedAssetCapabilitiesSchema.parse(snapshot))
    ).toEqual(
      [live, ended].map(({ announcedAt, snapshot }) => ({ announcedAt, capabilities: snapshot }))
    );
  });

  it('leaves out Profile pictures', async () => {
    const response = await request(listing([announced('asset_b')], 'picture'));
    expect(response.json()).toEqual({ entities: [] });
  });

  it.each([
    ['ends when no Asset is left', [], [], undefined],
    ['ends on a page that is not full', ['asset_b'], ['asset_b'], undefined],
    [
      'ends when exactly the requested number is left',
      ['asset_b', 'asset_c'],
      ['asset_b', 'asset_c'],
      undefined,
    ],
    [
      'continues after the last served Asset',
      ['asset_b', 'asset_c', 'asset_d'],
      ['asset_b', 'asset_c'],
      'asset_c',
    ],
  ])('%s', async (_case, left, served, nextCursor) => {
    const response = await request(listing(['asset_a', ...left].map((id) => announced(id))));
    expect(response.statusCode).toBe(200);
    const page = backfillPageSchema.parse(response.json());
    expect(page.entities.map(({ id }) => id)).toEqual(served);
    expect(page.nextCursor).toBe(nextCursor);
  });

  it.each([
    ['a caller without a credential', { headers: {} }],
    ['an Owner session', { headers: { authorization: 'Bearer owner-session' } }],
    ['every caller while no token is configured', { token: undefined }],
  ])('refuses %s without reading Assets', async (_case, options) => {
    const response = await request(() => Effect.die('Unauthorized read'), options);
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('answers 503 without diagnostics when Assets cannot be read', async () => {
    const response = await request(() =>
      Effect.fail(new AnnouncementFailure({ operation: 'list-announced', cause: 'private cause' }))
    );
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
  });
});
