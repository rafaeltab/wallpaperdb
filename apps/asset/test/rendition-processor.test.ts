import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { encodingSignals, NativeWork, nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  type RenditionResizeJob,
  type SourceBytesPort,
} from '../src/capabilities/sources/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const stored = new Map<string, Buffer>();
const closedReads: string[] = [];
const stagingDirs: string[] = [];
afterEach(async () => {
  await Promise.all(stagingDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sourceBytes: SourceBytesPort = {
  put: () => Effect.die('unused'),
  prepare: () => Effect.die('unused'),
  read: (sourceId) =>
    Effect.suspend(() => {
      const body = stored.get(sourceId);
      if (!body) return Effect.fail(new SourceFailure({ operation: 'read-original', cause: null }));
      return Effect.succeed({
        bytes: (async function* () {
          yield body;
        })(),
        close: () =>
          Effect.sync(() => {
            closedReads.push(sourceId);
          }),
        closed: Effect.void,
      });
    }),
};

async function createRuntime(
  timeoutMs = 60000,
  storage: SourceBytesPort = sourceBytes,
  nativeLimits = { maxFiles: 2, maxBackgroundFiles: 1 }
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'rendition-test-staging-'));
  stagingDirs.push(stagingDir);
  const native = nativeWorkLayer(nativeLimits);
  const runtime = ManagedRuntime.make(
    Layer.merge(
      renditionProcessorLayer({ timeoutMs, stagingDir }).pipe(
        Layer.provide(Layer.merge(native, Layer.succeed(SourceBytes, storage)))
      ),
      native
    )
  );
  return { runtime, stagingDir };
}

async function makeJob(
  sourceId: string,
  body: Buffer,
  format: 'jpg' | 'png' | 'webp',
  width: number,
  height: number,
  overrides: Partial<RenditionResizeJob> = {}
): Promise<RenditionResizeJob> {
  stored.set(sourceId, body);
  const meta = await sharp(body).metadata();
  const swap = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  const mimeByFormat = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
  return {
    assetId: 'asset_native',
    sourceId,
    sourceFacts: {
      model: `sdr-${format === 'jpg' ? 'jpeg' : format}`,
      mimeType: mimeByFormat[format],
      width: swap ? (meta.height ?? 1) : (meta.width ?? 1),
      height: swap ? (meta.width ?? 1) : (meta.height ?? 1),
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      hasAlpha: meta.hasAlpha ?? false,
      orientation: meta.orientation ?? 1,
    },
    format,
    width,
    height,
    depthBits: 8,
    maxOutputBytes: 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
    ...overrides,
  };
}

async function drain(bytes: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const chunk of bytes) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function workerChildren() {
  try {
    return execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.includes('rendition-worker'))
      .map((line) => Number(line.trim().split(/\s+/)[0]));
  } catch {
    return [];
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function addPngChunk(png: Buffer, type: string, body: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  const typeAndBody = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndBody) >>> 0, 0);
  return Buffer.concat([png.subarray(0, 33), len, typeAndBody, crc, png.subarray(33)]);
}

function addPngTextChunk(png: Buffer, text: string) {
  return addPngChunk(png, 'tEXt', Buffer.from(`Comment\0${text}`));
}

describe('native proportional SDR rendition processor', drivenAdapterIntegrationTests, () => {
  it('resizes JPEG, 8-bit/16-bit PNG and WebP with exact geometry, orientation, privacy, ICC preservation and truthful facts', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // 1. Rotated JPEG (EXIF orientation 6: 640x480 stored -> 480x640 displayed) with EXIF + P3 ICC.
      const rotatedJpeg = await sharp({
        create: { width: 640, height: 480, channels: 3, background: '#336699' },
      })
        .withMetadata({
          orientation: 6,
          exif: { IFD0: { Copyright: 'Private Owner EXIF', Artist: 'Secret Artist' } },
        })
        .withIccProfile('p3')
        .jpeg()
        .toBuffer();
      const jpegJob = await makeJob('rot-jpeg', rotatedJpeg, 'jpg', 240, 320);
      const jpegResult = await runtime.runPromise(RenditionProcessor.use((p) => p.resize(jpegJob)));
      if (jpegResult.kind !== 'processed') throw new Error('Expected processed JPEG');
      const jpegBytes = await drain(jpegResult.bytes);
      await runtime.runPromise(jpegResult.closed);
      const jpegMeta = await sharp(jpegBytes).metadata();
      expect(jpegMeta.width).toBe(240);
      expect(jpegMeta.height).toBe(320);
      expect(jpegMeta.orientation).toBeUndefined();
      expect(jpegMeta.exif).toBeUndefined();
      expect(jpegMeta.icc).toBeDefined();
      expect(jpegBytes.includes('Private Owner EXIF')).toBe(false);
      expect(jpegBytes.includes('Secret Artist')).toBe(false);
      expect(jpegResult.facts).toEqual({
        width: 240,
        height: 320,
        format: 'jpg',
        mimeType: 'image/jpeg',
        byteLength: jpegBytes.length,
        digest: createHash('sha256').update(jpegBytes).digest('hex'),
        motion: 'static',
        range: 'sdr',
        gamut: 'p3',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        orientation: 1,
      });

      // 2. 16-bit Display-P3 PNG with fractional alpha + EXIF + raw tEXt chunk -> 1-px snapped target 160x90 from 320x179.
      const raw = Buffer.alloc(320 * 179 * 4, 180);
      for (let i = 0; i < 320 * 179; i++) raw[i * 4 + 3] = i % 256;
      const png16WithMeta = addPngTextChunk(
        await sharp(raw, { raw: { width: 320, height: 179, channels: 4 } })
          .toColourspace('rgb16')
          .withMetadata({ exif: { IFD0: { Copyright: 'Private PNG EXIF' } } })
          .withIccProfile('p3')
          .png()
          .toBuffer(),
        'Private PNG tEXt Secret'
      );
      const pngJob = await makeJob('p3-png16', png16WithMeta, 'png', 160, 90, { depthBits: 16 });
      const pngResult = await runtime.runPromise(RenditionProcessor.use((p) => p.resize(pngJob)));
      if (pngResult.kind !== 'processed') throw new Error('Expected processed PNG');
      const pngBytes = await drain(pngResult.bytes);
      await runtime.runPromise(pngResult.closed);
      const pngMeta = await sharp(pngBytes).metadata();
      expect(pngMeta).toMatchObject({ width: 160, height: 90, format: 'png', depth: 'ushort' });
      expect(pngMeta.exif).toBeUndefined();
      expect(pngMeta.icc).toBeDefined();
      expect(pngBytes.includes('Private PNG EXIF')).toBe(false);
      expect(pngBytes.includes('Private PNG tEXt Secret')).toBe(false);
      expect(pngResult.facts).toEqual({
        width: 160,
        height: 90,
        format: 'png',
        mimeType: 'image/png',
        byteLength: pngBytes.length,
        digest: createHash('sha256').update(pngBytes).digest('hex'),
        motion: 'static',
        range: 'sdr',
        gamut: 'p3',
        depth: { kind: 'single', bits: 16 },
        alpha: 'fractional',
        orientation: 1,
      });

      // 3. Static WebP with alpha and EXIF stripped.
      const webpWithMeta = await sharp({
        create: {
          width: 512,
          height: 512,
          channels: 4,
          background: { r: 20, g: 40, b: 60, alpha: 0.5 },
        },
      })
        .withMetadata({ exif: { IFD0: { Copyright: 'WebP Secret' } } })
        .webp()
        .toBuffer();
      const webpJob = await makeJob('alpha-webp', webpWithMeta, 'webp', 256, 256);
      const webpResult = await runtime.runPromise(RenditionProcessor.use((p) => p.resize(webpJob)));
      if (webpResult.kind !== 'processed') throw new Error('Expected processed WebP');
      const webpBytes = await drain(webpResult.bytes);
      await runtime.runPromise(webpResult.closed);
      expect(webpBytes.includes('WebP Secret')).toBe(false);
      expect(webpResult.facts).toMatchObject({
        width: 256,
        height: 256,
        format: 'webp',
        mimeType: 'image/webp',
        byteLength: webpBytes.length,
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'fractional',
        orientation: 1,
      });

      // 5. PNG carrying Display P3 cICP primaries (even alongside an sRGB fallback ICC profile)
      // preserves its cICP gamut across sharp/libvips PNG->PNG resize.
      const cicpBase = await sharp({
        create: { width: 120, height: 60, channels: 3, background: { r: 20, g: 180, b: 90 } },
      })
        .withIccProfile('srgb')
        .png()
        .toBuffer();
      const cicpPng = addPngChunk(cicpBase, 'cICP', Buffer.from([12, 13, 0, 1]));
      const cicpJob = await makeJob('png-cicp-p3', cicpPng, 'png', 60, 30);
      const cicpRes = await runtime.runPromise(RenditionProcessor.use((p) => p.resize(cicpJob)));
      expect(cicpRes.kind).toBe('processed');
      if (cicpRes.kind !== 'processed') throw new Error('expected processed');
      const cicpBytes = await drain(cicpRes.bytes);
      await runtime.runPromise(cicpRes.close());
      expect(cicpRes.facts).toMatchObject({
        width: 60,
        height: 30,
        format: 'png',
        range: 'sdr',
        gamut: 'p3',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        orientation: 1,
      });
      expect(encodingSignals('png', cicpBytes)).toMatchObject({ gamut: 'p3', hdr: false });

      // Every transient staging directory was cleaned up after streaming.
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('enforces the configurable encoded output cap and removes transient staging immediately', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const noise = Buffer.alloc(512 * 512 * 3);
      for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
      const png = await sharp(noise, { raw: { width: 512, height: 512, channels: 3 } })
        .png()
        .toBuffer();
      const job = await makeJob('oversized', png, 'png', 256, 256, { maxOutputBytes: 1024 });
      const result = await runtime.runPromise(RenditionProcessor.use((p) => p.resize(job)));
      expect(result).toEqual({ kind: 'output-limit-exceeded' });
      expect(await readdir(stagingDir)).toEqual([]);
      expect(workerChildren()).toEqual([]);

      // Digest mismatch fails cleanly and removes transient staging.
      const tampered = await makeJob('tampered', png, 'png', 256, 256, {
        sourceFacts: { ...job.sourceFacts, digest: 'f'.repeat(64) },
      });
      const failed = await runtime.runPromise(
        RenditionProcessor.use((p) => p.resize(tampered)).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ _tag: 'SourceFailure', operation: 'resize-rendition' });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('uses the shared foreground native limiter, reaps children on cancellation, timeout and shutdown, and cleans transient files', async () => {
    const noise = Buffer.alloc(2400 * 2400 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
    const largePng = await sharp(noise, { raw: { width: 2400, height: 2400, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const largeJob = await makeJob('large-png', largePng, 'png', 1800, 1800);

    // 1. Cancellation kills and reaps the child, cleans transient staging, and frees the shared native slot.
    const cancelEnv = await createRuntime(60000);
    try {
      await cancelEnv.runtime.runPromise(
        Effect.gen(function* () {
          const processor = yield* RenditionProcessor;
          const native = yield* NativeWork;
          // Hold 1 background slot so only 1 foreground slot remains.
          const bgRelease = yield* Deferred.make<void>();
          const bgStarted = yield* Deferred.make<void>();
          const bg = yield* native
            .run(
              'background',
              Deferred.succeed(bgStarted, undefined).pipe(Effect.andThen(Deferred.await(bgRelease)))
            )
            .pipe(Effect.forkDetach);
          yield* Deferred.await(bgStarted);

          const fiber = yield* processor.resize(largeJob).pipe(Effect.forkDetach);
          let children: number[] = [];
          for (let attempt = 0; attempt < 500 && children.length === 0; attempt++) {
            yield* Effect.sleep('10 millis');
            children = workerChildren();
          }
          expect(children).toHaveLength(1);
          // Second foreground task must wait while the resize holds the remaining slot.
          const queued = yield* native.run('foreground', Effect.void).pipe(Effect.forkChild);
          yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
          expect(queued.pollUnsafe()).toBeUndefined();

          yield* Fiber.interrupt(fiber);
          for (const pid of children) expect(alive(pid)).toBe(false);
          // Slot is freed immediately after reaping.
          yield* Fiber.join(queued).pipe(Effect.timeout('2 seconds'));
          yield* Deferred.succeed(bgRelease, undefined);
          yield* Fiber.join(bg);
        })
      );
      expect(await readdir(cancelEnv.stagingDir)).toEqual([]);
      expect(workerChildren()).toEqual([]);
    } finally {
      await cancelEnv.runtime.dispose();
    }

    // Stalled Source stream keeps the spawned worker alive deterministically until cancelled/timed out/shut down.
    const stalledBytes = (): { storage: SourceBytesPort; release: () => void } => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        release,
        storage: {
          ...sourceBytes,
          read: (sourceId) =>
            Effect.suspend(() => {
              const body = stored.get(sourceId);
              if (!body)
                return Effect.fail(new SourceFailure({ operation: 'read-original', cause: null }));
              return Effect.succeed({
                bytes: (async function* () {
                  yield body.subarray(0, 16);
                  await hold;
                })(),
                close: () =>
                  Effect.sync(() => {
                    release();
                  }),
                closed: Effect.void,
              });
            }),
        },
      };
    };

    // 2. Timeout kills and reaps an actually running child with typed timeout failure and cleans staging.
    const timeoutStream = stalledBytes();
    const timeoutEnv = await createRuntime(400, timeoutStream.storage);
    try {
      const pendingExit = timeoutEnv.runtime.runPromiseExit(
        RenditionProcessor.use((p) => p.resize(largeJob))
      );
      let seenChildren: number[] = [];
      for (let attempt = 0; attempt < 200 && seenChildren.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        seenChildren = workerChildren();
      }
      expect(seenChildren).toHaveLength(1);
      const exit = await pendingExit;
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error('expected timeout failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        cause: 'timeout',
      });
      for (const pid of seenChildren) expect(alive(pid)).toBe(false);
      expect(workerChildren()).toEqual([]);
      expect(await readdir(timeoutEnv.stagingDir)).toEqual([]);
    } finally {
      timeoutStream.release();
      await timeoutEnv.runtime.dispose();
    }

    // 3. Shutdown stops and reaps an in-flight native child AND cleans both active and unconsumed staging.
    const shutdownStream = stalledBytes();
    const smallJpeg = await sharp({
      create: { width: 128, height: 128, channels: 3, background: '#112233' },
    })
      .jpeg()
      .toBuffer();
    const smallJob = await makeJob('shutdown-jpg', smallJpeg, 'jpg', 64, 64);
    const shutdownStorage: SourceBytesPort = {
      ...sourceBytes,
      read: (sourceId, assetId, lifetimeMs) =>
        sourceId === smallJob.sourceId
          ? sourceBytes.read(sourceId, assetId, lifetimeMs)
          : shutdownStream.storage.read(sourceId, assetId, lifetimeMs),
    };
    const shutdownEnv = await createRuntime(60000, shutdownStorage);
    try {
      const staged = await shutdownEnv.runtime.runPromise(
        RenditionProcessor.use((p) => p.resize(smallJob))
      );
      expect(staged.kind).toBe('processed');
      expect(await readdir(shutdownEnv.stagingDir)).toHaveLength(1);

      const inflight = shutdownEnv.runtime.runPromiseExit(
        RenditionProcessor.use((p) => p.resize(largeJob))
      );
      let runningPids: number[] = [];
      for (let attempt = 0; attempt < 500 && runningPids.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        runningPids = workerChildren();
      }
      expect(runningPids).toHaveLength(1);
      // Dispose mid-flight — shutdown finalizer must kill & reap the active worker and remove all staged dirs.
      await shutdownEnv.runtime.dispose();
      for (const pid of runningPids) expect(alive(pid)).toBe(false);
      const inflightExit = await inflight;
      expect(Exit.isFailure(inflightExit)).toBe(true);
      expect(await readdir(shutdownEnv.stagingDir)).toEqual([]);
      expect(workerChildren()).toEqual([]);
    } finally {
      shutdownStream.release();
    }

    // 4. Read protection expiring while waiting for a NativeWork foreground slot rejects before reading bytes.
    let readCalls = 0;
    const trackingStorage: SourceBytesPort = {
      ...sourceBytes,
      read: (sourceId, assetId, lifetimeMs) => {
        readCalls++;
        return sourceBytes.read(sourceId, assetId, lifetimeMs);
      },
    };
    const expiredEnv = await createRuntime(60000, trackingStorage, {
      maxFiles: 1,
      maxBackgroundFiles: 1,
    });
    try {
      await expiredEnv.runtime.runPromise(
        Effect.gen(function* () {
          const native = yield* NativeWork;
          const processor = yield* RenditionProcessor;
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const blocker = yield* native
            .run(
              'foreground',
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
            )
            .pipe(Effect.forkDetach);
          yield* Deferred.await(started);

          const expiringJob = { ...smallJob, readExpiresAt: Date.now() + 40 };
          const queued = yield* processor.resize(expiringJob).pipe(Effect.forkDetach);
          yield* Effect.sleep('90 millis');
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(blocker);

          const exit = yield* Fiber.await(queued);
          expect(Exit.isFailure(exit)).toBe(true);
          if (!Exit.isFailure(exit)) throw new Error('expected read-expired');
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: 'SourceFailure',
            operation: 'deliver',
            cause: 'read-expired',
          });
        })
      );
      expect(readCalls).toBe(0);
      expect(await readdir(expiredEnv.stagingDir)).toEqual([]);
    } finally {
      await expiredEnv.runtime.dispose();
    }
  }, 60000);
});
