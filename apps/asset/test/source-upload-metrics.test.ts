import { Effect, Layer, Metric } from 'effect';
import { expect, it } from 'vitest';
import { AuthorAuthentication } from '../src/adapters/authors/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import { SourceFailure, Sources } from '../src/capabilities/sources/index.js';
import { observeSourceStorage } from '../src/adapters/telemetry/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

it(
  'records source upload request, duration, and byte-size metrics',
  drivingAdapterUnitTests,
  async () => {
    const registry = new Map();
    const baseCandidate = {
      candidateId: 'cand_1',
      sourceId: 'src_1',
      idempotencyKey: 'key_1',
      operation: 'add' as const,
      expectedSourceSetRevision: '0',
      status: 'ready' as const,
      expiresAt: '2026-10-22T01:00:00.000Z',
      orphanExpiresAt: '2026-10-22T02:00:00.000Z',
      layout: 'asset-layout-1' as const,
      facts: {
        model: 'sdr-png',
        mimeType: 'image/png',
        width: 1920,
        height: 1080,
        byteLength: 4096,
        digest: 'a'.repeat(64),
      },
    };
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 3003 },
      Layer.merge(
        Layer.succeed(Availability, {
          health: () => Effect.die('unused'),
          ready: () => Effect.die('unused'),
        }),
        Layer.succeed(AssetDelivery, { picture: () => Effect.die('unused') })
      ),
      {
        sourceServices: Layer.mergeAll(
          Layer.succeed(Metric.MetricRegistry, registry),
          Layer.succeed(AuthorAuthentication, {
            verify: () => Effect.succeed({ namespace: 'clerk', subject: 'owner' }),
          }),
          Layer.succeed(Sources, {
            selectDefault: () => Effect.die('unused'),
            withdraw: () => Effect.die('unused'),
            policy: () => Effect.die('unused'),
            list: () => Effect.die('unused'),
            create: () => Effect.succeed({ kind: 'candidate', candidate: baseCandidate }),
            status: () => Effect.die('unused'),
            cancel: () => Effect.die('unused'),
            upload: (_owner, _assetId, candidateId) =>
              candidateId === 'left'
                ? Effect.interrupt
                : candidateId === 'rejected'
                  ? Effect.succeed({ kind: 'rejected', reason: 'encoded-size-limit' })
                  : Effect.succeed({ kind: 'candidate', candidate: baseCandidate }),
            deliver: () => Effect.die('unused'),
            accept: () =>
              Effect.fail(new SourceFailure({ operation: 'accept', cause: 'storage-unavailable' })),
            original: () => Effect.die('unused'),
          })
        ),
      }
    );
    try {
      await app.inject({
        method: 'POST',
        url: '/assets/asset_1/source-candidates',
        headers: { authorization: 'Bearer owner', 'idempotency-key': 'key_1' },
        payload: { operation: 'add', expectedSourceSetRevision: '0' },
      });
      await app.inject({
        method: 'PUT',
        url: '/assets/asset_1/source-candidates/cand_1/bytes',
        headers: { authorization: 'Bearer owner', 'content-type': 'application/octet-stream' },
        payload: Buffer.from([1, 2, 3, 4]),
      });
      await app.inject({
        method: 'PUT',
        url: '/assets/asset_1/source-candidates/rejected/bytes',
        headers: { authorization: 'Bearer owner', 'content-type': 'application/octet-stream' },
        payload: Buffer.from([1, 2, 3, 4]),
      });
      await app.inject({
        method: 'PUT',
        url: '/assets/asset_1/source-candidates/left/bytes',
        headers: { authorization: 'Bearer owner', 'content-type': 'application/octet-stream' },
        payload: Buffer.from([1, 2, 3, 4]),
      });
      await app.inject({
        method: 'POST',
        url: '/assets/asset_1/source-candidates/cand_1/accept',
        headers: { authorization: 'Bearer owner' },
        payload: { operation: 'add', expectedSourceSetRevision: '0' },
      });
      const snapshots = await Effect.runPromise(
        Metric.snapshot.pipe(Effect.provideService(Metric.MetricRegistry, registry))
      );
      const count = (operation: string, status: string) => {
        const m = snapshots.find(
          (s) =>
            s.id === 'asset.source_upload.requests.total' &&
            s.attributes?.operation === operation &&
            s.attributes?.status === status
        );
        return m?.type === 'Counter' ? m.state.count : undefined;
      };
      expect(count('create_candidate', 'success')).toBe(1);
      expect(count('upload_bytes', 'success')).toBe(1);
      expect(count('upload_bytes', 'rejected')).toBe(1);
      expect(count('upload_bytes', 'cancelled')).toBe(1);
      expect(count('upload_bytes', 'error')).toBeUndefined();
      expect(count('accept', 'error')).toBe(1);
      const bytes = snapshots.find((s) => s.id === 'asset.source_upload.bytes');
      expect(bytes?.type === 'Histogram' ? bytes.state.sum : undefined).toBe(4096);
    } finally {
      await app.close();
    }
  }
);

it.each([
  ['an unreachable storage', { cause: 'unreachable' }, 'false'],
  ['bytes that are gone', { cause: 'gone', missing: true as const }, 'missing'],
  ['a full transfer budget', { cause: 'full', bound: 'capacity' as const }, 'capacity'],
  ['a shutdown', { cause: 'stopping', bound: 'shutdown' as const }, 'shutdown'],
  ['a client that left', undefined, 'cancelled'],
])(
  'records %s as its own storage outcome',
  drivingAdapterUnitTests,
  async (_name, failure, success) => {
    const operation = failure
      ? Effect.fail(new SourceFailure({ operation: 'put-candidate', ...failure }))
      : Effect.interrupt;
    const snapshots = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.exit(observeSourceStorage('put-candidate', operation));
        return yield* Metric.snapshot;
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
    );
    expect(
      snapshots
        .filter((metric) => metric.id === 'asset.source_storage.operations.total')
        .map((metric) => metric.attributes)
    ).toEqual([{ operation_name: 'put-candidate', operation_success: success }]);
  }
);
