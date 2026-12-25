import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { createHttpApp } from '../src/http/index.js';
import { Sources, SourceFailure } from '../src/capabilities/sources/index.js';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { initialSourcePolicies } from '../src/capabilities/sources/index.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './helpers/tags.js';
it(
  'authenticates byte-free discovery and preserves candidate intent/revision/idempotency on author routes',
  drivingAdapterUnitTests,
  async () => {
    const calls: unknown[] = [];
    const discoveryCursors: (string | undefined)[] = [];
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 3003 },
      Layer.merge(
        Layer.succeed(Availability, {
          health: () => Effect.die('unused'),
          ready: () => Effect.die('unused'),
        }),
        Layer.succeed(AssetDelivery, {
          wallpaper: () => Effect.die('unused'),
          picture: () => Effect.die('unused'),
        })
      ),
      {
        sourceServices: Layer.merge(
          Layer.succeed(AuthorAuthentication, {
            verify: (header) =>
              Effect.succeed(
                header === 'Bearer owner' ? { namespace: 'clerk', subject: 'owner' } : null
              ),
          }),
          Layer.succeed(Sources, {
            selectDefault: (owner, assetId, sourceId, revision) =>
              Effect.sync(() => {
                calls.push({ operation: 'select-default', owner, assetId, sourceId, revision });
                return sourceId === 'missing'
                  ? { kind: 'unavailable' as const }
                  : {
                      kind: 'changed' as const,
                      sourceSetRevision: '9007199254740994',
                      deliveryRevision: '9007199254740994',
                      defaultSourceId: sourceId,
                    };
              }),
            withdraw: (owner, assetId, sourceId, revision) =>
              sourceId === 'failed'
                ? Effect.fail(new SourceFailure({ operation: 'test', cause: 'Private failure' }))
                : Effect.sync(() => {
                    calls.push({ operation: 'withdraw', owner, assetId, sourceId, revision });
                    return sourceId === 'default'
                      ? { kind: 'rejected' as const, reason: 'default-source-withdrawal' }
                      : sourceId === 'last'
                        ? { kind: 'rejected' as const, reason: 'last-source-withdrawal' }
                        : sourceId === 'stale'
                          ? { kind: 'rejected' as const, reason: 'source-set-conflict' }
                          : {
                              kind: 'changed' as const,
                              sourceSetRevision: '4',
                              deliveryRevision: '4',
                              defaultSourceId: 'next',
                            };
                  }),
            policy: () =>
              Effect.succeed({
                kind: 'policy',
                policy: initialSourcePolicies.wallpaper,
                animation: { maxFrames: 100, maxPixels: 5000000 },
                temporaryInput: { maxPixels: 16777216 },
                revision: 'revision-1',
              }),
            list: (_owner, _asset, cursor) => {
              discoveryCursors.push(cursor);
              return Effect.succeed({
                kind: 'found',
                asset: {
                  assetId: 'asset_1',
                  assetType: 'wallpaper',
                  sourceSetRevision: '1',
                  deliveryRevision: '1',
                  defaultSourceId: 'source_1',
                  sources: [],
                  hasPendingCandidates: false,
                  nextCandidateCursor: '0:candidate_previous',
                  candidates: [
                    {
                      candidateId: 'candidate_saved',
                      sourceId: 'source_reserved',
                      idempotencyKey: 'private-key',
                      operation: 'add',
                      expectedSourceSetRevision: '1',
                      status: 'rejected',
                      reason: 'aspect-ratio-limit',
                      layout: 'asset-layout-1',
                      expiresAt: '2026-10-24T00:00:00Z',
                      orphanExpiresAt: '2026-10-24T00:00:00Z',
                    },
                  ],
                },
              });
            },
            create: (owner, assetId, intent) =>
              Effect.sync(() => {
                calls.push({ owner, assetId, intent });
                return {
                  kind: 'candidate',
                  candidate: {
                    ...intent,
                    candidateId: 'candidate_1',
                    sourceId: 'source_1',
                    status: 'awaiting-bytes',
                    layout: 'asset-layout-1',
                    expiresAt: '2026-10-23T00:00:00Z',
                    orphanExpiresAt: '2026-10-23T00:00:00Z',
                  },
                };
              }),
            status: () => Effect.succeed({ kind: 'unavailable' }),
            cancel: () => Effect.succeed({ kind: 'unavailable' }),
            upload: () => Effect.succeed({ kind: 'rejected', reason: 'byte-digest-conflict' }),
            accept: (owner, assetId, candidateId, intent) =>
              Effect.sync(() => {
                calls.push({ owner, assetId, candidateId, intent });
                return { kind: 'rejected' as const, reason: 'source-set-conflict' };
              }),
            original: () => Effect.succeed({ kind: 'unavailable' }),
            deliver: () => Effect.die('unused'),
          })
        ),
      }
    );
    try {
      expect((await app.inject('/asset-types/wallpaper/policy')).statusCode).toBe(401);
      const policy = await app.inject({
        url: '/asset-types/wallpaper/policy',
        headers: { authorization: 'Bearer owner' },
      });
      expect(policy.statusCode).toBe(200);
      expect(policy.json()).toMatchObject({
        revision: 'revision-1',
        policy: { maxCandidates: 2 },
        animation: { maxFrames: 100, maxPixels: 5000000 },
        temporaryInput: { maxPixels: 16777216 },
      });
      const saved = await app.inject({
        url: '/assets/asset_1/sources',
        headers: { authorization: 'Bearer owner' },
      });
      expect(saved.json()).toMatchObject({
        candidates: [
          { candidateId: 'candidate_saved', status: 'rejected', reason: 'aspect-ratio-limit' },
        ],
      });
      for (const privateValue of [
        'private-key',
        'source_reserved',
        'asset-layout-1',
        'orphanExpiresAt',
      ])
        expect(saved.body).not.toContain(privateValue);
      const continued = await app.inject({
        url: '/assets/asset_1/sources?candidateCursor=0%3Acandidate_previous',
        headers: { authorization: 'Bearer owner' },
      });
      expect(continued.statusCode).toBe(200);
      expect(discoveryCursors).toEqual([undefined, '0:candidate_previous']);
      expect(saved.json()).toMatchObject({
        hasPendingCandidates: false,
        nextCandidateCursor: '0:candidate_previous',
      });
      for (const request of [
        {
          method: 'PUT' as const,
          url: '/assets/asset_1/default-source',
          payload: { sourceId: 'next', expectedSourceSetRevision: '9007199254740993' },
        },
        {
          method: 'DELETE' as const,
          url: '/assets/asset_1/sources/previous',
          payload: { expectedSourceSetRevision: '3' },
        },
      ]) {
        expect((await app.inject(request)).statusCode).toBe(401);
        const response = await app.inject({
          ...request,
          headers: { authorization: 'Bearer owner' },
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.json()).toMatchObject({
          defaultSourceId: 'next',
          sourceSetRevision: request.method === 'PUT' ? '9007199254740994' : '4',
        });
        expect(calls.pop()).toEqual({
          operation: request.method === 'PUT' ? 'select-default' : 'withdraw',
          owner: { namespace: 'clerk', subject: 'owner' },
          assetId: 'asset_1',
          sourceId: request.method === 'PUT' ? 'next' : 'previous',
          revision: request.method === 'PUT' ? '9007199254740993' : '3',
        });
        for (const payload of [
          { expectedSourceSetRevision: 3 },
          { expectedSourceSetRevision: '03' },
          { ...request.payload, owner: { subject: 'other' } },
          { ...request.payload, assetType: 'picture' },
        ])
          expect(
            (await app.inject({ ...request, payload, headers: { authorization: 'Bearer owner' } }))
              .statusCode
          ).toBe(400);
      }
      for (const [sourceId, expected] of [
        ['default', 409],
        ['last', 409],
        ['stale', 409],
        ['failed', 503],
      ] as const) {
        const response = await app.inject({
          method: 'DELETE',
          url: `/assets/asset_1/sources/${sourceId}`,
          headers: { authorization: 'Bearer owner' },
          payload: { expectedSourceSetRevision: '3' },
        });
        expect(response.statusCode).toBe(expected);
        expect(response.headers['content-type']).toContain('application/problem+json');
        expect(response.json()).toMatchObject({ status: expected });
        expect(response.body).not.toContain('Private failure');
        if (sourceId !== 'failed') calls.pop();
      }
      const missing = await app.inject({
        method: 'PUT',
        url: '/assets/asset_1/default-source',
        headers: { authorization: 'Bearer owner' },
        payload: { sourceId: 'missing', expectedSourceSetRevision: '3' },
      });
      expect(missing.statusCode).toBe(404);
      calls.pop();
      const created = await app.inject({
        method: 'POST',
        url: '/assets/asset_1/source-candidates',
        headers: { authorization: 'Bearer owner', 'idempotency-key': 'edit-1' },
        payload: { operation: 'add', expectedSourceSetRevision: '0' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.headers.location).toBe('/assets/asset_1/source-candidates/candidate_1');
      expect(created.json()).toMatchObject({
        candidateId: 'candidate_1',
        status: 'awaiting-bytes',
      });
      expect(created.body).not.toContain('asset-layout');
      expect(calls).toMatchObject([
        {
          owner: { namespace: 'clerk', subject: 'owner' },
          assetId: 'asset_1',
          intent: { operation: 'add', expectedSourceSetRevision: '0', idempotencyKey: 'edit-1' },
        },
      ]);
      const replacementIntent = {
        operation: 'replace-one',
        targetSourceId: 'source_previous',
        expectedSourceSetRevision: '9007199254740993',
      };
      const replacement = await app.inject({
        method: 'POST',
        url: '/assets/asset_1/source-candidates',
        headers: { authorization: 'Bearer owner', 'idempotency-key': 'replacement-key' },
        payload: replacementIntent,
      });
      expect(replacement.statusCode).toBe(201);
      expect(calls.at(-1)).toMatchObject({
        assetId: 'asset_1',
        owner: { namespace: 'clerk', subject: 'owner' },
        intent: { ...replacementIntent, idempotencyKey: 'replacement-key' },
      });
      expect(replacement.json()).toMatchObject(replacementIntent);
      const conflict = await app.inject({
        method: 'POST',
        url: '/assets/asset_1/source-candidates/candidate_1/accept',
        headers: { authorization: 'Bearer owner' },
        payload: { operation: 'add', expectedSourceSetRevision: '0' },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({
        status: 409,
        type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/source-set-conflict.md',
      });
      const pictureIntent = {
        operation: 'replace-set',
        expectedSourceSetRevision: '9007199254740993',
      };
      const pictureCandidate = await app.inject({
        method: 'POST',
        url: '/assets/picture_1/source-candidates',
        headers: { authorization: 'Bearer owner', 'idempotency-key': 'picture-edit' },
        payload: pictureIntent,
      });
      expect(pictureCandidate.statusCode).toBe(201);
      expect(calls.at(-1)).toMatchObject({
        owner: { namespace: 'clerk', subject: 'owner' },
        assetId: 'picture_1',
        intent: { ...pictureIntent, idempotencyKey: 'picture-edit' },
      });
      const pictureConflict = await app.inject({
        method: 'POST',
        url: '/assets/picture_1/source-candidates/candidate_picture/accept',
        headers: { authorization: 'Bearer owner' },
        payload: pictureIntent,
      });
      expect(pictureConflict.statusCode).toBe(409);
      expect(calls.at(-1)).toMatchObject({
        owner: { namespace: 'clerk', subject: 'owner' },
        assetId: 'picture_1',
        candidateId: 'candidate_picture',
        intent: pictureIntent,
      });
      for (const invalid of [
        { ...pictureIntent, expectedSourceSetRevision: 3 },
        { ...pictureIntent, expectedSourceSetRevision: '01' },
        { ...pictureIntent, profileRevision: '2' },
        { ...pictureIntent, owner: 'another-owner' },
      ])
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/assets/picture_1/source-candidates/candidate_picture/accept',
              headers: { authorization: 'Bearer owner' },
              payload: invalid,
            })
          ).statusCode
        ).toBe(400);
      const malformed = await app.inject({
        method: 'POST',
        url: '/assets/asset_1/source-candidates',
        headers: { authorization: 'Bearer owner' },
        payload: { owner: 'attacker', operation: 'add', expectedSourceSetRevision: 0 },
      });
      expect(malformed.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  }
);
it(
  'closes the exact original stream when the browser cancels the response',
  drivingAdapterIntegrationTests,
  async () => {
    const { get } = await import('node:http');
    let closed = false,
      returned = false;
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = (async function* () {
      try {
        yield new Uint8Array([1, 2, 3, 4]);
        await stalled;
      } finally {
        returned = true;
      }
    })();
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 3003 },
      Layer.merge(
        Layer.succeed(Availability, {
          health: () => Effect.die('unused'),
          ready: () => Effect.die('unused'),
        }),
        Layer.succeed(AssetDelivery, {
          wallpaper: () => Effect.die('unused'),
          picture: () => Effect.die('unused'),
        })
      ),
      {
        sourceServices: Layer.merge(
          Layer.succeed(AuthorAuthentication, {
            verify: () => Effect.succeed({ namespace: 'clerk', subject: 'owner' }),
          }),
          Layer.succeed(Sources, {
            selectDefault: () => Effect.succeed({ kind: 'unavailable' }),
            withdraw: () => Effect.succeed({ kind: 'unavailable' }),
            policy: () => Effect.die('unused'),
            list: () => Effect.die('unused'),
            create: () => Effect.die('unused'),
            status: () => Effect.die('unused'),
            cancel: () => Effect.die('unused'),
            upload: () => Effect.die('unused'),
            deliver: () => Effect.die('unused'),
            accept: () => Effect.die('unused'),
            original: () =>
              Effect.succeed({
                kind: 'original',
                facts: {
                  model: 'sdr-png',
                  mimeType: 'image/png',
                  byteLength: 1048576,
                  digest: 'a'.repeat(64),
                  width: 512,
                  height: 512,
                },
                bytes: stream,
                close: () =>
                  Effect.sync(() => {
                    closed = true;
                    release();
                  }),
              }),
          })
        ),
      }
    );
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve, reject) => {
        const request = get(
          `${address}/assets/asset_one/sources/source_one/original`,
          (response) => {
            response.once('data', () => {
              response.destroy();
              resolve();
            });
            response.once('error', () => {});
          }
        );
        request.once('error', reject);
      });
      await expect.poll(() => closed && returned).toBe(true);
    } finally {
      release();
      await app.close();
    }
  }
);
