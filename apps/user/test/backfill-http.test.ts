import { backfillPageSchema } from '@wallpaperdb/backfill';
import { PublicProfileSnapshotSchema } from '@wallpaperdb/events';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type Profiles,
  ProfileUnavailable,
  type PublicProfile,
} from '../src/capabilities/profile/index.js';
import { createHttpApp } from '../src/http/index.js';
import { auth, services } from './http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const gateway = { authorization: `Bearer ${token}` };
const profile: PublicProfile = {
  id: 'user_ada',
  displayName: 'Ada',
  handle: 'ada',
  claimGeneration: 7,
  aliases: [
    {
      handle: 'countess',
      claimGeneration: 3,
      createdAt: '2040-01-10T00:00:00.000Z',
      expiresAt: null,
    },
  ],
  biographyMarkdown: 'Hello',
  pictureAssetId: 'asset_picture',
  version: 4,
  createdAt: '2039-01-01T00:00:00.000Z',
  updatedAt: '2040-01-20T00:00:00.000Z',
};
const listing =
  (profiles: readonly PublicProfile[]): Profiles['listPublic'] =>
  ({ after = '', limit }) =>
    Effect.succeed(profiles.filter(({ id }) => id > after).slice(0, limit));

/** Asks for the one Profile after `user_a`. */
async function request(
  listPublic: Profiles['listPublic'],
  options: { headers?: Record<string, string>; token?: string } = {}
) {
  const app = await createHttpApp(
    {
      nodeEnv: 'test',
      port: 0,
      gatewayBackfillServiceToken: 'token' in options ? options.token : token,
    },
    services(() => Effect.die('Unexpected ensure'), undefined, { listPublic })
  );
  try {
    return await app.inject({
      method: 'POST',
      url: '/internal/backfill/profiles',
      headers: options.headers ?? gateway,
      payload: { limit: 1, cursor: 'user_a' },
    });
  } finally {
    await app.close();
  }
}

describe('Profile backfill HTTP adapter', drivingAdapterUnitTests, () => {
  it('serves Gateway current Profiles at their version, in the shape of Profile events', async () => {
    const response = await request(listing([profile]));
    expect(response.statusCode).toBe(200);
    const page = backfillPageSchema.parse(response.json());
    expect(page.entities).toEqual([{ id: 'user_ada', revision: 4, snapshot: profile }]);
    expect(PublicProfileSnapshotSchema.parse(page.entities[0]?.snapshot)).toEqual(profile);
  });

  it.each([
    ['ends when no Profile is left', [], [], undefined],
    ['ends when exactly the requested number is left', ['user_b'], ['user_b'], undefined],
    ['continues after the last served Profile', ['user_b', 'user_c'], ['user_b'], 'user_b'],
  ])('%s', async (_case, left, served, nextCursor) => {
    const profiles = ['user_a', ...left].map((id) => ({ ...profile, id }));
    const response = await request(listing(profiles));
    expect(response.statusCode).toBe(200);
    const page = backfillPageSchema.parse(response.json());
    expect(page.entities.map(({ id }) => id)).toEqual(served);
    expect(page.nextCursor).toBe(nextCursor);
  });

  it.each([
    ['a caller without a credential', { headers: {} }],
    ['a signed-in User', { headers: auth }],
    ['every caller while no token is configured', { token: undefined }],
  ])('refuses %s without reading Profiles', async (_case, options) => {
    const response = await request(() => Effect.die('Unauthorized read'), options);
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('answers 503 without diagnostics when Profiles cannot be read', async () => {
    const response = await request(() =>
      Effect.fail(new ProfileUnavailable({ operation: 'list', cause: 'private cause' }))
    );
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
  });
});
