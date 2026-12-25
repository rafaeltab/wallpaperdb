import { createHmac } from 'node:crypto';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { ErasureFailure, type Erasures } from '../src/capabilities/erasure/index.js';
import { createHttpApp } from '../src/http/index.js';
import { auth, services } from './http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const key = Buffer.from('webhook-signing-key-for-tests-32').toString('base64');
const unavailable = () =>
  Effect.fail(new ErasureFailure({ operation: 'begin', cause: 'private-cause' }));
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});
async function http(erasures: Partial<Erasures>, clerkWebhookSigningSecret?: string) {
  app = await createHttpApp(
    { nodeEnv: 'test', port: 3009, clerkWebhookSigningSecret },
    services(() => Effect.die('Unexpected ensure'), undefined, {}, erasures)
  );
  return app;
}
/** Signs as the Standard Webhooks specification describes, independently of the verifier. */
function delivery(body: string, options: { key?: string; sentAt?: number; signed?: string } = {}) {
  const id = 'msg_1';
  const timestamp = String(Math.floor((options.sentAt ?? Date.now()) / 1000));
  const signature = createHmac('sha256', Buffer.from(options.key ?? key, 'base64'))
    .update(`${id}.${timestamp}.${options.signed ?? body}`)
    .digest('base64');
  return {
    method: 'POST' as const,
    url: '/webhooks/clerk',
    headers: {
      'content-type': 'application/json',
      'svix-id': id,
      'svix-timestamp': timestamp,
      'svix-signature': `v1,${signature}`,
    },
    payload: body,
  };
}
// Spacing and escapes that JSON.stringify would not reproduce.
const deleted = '{ "type": "user.deleted", "object": "event", "data": { "id": "user_\\u0031" } }';

describe('erasure requests', drivingAdapterUnitTests, () => {
  it('accepts the authenticated User and ignores an identity in the body', async () => {
    const requested: string[] = [];
    const server = await http({
      request: ({ profileId }) =>
        Effect.sync(() => {
          requested.push(profileId);
          return { _tag: 'Accepted', receiptToken: 'receipt-token' };
        }),
    });
    const response = await server.inject({
      method: 'POST',
      url: '/profile/me/erasure',
      headers: auth,
      payload: { profileId: 'user_other' },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: 'erasing', receiptToken: 'receipt-token' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(requested).toEqual(['user_owner']);
  });

  it('requires authentication', async () => {
    const server = await http({});
    const response = await server.inject({ method: 'POST', url: '/profile/me/erasure' });
    expect(response.statusCode).toBe(401);
  });

  it('reports the rejection of an unauthorized principal', async () => {
    const server = await http({
      request: () => Effect.succeed({ _tag: 'Rejected', reason: 'unauthorized', message: 'No' }),
    });
    const response = await server.inject({
      method: 'POST',
      url: '/profile/me/erasure',
      headers: auth,
    });
    expect(response.statusCode).toBe(401);
  });

  it('reports an unavailable erasure without its cause', async () => {
    const server = await http({ request: unavailable });
    const response = await server.inject({
      method: 'POST',
      url: '/profile/me/erasure',
      headers: auth,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().type).toMatch(/erasure-unavailable\.md$/);
    expect(response.body).not.toContain('private-cause');
  });
});

describe('erasure receipts', drivingAdapterUnitTests, () => {
  const url = '/erasure-status/receipt-token';
  const started = {
    deletedWallpapers: null,
    withdrawnAssets: null,
    identityDeleted: false,
    completedAt: null,
  };

  it('shows the progress to anyone who has the token', async () => {
    const opened: string[] = [];
    const server = await http({
      receipt: (token) =>
        Effect.sync(() => {
          opened.push(token);
          return started;
        }),
    });
    const response = await server.inject({ url });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(opened).toEqual(['receipt-token']);
    expect(response.json()).toEqual({
      status: 'in-progress',
      stages: {
        profile: { state: 'deleted' },
        wallpapers: { state: 'in-progress', deletedCount: null },
        assets: { state: 'in-progress', withdrawnCount: null },
        searchIndex: { state: 'requested' },
        clerk: { state: 'in-progress' },
      },
      copiesExpireAt: null,
    });
  });

  it('separates finished stages from a finished erasure', async () => {
    let completedAt: Date | null = null;
    const server = await http({
      receipt: () =>
        Effect.sync(() => ({
          deletedWallpapers: 0,
          withdrawnAssets: 4,
          identityDeleted: true,
          completedAt,
        })),
    });
    const stages = {
      profile: { state: 'deleted' },
      wallpapers: { state: 'deleted', deletedCount: 0 },
      assets: { state: 'withdrawn', withdrawnCount: 4 },
      searchIndex: { state: 'requested' },
      clerk: { state: 'deleted' },
    };
    expect((await server.inject({ url })).json()).toMatchObject({ status: 'in-progress', stages });
    completedAt = new Date();
    expect((await server.inject({ url })).json()).toMatchObject({ status: 'completed', stages });
  });

  it('answers a token without a receipt with a problem that does not repeat it', async () => {
    const server = await http({ receipt: () => Effect.succeed(null) });
    const response = await server.inject({ url });
    expect(response.statusCode).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().type).toMatch(/erasure-receipt-unavailable\.md$/);
    expect(response.body).not.toContain('receipt-token');
  });

  it('reports unavailable progress without its cause', async () => {
    const server = await http({ receipt: unavailable });
    const response = await server.inject({ url });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private-cause');
  });
});

describe('Clerk webhooks', drivingAdapterUnitTests, () => {
  const recording = () => {
    const erased: string[] = [];
    return {
      erased,
      identityDeleted: (profileId: string) =>
        Effect.sync(() => {
          erased.push(profileId);
        }),
    };
  };

  it('starts an erasure for a signed user.deleted, verifying the exact bytes received', async () => {
    const { erased, identityDeleted } = recording();
    const server = await http({ identityDeleted }, `whsec_${key}`);
    expect((await server.inject(delivery(deleted))).statusCode).toBe(204);
    expect(erased).toEqual(['user_1']);
  });

  it.each([
    ['a foreign key', { key: Buffer.from('another-key-another-key-another!').toString('base64') }],
    ['other content', { signed: deleted.replace('deleted', 'updated') }],
    ['a replayed timestamp', { sentAt: Date.now() - 3_600_000 }],
  ])('rejects a signature over %s', async (_name, options) => {
    const { erased, identityDeleted } = recording();
    const server = await http({ identityDeleted }, `whsec_${key}`);
    expect((await server.inject(delivery(deleted, options))).statusCode).toBe(400);
    expect(erased).toEqual([]);
  });

  it('acknowledges other events without erasing anyone', async () => {
    const { erased, identityDeleted } = recording();
    const server = await http({ identityDeleted }, `whsec_${key}`);
    const updated = JSON.stringify({ type: 'user.updated', object: 'event', data: { id: 'u' } });
    expect((await server.inject(delivery(updated))).statusCode).toBe(204);
    expect(erased).toEqual([]);
  });

  it('rejects a deletion that names nobody', async () => {
    const server = await http({}, `whsec_${key}`);
    const anonymous = JSON.stringify({ type: 'user.deleted', object: 'event', data: {} });
    expect((await server.inject(delivery(anonymous))).statusCode).toBe(400);
  });

  it('asks Clerk to retry when the erasure cannot be stored or the secret is missing', async () => {
    const server = await http({ identityDeleted: unavailable }, `whsec_${key}`);
    expect((await server.inject(delivery(deleted))).statusCode).toBe(503);
    await server.close();
    const unconfigured = await http({});
    expect((await unconfigured.inject(delivery(deleted))).statusCode).toBe(503);
  });
});
