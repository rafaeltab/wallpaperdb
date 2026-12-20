import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NativeWork, nativeWorkLayer } from '../src/adapters/native/index.js';
import { sourceStorageLayer } from '../src/adapters/sources/index.js';
import {
  initialSourcePolicies,
  MandatoryInspection,
  MaterializedBytes,
  SourceBytes,
} from '../src/capabilities/sources/index.js';
import { storedOutput } from './fixtures/materialized.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('source-bounds');
beforeAll(() => tester.setup(), 60000);
afterAll(() => tester.destroy());

describe('source storage operational bounds', drivenAdapterIntegrationTests, () => {
  it('bounds simultaneous storage transfers and recovers when active streams close', async () => {
    const s3 = tester.getS3();
    const runtime = ManagedRuntime.make(
      sourceStorageLayer({
        endpoint: s3.endpoints.fromHost,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket: 'source-bounds',
        maxConcurrentTransfers: 1,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } })
      .png()
      .toBuffer();
    const digest = createHash('sha256').update(png).digest('hex');
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const storage = yield* SourceBytes;
          const intake = yield* MandatoryInspection;
          yield* storage.put('cand_transfer', png, digest);
          const verified = yield* intake.inspect('cand_transfer', initialSourcePolicies.wallpaper);
          if (verified.kind !== 'verified') throw new Error('Expected verified candidate');
          yield* storage.prepare('cand_transfer', 'src_transfer', 'asset_transfer', verified.facts);
          const open = yield* storage.read('src_transfer', 'asset_transfer');
          try {
            const rejected = yield* Effect.exit(storage.read('src_transfer', 'asset_transfer'));
            expect(Exit.isFailure(rejected)).toBe(true);
            expect(JSON.stringify(rejected)).toContain('"bound":"capacity"');
          } finally {
            yield* open.close();
            yield* open.closed;
          }
          const after = yield* storage.read('src_transfer', 'asset_transfer');
          yield* after.close();
          yield* after.closed;
        })
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('bounds staged Materialized bytes on disk until open streams close', async () => {
    const s3 = tester.getS3();
    const stagingDir = await mkdtemp(join(tmpdir(), 'source-storage-bounds-'));
    const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const rendition = storedOutput({
      materializedId: 'a'.repeat(64),
      sourceId: 'src_staged',
      sourceDigest: 'b'.repeat(64),
      bytes,
      width: 16,
      height: 16,
      format: 'png',
    });
    const runtime = ManagedRuntime.make(
      sourceStorageLayer({
        endpoint: s3.endpoints.fromHost,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket: 'source-bounds',
        maxStagedBytes: bytes.length + 1,
        stagingDir,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const materialized = yield* MaterializedBytes;
          yield* materialized.put(
            'asset_staged',
            rendition.materializedId,
            bytes,
            rendition.facts.digest
          );
          const first = yield* materialized.read('asset_staged', rendition);
          try {
            const rejected = yield* Effect.exit(materialized.read('asset_staged', rendition));
            expect(Exit.isFailure(rejected)).toBe(true);
            expect(JSON.stringify(rejected)).toContain('"bound":"capacity"');
          } finally {
            yield* first.close();
            yield* first.closed;
          }
          expect(yield* Effect.promise(() => readdir(stagingDir))).toEqual([]);
          const second = yield* materialized.read('asset_staged', rendition);
          yield* second.close();
          yield* second.closed;
          expect(yield* Effect.promise(() => readdir(stagingDir))).toEqual([]);
        })
      );
    } finally {
      await runtime.dispose();
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  it('enforces the configured mandatory inspection deadline', async () => {
    const s3 = tester.getS3();
    const native = nativeWorkLayer({ maxFiles: 1, maxBackgroundFiles: 1 });
    const runtime = ManagedRuntime.make(
      Layer.merge(
        sourceStorageLayer({
          endpoint: s3.endpoints.fromHost,
          region: 'us-east-1',
          accessKeyId: s3.options.accessKey,
          secretAccessKey: s3.options.secretKey,
          bucket: 'source-bounds',
          inspectionTimeoutMs: 400,
        }).pipe(Layer.provide(native)),
        native
      )
    );
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
      .png()
      .toBuffer();
    const digest = createHash('sha256').update(png).digest('hex');
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const storage = yield* SourceBytes;
          const intake = yield* MandatoryInspection;
          const work = yield* NativeWork;
          yield* storage.put('cand_deadline', png, digest);
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* work
            .run(
              'foreground',
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const timedOut = yield* Effect.exit(
            intake.inspect('cand_deadline', initialSourcePolicies.wallpaper)
          );
          expect(Exit.isFailure(timedOut)).toBe(true);
          expect(JSON.stringify(timedOut)).toContain('"bound":"deadline"');
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          expect(
            yield* intake.inspect('cand_deadline', initialSourcePolicies.wallpaper)
          ).toMatchObject({ kind: 'verified' });
        })
      );
    } finally {
      await runtime.dispose();
    }
  });
});
