import { serviceAuthenticator } from '@wallpaperdb/auth/service';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { Lifecycle, LifecycleFailure } from '../src/capabilities/lifecycle/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'user-export-token-'.padEnd(40, 'x');
const service = { authorization: `Bearer ${token}` };
const url = '/internal/owned-assets';

function application(owned: Lifecycle['Service']['owned']) {
  const unexpected = () => Effect.die('Unexpected operation');
  return createHttpApp(
    { nodeEnv: 'test', port: 0 },
    Layer.succeed(Availability, { health: unexpected, ready: unexpected }),
    {
      authenticateService: serviceAuthenticator({ user: token }),
      authorServices: Layer.merge(
        Layer.succeed(AuthorAuthentication, {
          verify: () => Effect.succeed({ namespace: 'clerk', subject: 'user_ada' }),
        }),
        Layer.succeed(Lifecycle, { command: unexpected, inspect: unexpected, owned })
      ),
    }
  );
}

describe('owned Asset reads', drivingAdapterUnitTests, () => {
  it('lists the named Owner for the authenticated calling service', async () => {
    const calls: unknown[] = [];
    const app = await application((...input) => {
      calls.push(input);
      return Effect.succeed({
        assets: [
          {
            id: 'asset_1',
            applicationId: 'wallpaper',
            assetType: 'wallpaper',
            createdAt: '2026-10-22T00:00:00.000Z',
          },
        ],
        next: input[2] === undefined ? 7 : null,
      });
    });
    const read = (cursor?: string) =>
      app.inject({
        method: 'POST',
        url,
        headers: service,
        payload: { ownerSubject: 'user_ada', ...(cursor ? { cursor } : {}) },
      });
    try {
      const first = await read();
      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.json()).toEqual({
        assets: [
          {
            assetId: 'asset_1',
            applicationId: 'wallpaper',
            assetType: 'wallpaper',
            createdAt: '2026-10-22T00:00:00.000Z',
          },
        ],
        nextCursor: '7',
      });
      expect((await read('7')).json()).not.toHaveProperty('nextCursor');
      expect(calls).toEqual([
        ['user', 'user_ada', undefined],
        ['user', 'user_ada', 7],
      ]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['no credential', {}],
    ['an Owner session', { authorization: 'Bearer owner-session' }],
  ])('refuses %s without reading', async (_case, headers) => {
    const app = await application(() => Effect.die('Unauthenticated read'));
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: { ownerSubject: 'user_ada' },
      });
      expect(response.statusCode).toBe(401);
      expect(response.headers['content-type']).toContain('application/problem+json');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['a missing Owner', {}],
    ['an unknown field', { ownerSubject: 'user_ada', namespace: 'other' }],
    ['a zero cursor', { ownerSubject: 'user_ada', cursor: '0' }],
    ['an unsafe cursor', { ownerSubject: 'user_ada', cursor: '9999999999999999' }],
    ['a textual cursor', { ownerSubject: 'user_ada', cursor: 'next' }],
  ])('rejects %s', async (_case, payload) => {
    const app = await application(() => Effect.die('Invalid read'));
    try {
      expect(
        (await app.inject({ method: 'POST', url, headers: service, payload })).statusCode
      ).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('reports a failed read as unavailable without its cause', async () => {
    const app = await application(() =>
      Effect.fail(new LifecycleFailure({ operation: 'list-owned', cause: 'private cause' }))
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: service,
        payload: { ownerSubject: 'user_ada' },
      });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain('private cause');
    } finally {
      await app.close();
    }
  });
});
