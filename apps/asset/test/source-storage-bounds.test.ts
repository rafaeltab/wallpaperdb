import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NativeWork, nativeWorkLayer } from '../src/adapters/native/index.js';
import {
  createStagedByteBudget,
  renditionProcessorLayer,
  sourceStorageLayer,
} from '../src/adapters/sources/index.js';
import {
  initialSourcePolicies,
  MandatoryInspection,
  MaterializedBytes,
  RenditionProcessor,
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
          // Concurrent reads reserve synchronously so both cannot slip past maxStagedBytes.
          const concurrent = yield* Effect.all(
            [
              Effect.exit(materialized.read('asset_staged', rendition)),
              Effect.exit(materialized.read('asset_staged', rendition)),
            ],
            { concurrency: 'unbounded' }
          );
          const succeeded = concurrent.filter(Exit.isSuccess);
          const failed = concurrent.filter(Exit.isFailure);
          try {
            expect(succeeded).toHaveLength(1);
            expect(failed).toHaveLength(1);
            expect(JSON.stringify(failed[0])).toContain('"bound":"capacity"');
          } finally {
            for (const item of succeeded) {
              yield* item.value.close();
              yield* item.value.closed;
            }
          }
          expect(yield* Effect.promise(() => readdir(stagingDir))).toEqual([]);
        })
      );
    } finally {
      await runtime.dispose();
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  it('ends an inspection still waiting for a native slot at the configured deadline as busy', async () => {
    const s3 = tester.getS3();
    const native = nativeWorkLayer({ maxFiles: 1, maxBackgroundFiles: 1 });
    const inspectionTimeoutMs = 20000;
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        sourceStorageLayer({
          endpoint: s3.endpoints.fromHost,
          region: 'us-east-1',
          accessKeyId: s3.options.accessKey,
          secretAccessKey: s3.options.secretKey,
          bucket: 'source-bounds',
          inspectionTimeoutMs,
        }).pipe(Layer.provide(native)),
        native,
        TestClock.layer()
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
          const waiting = yield* intake
            .inspect('cand_deadline', initialSourcePolicies.wallpaper)
            .pipe(Effect.forkChild);
          yield* TestClock.adjust(inspectionTimeoutMs - 1);
          expect(waiting.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust(1);
          const timedOut = yield* Fiber.await(waiting);
          expect(Exit.isFailure(timedOut)).toBe(true);
          expect(JSON.stringify(timedOut)).toContain('"bound":"capacity"');
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          // The test clock stands still here, so the deadline cannot race the native worker.
          expect(
            yield* intake.inspect('cand_deadline', initialSourcePolicies.wallpaper)
          ).toMatchObject({ kind: 'verified' });
        })
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('enforces transferTimeoutMs on stalled object puts and materialized downloads', async () => {
    const server = createServer((_request, _response) => {
      // Intentionally stall without replying so transferTimeoutMs ends the request.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const runtime = ManagedRuntime.make(
      sourceStorageLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        bucket: 'source-bounds',
        transferTimeoutMs: 300,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    const bytes = Buffer.from('stalled-payload');
    const rendition = storedOutput({
      materializedId: 'c'.repeat(64),
      sourceId: 'src_stalled',
      sourceDigest: 'd'.repeat(64),
      bytes,
      width: 4,
      height: 4,
      format: 'png',
    });
    try {
      const putExit = await runtime.runPromiseExit(
        SourceBytes.use((storage) =>
          storage.put('cand_stalled', bytes, createHash('sha256').update(bytes).digest('hex'))
        )
      );
      expect(Exit.isFailure(putExit)).toBe(true);
      expect(JSON.stringify(putExit)).toContain('"bound":"deadline"');
      // Even with a 5-minute readLifetimeMs, materialized.read caps its download by transferTimeoutMs.
      const readExit = await runtime.runPromiseExit(
        MaterializedBytes.use((materialized) =>
          materialized.read('asset_stalled', rendition, 300000)
        )
      );
      expect(Exit.isFailure(readExit)).toBe(true);
      expect(JSON.stringify(readExit)).toContain('"bound":"deadline"');
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('releases staged bytes and removes staging when MaterializedBytes.read is interrupted mid-download', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.write(Buffer.from('partial'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const stagingDir = await mkdtemp(join(tmpdir(), 'interrupted-staging-'));
    const bytes = Buffer.from('partial-and-more-bytes');
    const budget = createStagedByteBudget(bytes.length);
    const rendition = storedOutput({
      materializedId: 'f'.repeat(64),
      sourceId: 'src_interrupt',
      sourceDigest: 'a'.repeat(64),
      bytes,
      width: 4,
      height: 4,
      format: 'png',
    });
    const runtime = ManagedRuntime.make(
      sourceStorageLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        bucket: 'source-bounds',
        stagedBudget: budget,
        transferTimeoutMs: 5000,
        stagingDir,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const materialized = yield* MaterializedBytes;
          const fiber = yield* materialized
            .read('asset_interrupt', rendition)
            .pipe(Effect.forkChild);
          yield* Effect.promise(() =>
            vi.waitFor(
              async () => {
                const entries = await readdir(stagingDir);
                const dir = entries[0];
                expect(dir).toBeDefined();
                const info = await stat(join(stagingDir, dir ?? '', 'output'));
                expect(info.size).toBeGreaterThan(0);
              },
              { timeout: 5000, interval: 10 }
            )
          );
          yield* Fiber.interrupt(fiber);
        })
      );
      expect(budget.usedBytes()).toBe(0);
      await vi.waitFor(async () => expect(await readdir(stagingDir)).toEqual([]), {
        timeout: 5000,
        interval: 10,
      });
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  it('recovers its transfer slot when open-candidate stalls past inspectionTimeoutMs', async () => {
    let stall = true;
    const server = createServer((_request, response) => {
      if (stall) return;
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const runtime = ManagedRuntime.make(
      sourceStorageLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        bucket: 'source-bounds',
        maxConcurrentTransfers: 1,
        inspectionTimeoutMs: 300,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    try {
      const stalledInspect = await runtime.runPromiseExit(
        MandatoryInspection.use((intake) =>
          intake.inspect('cand_stalled_open', initialSourcePolicies.wallpaper)
        )
      );
      expect(Exit.isFailure(stalledInspect)).toBe(true);
      // The open's own deadline and the inspection's end together; neither blames the picture.
      expect(JSON.stringify(stalledInspect)).toMatch(
        /"operation":"open-candidate".*"bound":"deadline"|"bound":"capacity"/
      );
      stall = false;
      await vi.waitFor(
        async () => {
          const after = await runtime.runPromiseExit(
            SourceBytes.use((storage) => storage.read('missing', 'asset_missing'))
          );
          expect(Exit.isFailure(after)).toBe(true);
          expect(JSON.stringify(after)).not.toContain('"bound":"capacity"');
        },
        { timeout: 5000, interval: 10 }
      );
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('shares one staged-bytes budget across source storage and rendition processing', async () => {
    const s3 = tester.getS3();
    const stagingDir = await mkdtemp(join(tmpdir(), 'shared-staging-budget-'));
    const raw = Buffer.alloc(256 * 256 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
    const photo = await sharp(raw, { raw: { width: 256, height: 256, channels: 3 } })
      .jpeg({ quality: 92 })
      .toBuffer();
    const digest = createHash('sha256').update(photo).digest('hex');
    const rendition = storedOutput({
      materializedId: 'e'.repeat(64),
      sourceId: 'src_shared_budget',
      sourceDigest: digest,
      bytes: photo,
      width: 256,
      height: 256,
      format: 'jpg',
    });
    const budget = createStagedByteBudget(photo.length + 128);
    const native = nativeWorkLayer();
    const storage = sourceStorageLayer({
      endpoint: s3.endpoints.fromHost,
      region: 'us-east-1',
      accessKeyId: s3.options.accessKey,
      secretAccessKey: s3.options.secretKey,
      bucket: 'source-bounds',
      stagedBudget: budget,
      stagingDir,
    }).pipe(Layer.provide(native));
    const runtime = ManagedRuntime.make(
      Layer.merge(
        storage,
        renditionProcessorLayer({ timeoutMs: 30000, stagedBudget: budget, stagingDir }).pipe(
          Layer.provide(Layer.merge(native, storage))
        )
      )
    );
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sourceBytes = yield* SourceBytes;
          const materialized = yield* MaterializedBytes;
          const processor = yield* RenditionProcessor;
          yield* sourceBytes.put('cand_shared_budget', photo, digest);
          const verified = yield* (yield* MandatoryInspection).inspect(
            'cand_shared_budget',
            initialSourcePolicies.wallpaper
          );
          if (verified.kind !== 'verified') throw new Error('Expected verified candidate');
          yield* sourceBytes.prepare(
            'cand_shared_budget',
            'src_shared_budget',
            'asset_shared_budget',
            verified.facts
          );
          yield* materialized.put('asset_shared_budget', rendition.materializedId, photo, digest);
          const held = yield* materialized.read('asset_shared_budget', rendition);
          const job = {
            assetId: 'asset_shared_budget',
            sourceId: 'src_shared_budget',
            sourceFacts: verified.facts,
            path: 'sdr-resize' as const,
            format: 'jpg' as const,
            mimeType: 'image/jpeg',
            width: 32,
            height: 32,
            motion: 'static' as const,
            range: 'sdr' as const,
            gamut: 'srgb' as const,
            depth: { kind: 'single' as const, bits: 8 },
            alpha: 'opaque' as const,
            gamutOperation: 'keep' as const,
            alphaOperation: { kind: 'keep' as const },
            framing: 'proportional' as const,
            contentWidth: 32,
            contentHeight: 32,
            maxOutputBytes: 64 * 1024 * 1024,
            readExpiresAt: Date.now() + 30000,
          };
          try {
            const blocked = yield* Effect.exit(processor.process(job));
            expect(Exit.isFailure(blocked)).toBe(true);
            expect(JSON.stringify(blocked)).toContain('"bound":"capacity"');
          } finally {
            yield* held.close();
            yield* held.closed;
          }
          const processed = yield* processor.process(job);
          if (processed.kind !== 'processed') throw new Error('Expected processed output');
          yield* processed.close();
          yield* processed.closed;
          expect(yield* Effect.promise(() => readdir(stagingDir))).toEqual([]);
        })
      );
    } finally {
      await runtime.dispose();
      await rm(stagingDir, { recursive: true, force: true });
    }
  });
});
