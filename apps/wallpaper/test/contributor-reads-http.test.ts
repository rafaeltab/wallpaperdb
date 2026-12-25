import { serviceAuthenticator } from '@wallpaperdb/auth/service';
import Fastify from 'fastify';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  Creation,
  CreatorAuthentication,
  type LiveWallpaper,
  WorkflowFailure,
  WorkflowHealth,
} from '../src/capabilities/creation/index.js';
import { registerCreationHttp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'user-export-token-'.padEnd(40, 'x');
const service = { authorization: `Bearer ${token}` };
const url = '/internal/contributor-wallpapers';
const wallpaper: LiveWallpaper = {
  id: 'wlp_1',
  version: 1,
  owner: { namespace: 'authors', subject: 'user_ada' },
  key: 'private-key',
  commandId: 'private-command',
  creationEventId: 'private-event',
  createdAt: '2026-10-22T00:00:00.000Z',
  state: 'published',
  assetId: 'asset_1',
  intent: null,
  sourceId: 'source_1',
  initialAnalysisSourceId: 'source_1',
};

async function application(
  list: (
    ...input: Parameters<Creation['Service']['list']>
  ) => ReturnType<Creation['Service']['list']>,
  options: { reads: boolean } = { reads: true }
) {
  const app = Fastify();
  const unexpected = () => Effect.die('Unexpected creation operation');
  await registerCreationHttp(
    app,
    Layer.mergeAll(
      Layer.succeed(CreatorAuthentication, {
        verify: (authorization) =>
          Effect.succeed(
            authorization === 'Bearer creator'
              ? { namespace: 'authors', subject: 'user_ada' }
              : null
          ),
      }),
      Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
      Layer.succeed(Creation, {
        listPublished: unexpected,
        list,
        begin: unexpected,
        get: unexpected,
        expectSource: unexpected,
        assetResult: unexpected,
        sourceAccepted: unexpected,
      })
    ),
    options.reads
      ? {
          contributorReads: {
            authenticate: serviceAuthenticator({ user: token }),
            contributorNamespace: 'authors',
          },
        }
      : {}
  );
  return app;
}

describe('contributor Wallpaper reads', drivingAdapterUnitTests, () => {
  it('gives User the named contributor Wallpapers, without private workflow fields', async () => {
    const calls: unknown[] = [];
    const app = await application((owner, before) => {
      calls.push({ owner, before });
      return Effect.succeed([wallpaper]);
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: service,
        payload: { contributorId: 'user_ada' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({
        wallpapers: [
          {
            wallpaperId: 'wlp_1',
            state: 'published',
            assetId: 'asset_1',
            sourceId: 'source_1',
            createdAt: '2026-10-22T00:00:00.000Z',
          },
        ],
      });
      expect(calls).toEqual([
        { owner: { namespace: 'authors', subject: 'user_ada' }, before: undefined },
      ]);
    } finally {
      await app.close();
    }
  });

  it('continues a full page from the returned cursor', async () => {
    const calls: unknown[] = [];
    const app = await application((_owner, before) => {
      calls.push(before);
      return Effect.succeed(before ? [] : Array.from({ length: 100 }, () => wallpaper));
    });
    try {
      const read = (cursor?: string) =>
        app.inject({
          method: 'POST',
          url,
          headers: service,
          payload: { contributorId: 'user_ada', ...(cursor ? { cursor } : {}) },
        });
      const { nextCursor } = (await read()).json();
      expect(nextCursor).toBe('2026-10-22T00:00:00.000Z~wlp_1');
      expect((await read(nextCursor)).json()).toEqual({ wallpapers: [] });
      expect(calls).toEqual([undefined, { createdAt: '2026-10-22T00:00:00.000Z', id: 'wlp_1' }]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['no credential', {}],
    ['a creator session', { authorization: 'Bearer creator' }],
    ['an unknown token', { authorization: `Bearer ${'y'.repeat(40)}` }],
  ])('refuses %s without reading', async (_case, headers) => {
    const app = await application(() => Effect.die('Unauthenticated read'));
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: { contributorId: 'user_ada' },
      });
      expect(response.statusCode).toBe(401);
      expect(response.headers['content-type']).toContain('application/problem+json');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['a missing contributor', {}],
    ['an empty contributor', { contributorId: '' }],
    ['an unknown field', { contributorId: 'user_ada', namespace: 'other' }],
    ['a malformed cursor', { contributorId: 'user_ada', cursor: 'bad' }],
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
      Effect.fail(new WorkflowFailure({ operation: 'list', cause: new Error('private cause') }))
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: service,
        payload: { contributorId: 'user_ada' },
      });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain('private cause');
    } finally {
      await app.close();
    }
  });

  it('is absent when service reads are not configured', async () => {
    const app = await application(() => Effect.die('Unconfigured read'), { reads: false });
    try {
      expect(
        (await app.inject({ method: 'POST', url, headers: service, payload: {} })).statusCode
      ).toBe(404);
    } finally {
      await app.close();
    }
  });
});
