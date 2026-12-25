import { request } from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import {
  type Candidate,
  initialSourcePolicies,
  SourceFailure,
  type SourceOutcome,
  Sources,
  type SourcesPort,
  TemporaryPictures,
  type TemporaryPicturesPort,
} from '../src/capabilities/sources/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './helpers/tags.js';

const unused = () => Effect.die('unused');
const headers = { authorization: 'Bearer owner' };
const path = '/assets/asset_1/source-candidates/candidate_1';
const region = { x: 0.25, y: 0, width: 0.5, height: 1 };
const candidate = (status: Candidate['status']): SourceOutcome => ({
  kind: 'candidate',
  candidate: {
    candidateId: 'candidate_1',
    sourceId: 'source_1',
    idempotencyKey: 'key',
    operation: 'add',
    expectedSourceSetRevision: '0',
    status,
    expiresAt: '2026-12-26T00:00:00.000Z',
    orphanExpiresAt: '2026-12-26T00:00:00.000Z',
    layout: 'asset-layout-1',
    temporary: { region },
  },
});
const http = (
  port: Partial<TemporaryPicturesPort>,
  uploadSource: SourcesPort['upload'] = unused
) => {
  const authentication = Layer.succeed(AuthorAuthentication, {
    verify: (header) =>
      Effect.succeed(header === 'Bearer owner' ? { namespace: 'clerk', subject: 'owner' } : null),
  });
  return createHttpApp(
    { nodeEnv: 'test', port: 3003 },
    Layer.succeed(Availability, { health: unused, ready: unused }),
    {
      temporaryPictureServices: Layer.merge(
        authentication,
        Layer.succeed(TemporaryPictures, { upload: unused, crop: unused, ...port })
      ),
      sourceServices: Layer.merge(
        authentication,
        Layer.succeed(Sources, {
          selectDefault: unused,
          withdraw: unused,
          policy: unused,
          list: unused,
          create: unused,
          status: unused,
          upload: uploadSource,
          cancel: unused,
          accept: unused,
          original: unused,
          deliver: unused,
        })
      ),
    }
  );
};

describe('temporary picture routes', drivingAdapterUnitTests, () => {
  it('passes the Owner, the bytes and the region on, and answers with the candidate', async () => {
    const calls: unknown[] = [];
    const app = await http({
      upload: (owner, assetId, candidateId, bytes) =>
        Effect.promise(async () => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of bytes) chunks.push(chunk);
          calls.push([owner.subject, assetId, candidateId, Buffer.concat(chunks).toString()]);
          return candidate('awaiting-crop');
        }),
      crop: (owner, assetId, candidateId, requested) =>
        Effect.sync(() => {
          calls.push([owner.subject, assetId, candidateId, requested]);
          return candidate('ready');
        }),
    });
    try {
      const uploaded = await app.inject({
        method: 'PUT',
        url: `${path}/temporary-picture`,
        headers: { ...headers, 'content-type': 'application/octet-stream' },
        payload: Buffer.from('original'),
      });
      expect(uploaded.statusCode).toBe(200);
      expect(uploaded.headers['cache-control']).toBe('no-store');
      expect(uploaded.json()).toEqual({
        candidateId: 'candidate_1',
        status: 'awaiting-crop',
        operation: 'add',
        expectedSourceSetRevision: '0',
        expiresAt: '2026-12-26T00:00:00.000Z',
      });
      const crop = await app.inject({
        method: 'POST',
        url: `${path}/crop`,
        headers,
        payload: region,
      });
      expect(crop.json()).toMatchObject({ status: 'ready' });
      expect(calls).toEqual([
        ['owner', 'asset_1', 'candidate_1', 'original'],
        ['owner', 'asset_1', 'candidate_1', region],
      ]);
    } finally {
      await app.close();
    }
  });

  it.each([
    { outcome: { kind: 'unavailable' }, status: 404, reason: 'not-found' },
    { outcome: { kind: 'rejected', reason: 'invalid-crop' }, status: 422, reason: 'invalid-crop' },
    {
      outcome: { kind: 'rejected', reason: 'candidate-crop-conflict' },
      status: 409,
      reason: 'candidate-crop-conflict',
    },
    {
      outcome: { kind: 'rejected', reason: 'encoded-size-limit' },
      status: 413,
      reason: 'encoded-size-limit',
    },
  ] satisfies { outcome: SourceOutcome; status: number; reason: string }[])(
    'answers $reason with $status',
    async ({ outcome, status, reason }) => {
      const app = await http({ crop: () => Effect.succeed(outcome) });
      try {
        const response = await app.inject({
          method: 'POST',
          url: `${path}/crop`,
          headers,
          payload: region,
        });
        expect(response.statusCode).toBe(status);
        expect(response.json().type).toMatch(new RegExp(`/${reason}\\.md$`));
      } finally {
        await app.close();
      }
    }
  );

  it.each([
    { operation: 'crop-picture', bound: 'capacity', reason: 'processing-busy', retryAfter: '5' },
    {
      operation: 'crop-picture',
      bound: 'deadline',
      reason: 'processing-timeout',
      retryAfter: undefined,
    },
    {
      operation: 'crop-picture',
      bound: 'shutdown',
      reason: 'service-unavailable',
      retryAfter: undefined,
    },
    {
      operation: 'crop-picture',
      bound: undefined,
      reason: 'service-unavailable',
      retryAfter: undefined,
    },
    {
      operation: 'inspect-mandatory',
      bound: 'deadline',
      reason: 'processing-timeout',
      retryAfter: undefined,
    },
    { operation: 'put-crop', bound: 'deadline', reason: 'processing-busy', retryAfter: '5' },
  ] as const)(
    'answers a $bound failure of $operation with $reason',
    async ({ operation, bound, reason, retryAfter }) => {
      const app = await http({
        crop: () =>
          Effect.fail(
            new SourceFailure({
              operation,
              cause: 'secret cause',
              ...(bound ? { bound } : {}),
            })
          ),
      });
      try {
        const response = await app.inject({
          method: 'POST',
          url: `${path}/crop`,
          headers,
          payload: region,
        });
        expect(response.statusCode).toBe(503);
        expect(response.json().type).toMatch(new RegExp(`/${reason}\\.md$`));
        expect(response.headers['retry-after']).toBe(retryAfter);
        expect(response.body).not.toContain('secret cause');
      } finally {
        await app.close();
      }
    }
  );

  it('refuses anonymous and malformed requests before Asset sees them', async () => {
    const app = await http({});
    try {
      const crop = (payload: object, authorization = 'Bearer owner') =>
        app.inject({
          method: 'POST',
          url: `${path}/crop`,
          headers: { authorization },
          payload,
        });
      expect((await crop(region, 'Bearer nobody')).statusCode).toBe(401);
      for (const malformed of [
        { ...region, width: '0.5' },
        { x: 0, y: 0, width: 1 },
        { ...region, size: 512 },
      ])
        expect((await crop(malformed)).statusCode).toBe(400);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `${path}/temporary-picture`,
            headers: { ...headers, 'content-type': 'application/json' },
            payload: {},
          })
        ).statusCode
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
});

it.each([
  { step: 'upload', method: 'PUT', url: `${path}/temporary-picture`, body: 'original' },
  { step: 'crop', method: 'POST', url: `${path}/crop`, body: JSON.stringify(region) },
] as const)(
  'does not close a silent connection while it processes the $step',
  drivingAdapterIntegrationTests,
  async ({ step, method, url, body }) => {
    const sockets: Socket[] = [];
    const idleLimits: (number | undefined)[] = [];
    const observe = () => idleLimits.push(sockets[0]?.timeout);
    const app = await http({
      upload: (_owner, _assetId, _candidateId, bytes) =>
        Effect.promise(async () => {
          for await (const _chunk of bytes);
          observe();
          return candidate('awaiting-crop');
        }),
      crop: () =>
        Effect.sync(() => {
          observe();
          return candidate('ready');
        }),
    });
    app.server.on('connection', (socket) => sockets.push(socket));
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = app.server.address() as AddressInfo;
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const sent = request(
          {
            host: '127.0.0.1',
            port,
            method,
            path: url,
            headers: {
              ...headers,
              'content-type': step === 'upload' ? 'application/octet-stream' : 'application/json',
            },
          },
          (response) => {
            response.resume();
            response.once('end', () => resolve(response.statusCode));
          }
        );
        sent.once('error', reject);
        sent.end(body);
      });
      expect(status).toBe(200);
      expect(app.server.timeout).toBeGreaterThan(0);
      expect(idleLimits).toEqual([0]);
    } finally {
      await app.close();
    }
  }
);

it(
  'gives the largest temporary picture time to arrive at 4 Mbit/s',
  drivingAdapterUnitTests,
  async () => {
    const app = await http({});
    try {
      const bits = initialSourcePolicies.picture.temporaryInput.maxBytes * 8;
      expect(app.server.requestTimeout).toBeGreaterThan((bits / 4_000_000) * 1000);
    } finally {
      await app.close();
    }
  }
);

it('still closes a connection that stalls on another route after ten seconds', {
  ...drivingAdapterIntegrationTests,
  timeout: 20000,
}, async () => {
  const app = await http({}, (_owner, _assetId, _candidateId, bytes) =>
    Effect.tryPromise({
      try: async () => {
        for await (const _chunk of bytes);
        return candidate('ready');
      },
      catch: (cause) => new SourceFailure({ operation: 'receive-bytes', cause }),
    })
  );
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const started = performance.now();
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(
          [
            `PUT ${path}/bytes HTTP/1.1`,
            'Host: asset',
            `Authorization: ${headers.authorization}`,
            'Content-Type: application/octet-stream',
            'Content-Length: 100',
            '',
            'the first bytes',
          ].join('\r\n')
        );
      });
      socket.resume();
      socket.once('close', () => resolve());
      socket.once('error', reject);
    });
    const silentMs = performance.now() - started;
    expect(silentMs).toBeGreaterThan(9000);
    expect(silentMs).toBeLessThan(15000);
  } finally {
    await app.close();
  }
});
