import { request } from 'node:http';
import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { FirstSources, type FirstSourcesPort } from '../src/capabilities/first-sources/index.js';
import {
  type Candidate,
  SourceFailure,
  type SourceOutcome,
} from '../src/capabilities/sources/index.js';
import { firstSourceHttp, firstSourceToken } from './fixtures/first-source-http.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './helpers/tags.js';

const url = '/internal/assets/asset_1/first-source';
const acceptUrl = `${url}/candidate_1/accept`;
const headers = {
  authorization: `Bearer ${firstSourceToken}`,
  'x-owner-subject': 'owner',
};
const bytes = { ...headers, 'content-type': 'application/octet-stream' };
const candidate: Candidate = {
  candidateId: 'candidate_1',
  sourceId: 'source_1',
  idempotencyKey: 'private-key',
  operation: 'add',
  expectedSourceSetRevision: '0',
  status: 'ready',
  digest: 'private-digest',
  expiresAt: '2026-01-02T00:00:00.000Z',
  orphanExpiresAt: '2026-01-02T00:00:00.000Z',
  layout: 'asset-layout-1',
};
const services = (port: Partial<FirstSourcesPort>) =>
  Layer.succeed(FirstSources, {
    submit: () => Effect.die('unused'),
    accept: () => Effect.die('unused'),
    ...port,
  });
const answering = (outcome: SourceOutcome) =>
  services({ submit: () => Effect.succeed(outcome), accept: () => Effect.succeed(outcome) });

it('hands the upload and its Owner to the capability', drivingAdapterUnitTests, async () => {
  const seen: unknown[] = [];
  const app = await firstSourceHttp(
    services({
      submit: (target, upload, context) =>
        Effect.promise(async () => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of upload) chunks.push(chunk);
          seen.push([target, Buffer.concat(chunks).toString(), context]);
          return { kind: 'candidate', candidate };
        }),
      accept: (target, candidateId) =>
        Effect.sync(() => {
          seen.push([target, candidateId]);
          return {
            kind: 'candidate',
            candidate: { ...candidate, status: 'accepted', sourceSetRevision: '1' },
          };
        }),
    })
  );
  try {
    const uploaded = await app.inject({
      method: 'PUT',
      url,
      headers: { ...bytes, 'x-correlation-id': 'intent-1' },
      payload: Buffer.from('picture'),
    });
    expect(uploaded.statusCode).toBe(200);
    expect(uploaded.headers['cache-control']).toBe('no-store');
    expect(uploaded.json()).toEqual({
      candidateId: 'candidate_1',
      status: 'ready',
      operation: 'add',
      expectedSourceSetRevision: '0',
      expiresAt: candidate.expiresAt,
    });
    const accepted = await app.inject({ method: 'POST', url: acceptUrl, headers });
    expect(accepted.json()).toMatchObject({ status: 'accepted', sourceId: 'source_1' });
    const target = { assetId: 'asset_1', ownerSubject: 'owner' };
    expect(seen).toEqual([
      [
        target,
        'picture',
        expect.objectContaining({
          correlationId: 'intent-1',
          occurrence: { source: 'https://wallpaperdb/asset/authors', id: expect.any(String) },
        }),
      ],
      [target, 'candidate_1'],
    ]);
  } finally {
    await app.close();
  }
});

it.each([
  { name: 'no credential', authorization: undefined, token: firstSourceToken },
  { name: 'another credential', authorization: 'Bearer wrong', token: firstSourceToken },
  { name: 'an unconfigured credential', authorization: 'Bearer ', token: '' },
])('refuses $name', drivingAdapterUnitTests, async (c) => {
  const app = await firstSourceHttp(services({}), c.token);
  const authorization = c.authorization ? { authorization: c.authorization } : {};
  try {
    const refused = [
      await app.inject({
        method: 'PUT',
        url,
        headers: {
          'content-type': 'application/octet-stream',
          'x-owner-subject': 'owner',
          ...authorization,
        },
        payload: Buffer.from('picture'),
      }),
      await app.inject({
        method: 'POST',
        url: acceptUrl,
        headers: { 'x-owner-subject': 'owner', ...authorization },
      }),
    ];
    expect(refused.map((response) => response.statusCode)).toEqual([401, 401]);
  } finally {
    await app.close();
  }
});

it.each([
  { name: 'without an Owner', headers: { authorization: headers.authorization } },
  { name: 'with an oversized Owner', headers: { ...headers, 'x-owner-subject': 'a'.repeat(257) } },
])('refuses a request $name', drivingAdapterUnitTests, async (c) => {
  const app = await firstSourceHttp(services({}));
  try {
    const response = await app.inject({ method: 'POST', url: acceptUrl, headers: c.headers });
    expect(response.statusCode).toBe(400);
  } finally {
    await app.close();
  }
});

it('refuses an upload without a byte body', drivingAdapterUnitTests, async () => {
  const app = await firstSourceHttp(services({}));
  try {
    const response = await app.inject({ method: 'PUT', url, headers, payload: { picture: 1 } });
    expect(response.statusCode).toBe(400);
  } finally {
    await app.close();
  }
});

it.each([
  { outcome: { kind: 'unavailable' }, status: 404, type: 'not-found' },
  {
    outcome: { kind: 'rejected', reason: 'byte-digest-conflict' },
    status: 409,
    type: 'byte-digest-conflict',
  },
  {
    outcome: { kind: 'rejected', reason: 'encoded-size-limit' },
    status: 413,
    type: 'encoded-size-limit',
  },
  {
    outcome: { kind: 'rejected', reason: 'animation-limit' },
    status: 422,
    type: 'animation-limit',
  },
] as const)('answers $status for $type', drivingAdapterUnitTests, async (c) => {
  const app = await firstSourceHttp(answering(c.outcome));
  try {
    for (const response of [
      await app.inject({ method: 'PUT', url, headers: bytes, payload: Buffer.from('picture') }),
      await app.inject({ method: 'POST', url: acceptUrl, headers }),
    ]) {
      expect(response.statusCode).toBe(c.status);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json().type).toMatch(new RegExp(`/${c.type}\\.md$`));
    }
  } finally {
    await app.close();
  }
});

it('answers a failure as retryable without its cause', drivingAdapterUnitTests, async () => {
  const app = await firstSourceHttp(
    services({
      accept: () =>
        Effect.fail(new SourceFailure({ operation: 'accept', cause: 'private-bucket' })),
    })
  );
  try {
    const response = await app.inject({ method: 'POST', url: acceptUrl, headers });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private-bucket');
  } finally {
    await app.close();
  }
});

it.each([
  { name: 'unauthorized', authorization: 'Bearer wrong', status: 401 },
  { name: 'refused', authorization: headers.authorization, status: 413 },
])(
  'answers an $name upload before the caller finishes sending it',
  drivingAdapterIntegrationTests,
  async (c) => {
    const app = await firstSourceHttp(
      answering({ kind: 'rejected', reason: 'encoded-size-limit' })
    );
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const sending = request(`${origin}${url}`, {
      method: 'PUT',
      headers: { ...bytes, authorization: c.authorization },
    });
    try {
      const response = await new Promise<{ status?: number; connection?: string }>(
        (resolve, reject) => {
          sending.once('error', reject);
          sending.once('response', (message) => {
            message.resume();
            resolve({ status: message.statusCode, connection: message.headers.connection });
          });
          sending.write('the first part');
        }
      );
      expect(response).toEqual({ status: c.status, connection: 'close' });
    } finally {
      sending.destroy();
      await app.close();
    }
  }
);
