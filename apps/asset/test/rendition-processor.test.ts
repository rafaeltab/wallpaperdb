import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSdrHq1,
  encodingSignals,
  NativeWork,
  nativeWorkLayer,
  wrapTiff16,
} from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  type MaterializedRendition,
  type RenditionProcessingJob,
  type SourceBytesPort,
} from '../src/capabilities/sources/index.js';
import { renditionProcessorContract } from './contracts/rendition-processor.js';
import { animatedWebp, pictureAnimation } from './fixtures/animation.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const stored = new Map<string, Buffer>();
const stagingDirs: string[] = [];
afterEach(async () => {
  await Promise.all(stagingDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const storedInputs = new Map<string, Uint8Array>();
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
        close: () => Effect.void,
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
        Layer.provide(
          Layer.mergeAll(
            native,
            Layer.succeed(SourceBytes, storage),
            Layer.succeed(MaterializedBytes, controlledMaterializedBytes(storedInputs))
          )
        )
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
  overrides: Partial<RenditionProcessingJob> = {}
): Promise<RenditionProcessingJob> {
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
    path: 'sdr-resize',
    format,
    mimeType: mimeByFormat[format],
    width,
    height,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: meta.hasAlpha ? 'fractional' : 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    framing: 'proportional',
    contentWidth: width,
    contentHeight: height,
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
      const jpegResult = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(jpegJob))
      );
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
      const pngJob = await makeJob('p3-png16', png16WithMeta, 'png', 160, 90, {
        depth: { kind: 'single', bits: 16 },
      });
      const pngResult = await runtime.runPromise(RenditionProcessor.use((p) => p.process(pngJob)));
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
      const webpResult = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(webpJob))
      );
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

      // 5. PNG carrying Display P3 cICP primaries after >256 KiB of preceding metadata (even
      // alongside an sRGB fallback ICC profile) strips text metadata and preserves cICP gamut.
      const cicpBase = await sharp({
        create: { width: 120, height: 60, channels: 3, background: { r: 20, g: 180, b: 90 } },
      })
        .withIccProfile('srgb')
        .png()
        .toBuffer();
      const largePrefixText = Buffer.concat([
        Buffer.from('Comment\0'),
        Buffer.alloc(300_000, 0x58),
      ]);
      const cicpPng = addPngChunk(
        addPngChunk(cicpBase, 'cICP', Buffer.from([12, 13, 0, 1])),
        'tEXt',
        largePrefixText
      );
      const cicpJob = await makeJob('png-cicp-p3', cicpPng, 'png', 60, 30);
      const cicpRes = await runtime.runPromise(RenditionProcessor.use((p) => p.process(cicpJob)));
      expect(cicpRes.kind).toBe('processed');
      if (cicpRes.kind !== 'processed') throw new Error('expected processed');
      const cicpBytes = await drain(cicpRes.bytes);
      await runtime.runPromise(cicpRes.close());
      expect(cicpBytes.includes('XXXXXXXX')).toBe(false);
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
      const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(job)));
      expect(result).toEqual({ kind: 'output-limit-exceeded' });
      expect(await readdir(stagingDir)).toEqual([]);
      expect(workerChildren()).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('marks a Source libvips cannot decode as a persistent processing failure', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const png = await sharp(
        Buffer.alloc(256 * 256 * 3, 7).map((_, i) => (i * 31) % 251),
        {
          raw: { width: 256, height: 256, channels: 3 },
        }
      )
        .png()
        .toBuffer();
      const baseJob = await makeJob('truncated', png, 'png', 64, 64);
      // The header still parses, so only decoding the pixel data fails.
      const truncated = png.subarray(0, Math.floor(png.length / 2));
      stored.set('truncated', truncated);
      const job = {
        ...baseJob,
        sourceFacts: {
          ...baseJob.sourceFacts,
          byteLength: truncated.length,
          digest: createHash('sha256').update(truncated).digest('hex'),
        },
      };
      const failed = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(job)).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        persistent: true,
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects a Source digest mismatch and removes transient staging', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const png = await sharp({
        create: { width: 64, height: 64, channels: 3, background: '#112233' },
      })
        .png()
        .toBuffer();
      const baseJob = await makeJob('tampered', png, 'png', 32, 32);
      const tampered = {
        ...baseJob,
        sourceFacts: { ...baseJob.sourceFacts, digest: 'f'.repeat(64) },
      };
      const failed = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(tampered)).pipe(Effect.flip)
      );
      // Bytes that differ from their facts fail the same way on every retry.
      expect(failed).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        persistent: true,
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  // Stalled Source stream keeps the spawned worker alive deterministically until cancelled/timed out/shut down.
  const makeStalledBytes = (): { storage: SourceBytesPort; release: () => void } => {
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

  const makeSmallJob = async (sourceId: string) => {
    const smallJpeg = await sharp({
      create: { width: 128, height: 128, channels: 3, background: '#112233' },
    })
      .jpeg()
      .toBuffer();
    return makeJob(sourceId, smallJpeg, 'jpg', 64, 64);
  };

  it('uses the shared foreground native limiter, kills and reaps children on cancellation, and cleans staging', async () => {
    const cancelStream = makeStalledBytes();
    const job = await makeSmallJob('cancel-jpg');
    const cancelEnv = await createRuntime(60000, cancelStream.storage);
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

          const fiber = yield* processor.process(job).pipe(Effect.forkDetach);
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
      cancelStream.release();
      await cancelEnv.runtime.dispose();
    }
  }, 30000);

  it('kills and reaps a running native child on timeout with typed failure and cleans staging', async () => {
    const timeoutStream = makeStalledBytes();
    const job = await makeSmallJob('timeout-jpg');
    const timeoutEnv = await createRuntime(400, timeoutStream.storage);
    try {
      const pendingExit = timeoutEnv.runtime.runPromiseExit(
        RenditionProcessor.use((p) => p.process(job))
      );
      const seenChildren = await vi.waitFor(
        () => {
          const children = workerChildren();
          expect(children.length).toBeGreaterThan(0);
          return children;
        },
        { timeout: 2000, interval: 10 }
      );
      expect(seenChildren).toHaveLength(1);
      const exit = await pendingExit;
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error('expected timeout failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        cause: 'timeout',
        bound: 'deadline',
      });
      // A deadline says nothing about the bytes.
      expect(Cause.squash(exit.cause)).not.toHaveProperty('persistent');
      for (const pid of seenChildren) expect(alive(pid)).toBe(false);
      expect(workerChildren()).toEqual([]);
      expect(await readdir(timeoutEnv.stagingDir)).toEqual([]);
    } finally {
      timeoutStream.release();
      await timeoutEnv.runtime.dispose();
    }
  }, 30000);

  it('stops and reaps in-flight native children on shutdown and cleans active and unconsumed staging', async () => {
    const shutdownStream = makeStalledBytes();
    const smallJob = await makeSmallJob('shutdown-small');
    const inflightJob = await makeSmallJob('shutdown-inflight');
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
        RenditionProcessor.use((p) => p.process(smallJob))
      );
      expect(staged.kind).toBe('processed');
      expect(await readdir(shutdownEnv.stagingDir)).toHaveLength(1);

      const inflight = shutdownEnv.runtime.runPromiseExit(
        RenditionProcessor.use((p) => p.process(inflightJob))
      );
      const runningPids = await vi.waitFor(
        () => {
          const children = workerChildren();
          expect(children.length).toBeGreaterThan(0);
          return children;
        },
        { timeout: 5000, interval: 10 }
      );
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
  }, 30000);

  it('attributes a native child killed by shutdown to the shutdown rather than its input', async () => {
    const stalled = makeStalledBytes();
    const job = await makeSmallJob('shutdown-attributed');
    const env = await createRuntime(60000, stalled.storage);
    try {
      // A caller fiber outside the runtime is not interrupted by its disposal.
      const processor = await env.runtime.runPromise(RenditionProcessor);
      const pending = Effect.runPromiseExit(processor.process(job));
      const running = await vi.waitFor(
        () => {
          const children = workerChildren();
          expect(children.length).toBeGreaterThan(0);
          return children;
        },
        { timeout: 5000, interval: 10 }
      );
      expect(running).toHaveLength(1);
      await env.runtime.dispose();
      // The killed child no longer consumes its held input; ending it lets the job settle.
      stalled.release();
      const exit = await pending;
      if (!Exit.isFailure(exit)) throw new Error('Expected shutdown failure');
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: 'SourceFailure', bound: 'shutdown' });
      expect(Cause.squash(exit.cause)).not.toHaveProperty('persistent');
      expect(workerChildren()).toEqual([]);
    } finally {
      stalled.release();
    }
  }, 30000);

  it('rechecks shutdown after storage.read resolves so no native child spawns post-dispose', async () => {
    const job = await makeSmallJob('shutdown-read');
    let readStarted!: () => void;
    const onReadStarted = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let releaseRead!: () => void;
    const waitRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let closedRead = false;
    const delayingStorage: SourceBytesPort = {
      ...sourceBytes,
      read: (sourceId) =>
        Effect.promise(async () => {
          readStarted();
          await waitRead;
          const body = stored.get(sourceId);
          if (!body) throw new Error('missing fixture');
          return {
            bytes: (async function* () {
              yield body;
            })(),
            close: () =>
              Effect.sync(() => {
                closedRead = true;
              }),
            closed: Effect.void,
          };
        }),
    };
    const env = await createRuntime(60000, delayingStorage);
    try {
      const processor = await env.runtime.runPromise(RenditionProcessor);
      const pending = Effect.runPromiseExit(processor.process(job));
      await onReadStarted;
      await env.runtime.dispose();
      releaseRead();
      const exit = await pending;
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error('expected shutting-down failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        cause: 'shutting-down',
        bound: 'shutdown',
      });
      expect(closedRead).toBe(true);
      expect(workerChildren()).toEqual([]);
      expect(await readdir(env.stagingDir)).toEqual([]);
    } finally {
      releaseRead();
    }
  }, 30000);

  it('rejects read protection that expired while waiting for a NativeWork foreground slot without reading bytes', async () => {
    const smallJob = await makeSmallJob('expired-slot');
    let readCalls = 0;
    const trackingStorage: SourceBytesPort = {
      ...sourceBytes,
      read: (sourceId, assetId, lifetimeMs) => {
        readCalls++;
        return sourceBytes.read(sourceId, assetId, lifetimeMs);
      },
    };
    const clocks = ManagedRuntime.make(TestClock.layer());
    const now = 1_000_000;
    const clock = await clocks.runPromise(TestClock.setTime(now).pipe(Effect.andThen(Clock.Clock)));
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

          const expiringJob = { ...smallJob, readExpiresAt: now + 40 };
          const queued = yield* processor
            .process(expiringJob)
            .pipe(Effect.provideService(Clock.Clock, clock), Effect.forkDetach);
          yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
          yield* Effect.promise(() => clocks.runPromise(TestClock.setTime(now + 100)));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(blocker);

          const exit = yield* Fiber.await(queued);
          expect(Exit.isFailure(exit)).toBe(true);
          if (!Exit.isFailure(exit)) throw new Error('expected read-expired');
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: 'SourceFailure',
            operation: 'deliver',
            cause: 'read-expired',
            bound: 'deadline',
          });
        })
      );
      expect(readCalls).toBe(0);
      expect(await readdir(expiredEnv.stagingDir)).toEqual([]);
    } finally {
      await expiredEnv.runtime.dispose();
      await clocks.dispose();
    }
  }, 30000);

  it('rejects unqualified processing paths before staging or opening Source bytes', async () => {
    let readCalls = 0;
    const { runtime, stagingDir } = await createRuntime(60000, {
      ...sourceBytes,
      read: (sourceId, assetId, lifetimeMs) => {
        readCalls++;
        return sourceBytes.read(sourceId, assetId, lifetimeMs);
      },
    });
    try {
      const jpg = await sharp({
        create: { width: 320, height: 180, channels: 3, background: '#112233' },
      })
        .jpeg()
        .toBuffer();
      const unsupported = await makeJob('unqualified', jpg, 'jpg', 160, 90, {
        path: 'hdr-to-sdr',
      });
      const err = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(unsupported)).pipe(Effect.flip)
      );
      expect(err).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'unsupported-path',
        cause: 'hdr-to-sdr',
        persistent: true,
      });
      expect(readCalls).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('crops cover outputs around the center and strips private metadata', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // cover centered crop: 300x200 with top 40px red, middle 120px green, bottom 40px blue -> cover 150x60 yields all green.
      const bandedRaw = Buffer.alloc(300 * 200 * 3);
      for (let y = 0; y < 200; y++) {
        const [r, g, b] =
          y < 40
            ? ([220, 20, 20] as const)
            : y < 160
              ? ([20, 200, 40] as const)
              : ([20, 40, 220] as const);
        for (let x = 0; x < 300; x++) {
          const i = (y * 300 + x) * 3;
          bandedRaw[i] = r;
          bandedRaw[i + 1] = g;
          bandedRaw[i + 2] = b;
        }
      }
      const bandedPng = await sharp(bandedRaw, { raw: { width: 300, height: 200, channels: 3 } })
        .withMetadata({ exif: { IFD0: { Copyright: 'Cover EXIF Secret' } } })
        .png()
        .toBuffer();
      const coverJob = await makeJob('cover-png', bandedPng, 'png', 150, 60, {
        framing: 'cover',
        contentWidth: 150,
        contentHeight: 60,
      });
      const coverRes = await runtime.runPromise(RenditionProcessor.use((p) => p.process(coverJob)));
      if (coverRes.kind !== 'processed') throw new Error('Expected processed cover PNG');
      const coverBytes = await drain(coverRes.bytes);
      await runtime.runPromise(coverRes.closed);
      expect(coverBytes.includes('Cover EXIF Secret')).toBe(false);
      const coverRaw = await sharp(coverBytes).raw().toBuffer({ resolveWithObject: true });
      expect(coverRaw.info).toMatchObject({ width: 150, height: 60, channels: 3 });
      // Top row, middle row, bottom row must all be green (top/bottom red/blue bands cropped away symmetrically).
      for (const y of [2, 30, 57]) {
        const idx = (y * 150 + 75) * 3;
        expect(coverRaw.data[idx]).toBeLessThan(40);
        expect(coverRaw.data[idx + 1]).toBeGreaterThan(180);
        expect(coverRaw.data[idx + 2]).toBeLessThan(60);
      }

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('stretches fill outputs across the full frame', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // fill explicit stretch: 200x100 with a red left quarter -> fill 100x100 keeps the red band (a centered cover crop would drop it).
      const splitRaw = Buffer.alloc(200 * 100 * 3);
      for (let y = 0; y < 100; y++) {
        for (let x = 0; x < 200; x++) {
          const i = (y * 200 + x) * 3;
          splitRaw[i] = x < 50 ? 220 : 20;
          splitRaw[i + 1] = 20;
          splitRaw[i + 2] = x < 50 ? 20 : 220;
        }
      }
      const splitPng = await sharp(splitRaw, { raw: { width: 200, height: 100, channels: 3 } })
        .png()
        .toBuffer();
      const fillJob = await makeJob('fill-png', splitPng, 'png', 100, 100, {
        framing: 'fill',
        contentWidth: 100,
        contentHeight: 100,
      });
      const fillRes = await runtime.runPromise(RenditionProcessor.use((p) => p.process(fillJob)));
      if (fillRes.kind !== 'processed') throw new Error('Expected processed fill PNG');
      const fillBytes = await drain(fillRes.bytes);
      await runtime.runPromise(fillRes.closed);
      const fillRaw = await sharp(fillBytes).raw().toBuffer({ resolveWithObject: true });
      expect(fillRaw.info).toMatchObject({ width: 100, height: 100, channels: 3 });
      expect(fillRaw.data[(50 * 100 + 10) * 3]).toBeGreaterThan(180);
      expect(fillRaw.data[(50 * 100 + 10) * 3 + 2]).toBeLessThan(60);
      for (const x of [40, 75]) {
        expect(fillRaw.data[(50 * 100 + x) * 3]).toBeLessThan(60);
        expect(fillRaw.data[(50 * 100 + x) * 3 + 2]).toBeGreaterThan(180);
      }

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('keeps Source alpha inside default black contain padding', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // contain with default opaque black padding on fractional-alpha PNG preserves Source alpha.
      const alphaPng = await sharp({
        create: {
          width: 400,
          height: 200,
          channels: 4,
          background: { r: 30, g: 200, b: 60, alpha: 0.5 },
        },
      })
        .png()
        .toBuffer();
      const blackContainJob = await makeJob('contain-alpha-black', alphaPng, 'png', 200, 160, {
        framing: 'contain',
        contentWidth: 200,
        contentHeight: 100,
        padding: '#000000',
        alpha: 'fractional',
      });
      const blackContainRes = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(blackContainJob))
      );
      if (blackContainRes.kind !== 'processed') throw new Error('Expected black-padded PNG');
      const blackBytes = await drain(blackContainRes.bytes);
      await runtime.runPromise(blackContainRes.closed);
      expect(blackContainRes.facts).toMatchObject({
        width: 200,
        height: 160,
        alpha: 'fractional',
        orientation: 1,
      });
      const blackRaw = await sharp(blackBytes).raw().toBuffer({ resolveWithObject: true });
      expect(blackRaw.info).toMatchObject({ width: 200, height: 160, channels: 4 });
      // Top/bottom padding is opaque black; centered content retains fractional alpha (~128).
      expect([...blackRaw.data.subarray((5 * 200 + 100) * 4, (5 * 200 + 100) * 4 + 4)]).toEqual([
        0, 0, 0, 255,
      ]);
      expect([...blackRaw.data.subarray((155 * 200 + 100) * 4, (155 * 200 + 100) * 4 + 4)]).toEqual(
        [0, 0, 0, 255]
      );
      const centerPx = [...blackRaw.data.subarray((80 * 200 + 100) * 4, (80 * 200 + 100) * 4 + 4)];
      expect(Math.abs((centerPx[0] ?? 0) - 30)).toBeLessThanOrEqual(1);
      expect(Math.abs((centerPx[1] ?? 0) - 200)).toBeLessThanOrEqual(1);
      expect(Math.abs((centerPx[2] ?? 0) - 60)).toBeLessThanOrEqual(1);
      expect(centerPx[3]).toBe(128);

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('converts explicit sRGB contain padding into the Display-P3 output encoding', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // contain with explicit sRGB red (#ff0000) on Display-P3 PNG converts padding into Display-P3 gamut.
      const p3Png = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 20, g: 40, b: 80 } },
      })
        .withIccProfile('p3')
        .png()
        .toBuffer();
      const p3ContainJob = await makeJob('contain-p3-red', p3Png, 'png', 200, 160, {
        framing: 'contain',
        contentWidth: 200,
        contentHeight: 100,
        padding: '#ff0000',
        gamut: 'p3',
      });
      const p3Res = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(p3ContainJob))
      );
      if (p3Res.kind !== 'processed') throw new Error('Expected P3 padded PNG');
      const p3Bytes = await drain(p3Res.bytes);
      await runtime.runPromise(p3Res.closed);
      expect(p3Res.facts).toMatchObject({ width: 200, height: 160, gamut: 'p3', alpha: 'opaque' });
      const p3Raw = await sharp(p3Bytes)
        .keepIccProfile()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const p3Border = [...p3Raw.data.subarray((5 * 200 + 100) * 3, (5 * 200 + 100) * 3 + 3)];
      // Encoded Display-P3 pixels for sRGB #ff0000 are ~(234, 51, 35), distinct from raw P3 (255, 0, 0).
      expect(p3Border[0]).toBeGreaterThanOrEqual(232);
      expect(p3Border[0]).toBeLessThanOrEqual(236);
      expect(p3Border[1]).toBeGreaterThanOrEqual(49);
      expect(p3Border[1]).toBeLessThanOrEqual(53);
      expect(p3Border[2]).toBeGreaterThanOrEqual(33);
      expect(p3Border[2]).toBeLessThanOrEqual(37);
      // Color-managing the preserved P3 ICC back to sRGB recovers sRGB red ~(255, 0, 0).
      const p3AsSrgb = await sharp(p3Bytes).raw().toBuffer();
      const srgbBorder = [...p3AsSrgb.subarray((5 * 200 + 100) * 3, (5 * 200 + 100) * 3 + 3)];
      expect(srgbBorder[0]).toBeGreaterThanOrEqual(253);
      expect(srgbBorder[1]).toBeLessThanOrEqual(3);
      expect(srgbBorder[2]).toBeLessThanOrEqual(3);

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('promotes a grayscale Source to RGB for chromatic contain padding', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // contain with explicit sRGB color on grayscale 8-bit PNG promotes cleanly to RGB.
      const grayPng = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 128, g: 128, b: 128 } },
      })
        .toColourspace('b-w')
        .png()
        .toBuffer();
      const grayContainJob = await makeJob('contain-gray-red', grayPng, 'png', 200, 160, {
        framing: 'contain',
        contentWidth: 200,
        contentHeight: 100,
        padding: '#ff0000',
      });
      const grayRes = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(grayContainJob))
      );
      if (grayRes.kind !== 'processed') throw new Error('Expected grayscale->RGB padded PNG');
      const grayBytes = await drain(grayRes.bytes);
      await runtime.runPromise(grayRes.closed);
      const grayRaw = await sharp(grayBytes).raw().toBuffer({ resolveWithObject: true });
      expect([...grayRaw.data.subarray((5 * 200 + 100) * 3, (5 * 200 + 100) * 3 + 3)]).toEqual([
        255, 0, 0,
      ]);

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('adds binary alpha for transparent contain padding on opaque PNG and WebP', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // contain with transparent padding on opaque PNG and opaque WebP introduces binary alpha.
      const opaquePng = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 40, g: 90, b: 180 } },
      })
        .png()
        .toBuffer();
      const transPngJob = await makeJob('contain-opaque-trans-png', opaquePng, 'png', 200, 160, {
        framing: 'contain',
        contentWidth: 200,
        contentHeight: 100,
        padding: 'transparent',
        alpha: 'binary',
      });
      const transPngRes = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(transPngJob))
      );
      if (transPngRes.kind !== 'processed') throw new Error('Expected transparent-padded PNG');
      const transPngBytes = await drain(transPngRes.bytes);
      await runtime.runPromise(transPngRes.closed);
      expect(transPngRes.facts).toMatchObject({ width: 200, height: 160, alpha: 'binary' });
      const transPngRaw = await sharp(transPngBytes).raw().toBuffer({ resolveWithObject: true });
      expect(transPngRaw.data[(5 * 200 + 100) * 4 + 3]).toBe(0);
      expect(transPngRaw.data[(80 * 200 + 100) * 4 + 3]).toBe(255);

      const opaqueWebp = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 40, g: 90, b: 180 } },
      })
        .webp()
        .toBuffer();
      const transWebpJob = await makeJob(
        'contain-opaque-trans-webp',
        opaqueWebp,
        'webp',
        200,
        160,
        {
          framing: 'contain',
          contentWidth: 200,
          contentHeight: 100,
          padding: 'transparent',
          alpha: 'binary',
        }
      );
      const transWebpRes = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(transWebpJob))
      );
      if (transWebpRes.kind !== 'processed') throw new Error('Expected transparent-padded WebP');
      const transWebpBytes = await drain(transWebpRes.bytes);
      await runtime.runPromise(transWebpRes.closed);
      expect(transWebpRes.facts).toMatchObject({ width: 200, height: 160, alpha: 'binary' });
      const transWebpRaw = await sharp(transWebpBytes).raw().toBuffer({ resolveWithObject: true });
      expect(transWebpRaw.data[(5 * 200 + 100) * 4 + 3]).toBe(0);
      expect(transWebpRaw.data[(80 * 200 + 100) * 4 + 3]).toBe(255);

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('keeps 16-bit depth, P3 profile and binary alpha for transparent 16-bit contain padding', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // 16-bit Display-P3 PNG opaque + transparent padding preserves exact 16-bit depth, P3 ICC, and binary alpha (65535 vs 0).
      const png16 = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 60, g: 120, b: 180 } },
      })
        .withIccProfile('p3')
        .toColourspace('rgb16')
        .png()
        .toBuffer();
      const png16Job = await makeJob('contain-16bit-trans', png16, 'png', 200, 160, {
        framing: 'contain',
        contentWidth: 200,
        contentHeight: 100,
        padding: 'transparent',
        gamut: 'p3',
        depth: { kind: 'single', bits: 16 },
        alpha: 'binary',
      });
      const png16Res = await runtime.runPromise(RenditionProcessor.use((p) => p.process(png16Job)));
      if (png16Res.kind !== 'processed') throw new Error('Expected 16-bit transparent-padded PNG');
      const png16Bytes = await drain(png16Res.bytes);
      await runtime.runPromise(png16Res.closed);
      expect(png16Res.facts).toMatchObject({
        width: 200,
        height: 160,
        gamut: 'p3',
        depth: { kind: 'single', bits: 16 },
        alpha: 'binary',
      });
      const encodedP3 = async (png: Buffer) => {
        const raw = await sharp(png)
          .keepIccProfile()
          .toColourspace('rgb16')
          .raw({ depth: 'ushort' })
          .toBuffer({ resolveWithObject: true });
        return {
          channels: raw.info.channels,
          u16: new Uint16Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength / 2),
        };
      };
      const source16 = await encodedP3(png16);
      const output16 = await encodedP3(png16Bytes);
      expect(output16.channels).toBe(4);
      expect(output16.u16[(5 * 200 + 100) * 4 + 3]).toBe(0);
      expect(output16.u16[(80 * 200 + 100) * 4 + 3]).toBe(65535);
      const sourceCenter = [
        ...source16.u16.subarray((100 * 400 + 200) * 3, (100 * 400 + 200) * 3 + 3),
      ];
      const outputCenter = [
        ...output16.u16.subarray((80 * 200 + 100) * 4, (80 * 200 + 100) * 4 + 3),
      ];
      for (const [channel, value] of outputCenter.entries())
        expect(Math.abs(value - (sourceCenter[channel] ?? -1))).toBeLessThanOrEqual(1);

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('keeps 16-bit depth, fractional alpha and exact color for opaque 16-bit contain padding', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      // 16-bit fractional-alpha PNG with opaque #ff8040 padding preserves 16-bit depth, alpha, and exact padding color.
      const png16Alpha = await sharp({
        create: {
          width: 400,
          height: 200,
          channels: 4,
          background: { r: 40, g: 180, b: 90, alpha: 0.5 },
        },
      })
        .toColourspace('rgb16')
        .png()
        .toBuffer();
      const png16ColorJob = await makeJob('contain-16bit-color', png16Alpha, 'png', 200, 160, {
        framing: 'contain',
        contentWidth: 200,
        contentHeight: 100,
        padding: '#ff8040',
        depth: { kind: 'single', bits: 16 },
        alpha: 'fractional',
      });
      const png16ColorRes = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(png16ColorJob))
      );
      if (png16ColorRes.kind !== 'processed') throw new Error('Expected 16-bit color-padded PNG');
      const png16ColorBytes = await drain(png16ColorRes.bytes);
      await runtime.runPromise(png16ColorRes.closed);
      expect(png16ColorRes.facts).toMatchObject({
        width: 200,
        height: 160,
        depth: { kind: 'single', bits: 16 },
        alpha: 'fractional',
      });
      const png16ColorRaw = await sharp(png16ColorBytes)
        .toColourspace('rgb16')
        .raw({ depth: 'ushort' })
        .toBuffer();
      const u16c = new Uint16Array(
        png16ColorRaw.buffer,
        png16ColorRaw.byteOffset,
        png16ColorRaw.byteLength / 2
      );
      expect([...u16c.subarray((5 * 200 + 100) * 4, (5 * 200 + 100) * 4 + 4)]).toEqual([
        65535, 32896, 16448, 65535,
      ]);
      expect(u16c[(80 * 200 + 100) * 4 + 3]).toBeGreaterThan(20000);
      expect(u16c[(80 * 200 + 100) * 4 + 3]).toBeLessThan(45000);

      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it.each([
    { padding: '#000000', alpha: 'opaque', channels: 1, space: 'grey16', border: [0] },
    { padding: 'transparent', alpha: 'binary', channels: 2, space: 'grey16', border: [0, 0] },
    { padding: '#ff0000', alpha: 'opaque', channels: 3, space: 'rgb16', border: [65535, 0, 0] },
  ] as const)(
    'pads a 16-bit grayscale Source with $padding contain padding as $space',
    async ({ padding, alpha, channels, space, border }) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const grey16 = await sharp({
          create: { width: 400, height: 200, channels: 3, background: { r: 128, g: 128, b: 128 } },
        })
          .toColourspace('grey16')
          .png()
          .toBuffer();
        const job = await makeJob(`contain-grey16-${channels}`, grey16, 'png', 200, 160, {
          framing: 'contain',
          contentWidth: 200,
          contentHeight: 100,
          padding,
          depth: { kind: 'single', bits: 16 },
          alpha,
        });
        const res = await runtime.runPromise(RenditionProcessor.use((p) => p.process(job)));
        if (res.kind !== 'processed') throw new Error('Expected 16-bit grayscale contain PNG');
        const bytes = await drain(res.bytes);
        await runtime.runPromise(res.closed);
        expect(res.facts).toMatchObject({
          width: 200,
          height: 160,
          depth: { kind: 'single', bits: 16 },
          alpha,
        });
        expect(await sharp(bytes).metadata()).toMatchObject({ channels, space, depth: 'ushort' });
        const raw = await sharp(bytes).toColourspace(space).raw({ depth: 'ushort' }).toBuffer();
        const u16 = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
        expect([...u16.subarray((5 * 200 + 100) * channels, (5 * 200 + 101) * channels)]).toEqual(
          border
        );
        const center = (80 * 200 + 100) * channels;
        expect(Math.abs((u16[center] ?? 0) - 128 * 257)).toBeLessThanOrEqual(257);
        if (channels === 2) expect(u16[center + 1]).toBe(65535);
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    },
    30000
  );
});

const mimeTypes = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
} as const;

function conversion(
  format: keyof typeof mimeTypes,
  overrides: Partial<RenditionProcessingJob> = {}
): Partial<RenditionProcessingJob> {
  return { path: 'convert', format, mimeType: mimeTypes[format], ...overrides };
}

/** Encoded samples without color management, so tests see the output encoding itself. */
async function encodedPixel(bytes: Buffer, x: number, y: number) {
  const { data, info } = await sharp(bytes)
    .keepIccProfile()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const offset = (y * info.width + x) * info.channels;
  return [...data.subarray(offset, offset + info.channels)];
}

function expectNear(actual: readonly number[], expected: readonly number[], tolerance: number) {
  expect(actual).toHaveLength(expected.length);
  for (const [index, value] of expected.entries())
    expect(Math.abs((actual[index] ?? Number.NaN) - value)).toBeLessThanOrEqual(tolerance);
}

describe('native static SDR conversions', drivenAdapterIntegrationTests, () => {
  async function convert(
    runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
    job: RenditionProcessingJob
  ) {
    const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(job)));
    if (result.kind !== 'processed') throw new Error('Expected processed conversion');
    const bytes = await drain(result.bytes);
    await runtime.runPromise(result.closed);
    expect(result.facts).toMatchObject({
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
      orientation: 1,
      motion: 'static',
      range: 'sdr',
    });
    return { facts: result.facts, bytes };
  }

  it.each([
    ['png', 'png', 'p3', 'keep'],
    ['webp', 'webp', 'p3', 'keep'],
    ['avif', 'heif', 'p3', 'keep'],
    ['gif', 'gif', 'srgb', 'convert'],
  ] as const)(
    'converts a rotated Display-P3 JPEG with private metadata to %s with truthful facts',
    async (format, sharpFormat, gamut, gamutOperation) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const jpeg = await sharp({
          create: { width: 640, height: 480, channels: 3, background: '#c08040' },
        })
          .withMetadata({
            orientation: 6,
            exif: { IFD0: { Copyright: 'Private Owner EXIF', Artist: 'Secret Artist' } },
          })
          .withIccProfile('p3')
          .jpeg({ quality: 95 })
          .toBuffer();
        const job = await makeJob(
          `rotated-${format}`,
          jpeg,
          'jpg',
          240,
          320,
          conversion(format, { gamut, gamutOperation })
        );
        const { facts, bytes } = await convert(runtime, job);
        expect(facts).toMatchObject({
          width: 240,
          height: 320,
          format,
          mimeType: mimeTypes[format],
          gamut,
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
        });
        const meta = await sharp(bytes).metadata();
        expect(meta).toMatchObject({ format: sharpFormat, width: 240, height: 320 });
        expect(meta.orientation ?? 1).toBe(1);
        expect(meta.exif).toBeUndefined();
        expect(meta.xmp).toBeUndefined();
        expect(bytes.includes('Private Owner EXIF')).toBe(false);
        expect(bytes.includes('Secret Artist')).toBe(false);
        expect(Boolean(meta.icc)).toBe(format !== 'gif');
        // Kept Display-P3 encodes the Source samples; GIF converts them into sRGB.
        const sample = await encodedPixel(bytes, 120, 160);
        expectNear(sample.slice(0, 3), gamut === 'p3' ? [183, 131, 74] : [192, 128, 62], 8);
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    },
    60000
  );

  it('converts sRGB into Display-P3 and Display-P3 into sRGB through the output profile', async () => {
    const { runtime } = await createRuntime();
    try {
      const srgb = await sharp({
        create: { width: 64, height: 32, channels: 3, background: '#ff0000' },
      })
        .png()
        .toBuffer();
      const widened = await convert(
        runtime,
        await makeJob('to-p3', srgb, 'png', 32, 16, {
          path: 'convert',
          gamut: 'p3',
          gamutOperation: 'convert',
        })
      );
      expect(widened.facts).toMatchObject({ format: 'png', gamut: 'p3' });
      expectNear(await encodedPixel(widened.bytes, 16, 8), [234, 51, 34], 2);

      const p3 = await sharp({
        create: { width: 64, height: 32, channels: 3, background: '#c08040' },
      })
        .withIccProfile('p3')
        .png()
        .toBuffer();
      const narrowed = await convert(
        runtime,
        await makeJob(
          'to-srgb',
          p3,
          'png',
          32,
          16,
          conversion('jpg', { gamut: 'srgb', gamutOperation: 'convert' })
        )
      );
      expect(narrowed.facts).toMatchObject({ format: 'jpg', gamut: 'srgb' });
      expectNear(await encodedPixel(narrowed.bytes, 16, 8), [192, 128, 64], 3);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('encodes explicit 16-bit PNG from 8 bits and quantizes 16-bit PNG to 8-bit WebP and PNG', async () => {
    const { runtime } = await createRuntime();
    try {
      const eight = await sharp({
        create: { width: 64, height: 32, channels: 3, background: '#336699' },
      })
        .png()
        .toBuffer();
      const widened = await convert(
        runtime,
        await makeJob('to-16', eight, 'png', 32, 16, {
          path: 'convert',
          depth: { kind: 'single', bits: 16 },
        })
      );
      expect(widened.facts.depth).toEqual({ kind: 'single', bits: 16 });
      expect((await sharp(widened.bytes).metadata()).depth).toBe('ushort');

      const sixteen = await sharp(eight).toColourspace('rgb16').png().toBuffer();
      for (const format of ['webp', 'png'] as const) {
        const quantized = await convert(
          runtime,
          await makeJob(`from-16-${format}`, sixteen, 'png', 32, 16, conversion(format))
        );
        expect(quantized.facts).toMatchObject({ format, depth: { kind: 'single', bits: 8 } });
        expect((await sharp(quantized.bytes).metadata()).depth).toBe('uchar');
        expectNear((await encodedPixel(quantized.bytes, 16, 8)).slice(0, 3), [51, 102, 153], 3);
      }
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('narrows a profiled 16-bit PNG to 8 bits without shifting its samples', async () => {
    const { runtime } = await createRuntime();
    try {
      const expected = [149, 32, 10];
      const tagged = await sharp(
        Buffer.from(Array.from({ length: 64 * 32 }, () => expected).flat()),
        {
          raw: { width: 64, height: 32, channels: 3 },
        }
      )
        .withIccProfile('srgb')
        .png()
        .toBuffer();
      const sixteen = await sharp(tagged).keepIccProfile().toColourspace('rgb16').png().toBuffer();
      for (const format of ['webp', 'jpg', 'avif', 'gif', 'png'] as const) {
        const narrowed = await convert(
          runtime,
          await makeJob(`profiled-16-${format}`, sixteen, 'png', 32, 16, conversion(format))
        );
        expect(narrowed.facts).toMatchObject({ format, depth: { kind: 'single', bits: 8 } });
        expectNear((await encodedPixel(narrowed.bytes, 16, 8)).slice(0, 3), expected, 3);
      }
      const padded = await convert(
        runtime,
        await makeJob('profiled-16-contain', sixteen, 'png', 64, 32, {
          path: 'convert',
          framing: 'contain',
          contentWidth: 32,
          contentHeight: 16,
          padding: '#ff0000',
        })
      );
      expect(padded.facts).toMatchObject({ depth: { kind: 'single', bits: 8 } });
      expectNear((await encodedPixel(padded.bytes, 2, 16)).slice(0, 3), [255, 0, 0], 2);
      expectNear((await encodedPixel(padded.bytes, 32, 16)).slice(0, 3), expected, 3);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  const filled = (values: readonly number[], pixels = 16 * 8) =>
    Uint16Array.from(Array.from({ length: pixels }, () => values).flat());
  const grey16Png = (values: readonly number[]) =>
    sharp(wrapTiff16(16, 8, values.length as 1 | 2, filled(values)))
      .toColourspace('grey16')
      .png()
      .toBuffer();

  it('rounds 16-bit samples to the nearest 8-bit value', async () => {
    const { runtime } = await createRuntime();
    try {
      const rgb16 = await sharp(wrapTiff16(16, 8, 3, filled([1000, 30000, 32896])))
        .toColourspace('rgb16')
        .png()
        .toBuffer();
      const rounded = await convert(
        runtime,
        await makeJob('round-16', rgb16, 'png', 16, 8, conversion('png'))
      );
      expect(await encodedPixel(rounded.bytes, 8, 4)).toEqual([4, 117, 128]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('keeps unprofiled grey Sources grey, with alpha, at 8 and 16 bits', async () => {
    const { runtime } = await createRuntime();
    try {
      const grey8 = await sharp({
        create: { width: 16, height: 8, channels: 3, background: '#757575' },
      })
        .toColourspace('b-w')
        .png()
        .toBuffer();
      for (const format of ['jpg', 'png'] as const) {
        const kept = await convert(
          runtime,
          await makeJob(`grey-8-${format}`, grey8, 'png', 8, 4, conversion(format))
        );
        expect(await sharp(kept.bytes).metadata()).toMatchObject({ space: 'b-w', channels: 1 });
      }
      const grey = await convert(
        runtime,
        await makeJob('grey-16', await grey16Png([30000]), 'png', 16, 8, conversion('png'))
      );
      expect(await sharp(grey.bytes).metadata()).toMatchObject({ space: 'b-w', channels: 1 });
      expect((await encodedPixel(grey.bytes, 8, 4))[0]).toBe(117);
      const translucent = await convert(
        runtime,
        await makeJob('grey-alpha-16', await grey16Png([30000, 40000]), 'png', 16, 8, {
          ...conversion('png'),
          alpha: 'fractional',
        })
      );
      expect(await sharp(translucent.bytes).metadata()).toMatchObject({
        space: 'b-w',
        channels: 2,
      });
      const { data } = await sharp(translucent.bytes).raw().toBuffer({ resolveWithObject: true });
      expect(data[(4 * 16 + 8) * 4 + 3]).toBe(156);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('widens 8-bit samples, padding and alpha to 16-bit PNG exactly', async () => {
    const { runtime } = await createRuntime();
    try {
      const opaque = await sharp({
        create: { width: 64, height: 32, channels: 3, background: '#757575' },
      })
        .png()
        .toBuffer();
      const at16 = async (bytes: Buffer, x: number, y: number) => {
        const { data, info } = await sharp(bytes)
          .toColourspace('rgb16')
          .raw({ depth: 'ushort' })
          .toBuffer({ resolveWithObject: true });
        const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
        const offset = (y * info.width + x) * info.channels;
        return [...samples.subarray(offset, offset + info.channels)];
      };
      const greyAt16 = async (bytes: Buffer, x: number, y: number) => {
        const { data, info } = await sharp(bytes)
          .toColourspace('grey16')
          .raw({ depth: 'ushort' })
          .toBuffer({ resolveWithObject: true });
        const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
        const offset = (y * info.width + x) * info.channels;
        return [...samples.subarray(offset, offset + info.channels)];
      };
      const widened = await convert(
        runtime,
        await makeJob('widen-plain', opaque, 'png', 64, 32, {
          ...conversion('png'),
          depth: { kind: 'single', bits: 16 },
        })
      );
      expect(await at16(widened.bytes, 32, 16)).toEqual([30069, 30069, 30069]);
      const translucentGrey = await sharp(
        Buffer.from(Array.from({ length: 64 * 32 }, () => [117, 153]).flat()),
        { raw: { width: 64, height: 32, channels: 2 } }
      )
        .toColourspace('b-w')
        .png()
        .toBuffer();
      for (const [name, overrides, content, border] of [
        ['keep', { alpha: 'fractional' }, [30069, 39321], undefined],
        [
          'composite',
          { alpha: 'opaque', alphaOperation: { kind: 'composite', color: '#ffffff' } },
          [44255],
          undefined,
        ],
        [
          'transparent',
          {
            alpha: 'fractional',
            framing: 'contain',
            contentWidth: 32,
            contentHeight: 16,
            padding: 'transparent',
          },
          [30069, 39321],
          [0, 0],
        ],
      ] as const) {
        const grey = await convert(
          runtime,
          await makeJob(`widen-grey-${name}`, translucentGrey, 'png', 64, 32, {
            ...conversion('png'),
            depth: { kind: 'single', bits: 16 },
            ...overrides,
          })
        );
        // Contain resizes the translucent content, which may round its premultiplied grey.
        expectNear(await greyAt16(grey.bytes, 32, 16), content, name === 'transparent' ? 257 : 0);
        if (border) expect(await greyAt16(grey.bytes, 4, 16)).toEqual(border);
      }
      for (const [padding, alpha, border] of [
        ['#ffffff', 'opaque', [65535, 65535, 65535]],
        ['transparent', 'binary', [0, 0, 0, 0]],
      ] as const) {
        const padded = await convert(
          runtime,
          await makeJob(`widen-${padding}`, opaque, 'png', 64, 32, {
            ...conversion('png'),
            depth: { kind: 'single', bits: 16 },
            alpha,
            framing: 'contain',
            contentWidth: 32,
            contentHeight: 16,
            padding,
          })
        );
        expect(padded.facts).toMatchObject({ alpha, depth: { kind: 'single', bits: 16 } });
        const content = [30069, 30069, 30069, ...(alpha === 'binary' ? [65535] : [])];
        expect(await at16(padded.bytes, 32, 16)).toEqual(content);
        expect(await at16(padded.bytes, 4, 16)).toEqual(border);
      }
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('turns an oriented 16-bit PNG upright exactly once', async () => {
    const { runtime } = await createRuntime();
    try {
      // The left half becomes the top half once orientation 6 turns the image upright.
      const halves = new Uint16Array(32 * 16 * 3);
      for (let i = 0; i < 32 * 16; i++)
        halves.set(i % 32 < 16 ? [38400, 8224, 2570] : [2570, 8224, 38400], i * 3);
      // withMetadata would color-manage the 16-bit samples, so orientation goes in by hand.
      const orientation6 = Buffer.from(
        '4d4d002a000000080001011200030000000100060000000000000000',
        'hex'
      );
      const rotated16 = addPngChunk(
        await sharp(wrapTiff16(32, 16, 3, halves))
          .toColourspace('rgb16')
          .png()
          .toBuffer(),
        'eXIf',
        orientation6
      );
      expect(await sharp(rotated16).metadata()).toMatchObject({ depth: 'ushort', orientation: 6 });
      const upright = await convert(
        runtime,
        await makeJob('rotated-16', rotated16, 'png', 8, 16, conversion('png'))
      );
      expect(upright.facts).toMatchObject({ width: 8, height: 16, orientation: 1 });
      expectNear(await encodedPixel(upright.bytes, 6, 2), [149, 32, 10], 3);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('drops alpha for JPEG while keeping the underlying color channels at native size and when resizing', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const raw = Buffer.alloc(64 * 64 * 4);
      for (let i = 0; i < 64 * 64; i++) raw.set([200, 100, 50, i % 64 < 32 ? 0 : 128], i * 4);
      const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 4 } })
        .png()
        .toBuffer();
      for (const size of [64, 32]) {
        const { facts, bytes } = await convert(
          runtime,
          await makeJob(
            `drop-${size}`,
            png,
            'png',
            size,
            size,
            conversion('jpg', { alpha: 'opaque', alphaOperation: { kind: 'drop' } })
          )
        );
        expect(facts).toMatchObject({ format: 'jpg', alpha: 'opaque' });
        expectNear(await encodedPixel(bytes, size / 8, size / 2), [200, 100, 50], 4);
        expectNear(await encodedPixel(bytes, size - 2, size / 2), [200, 100, 50], 4);
      }
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it.each([8, 16] as const)(
    'thresholds %i-bit alpha at 50 percent for GIF',
    async (bits) => {
      const { runtime } = await createRuntime();
      try {
        const below = bits === 8 ? 127 : 32767;
        const pixels = new Uint16Array(64 * 32 * 4);
        for (let i = 0; i < 64 * 32; i++)
          pixels.set([200 * 257, 100 * 257, 50 * 257, i % 64 < 32 ? below : below + 1], i * 4);
        const eightBit = Buffer.from(
          Array.from(pixels, (value, i) => (i % 4 === 3 ? value : value / 257))
        );
        const fixture =
          bits === 8
            ? sharp(eightBit, { raw: { width: 64, height: 32, channels: 4 } })
            : sharp(wrapTiff16(64, 32, 4, pixels)).toColourspace('rgb16');
        const source = await fixture.png().toBuffer();
        expect((await sharp(source).metadata()).depth).toBe(bits === 8 ? 'uchar' : 'ushort');
        const { facts, bytes } = await convert(
          runtime,
          await makeJob(
            `gif-${bits}`,
            source,
            'png',
            64,
            32,
            conversion('gif', {
              alpha: 'binary',
              alphaOperation: { kind: 'threshold' },
            })
          )
        );
        expect(facts).toMatchObject({ format: 'gif', alpha: 'binary', gamut: 'srgb' });
        expect((await encodedPixel(bytes, 10, 16))[3]).toBe(0);
        const opaque = await encodedPixel(bytes, 50, 16);
        expect(opaque[3]).toBe(255);
        expectNear(opaque.slice(0, 3), [200, 100, 50], 6);
      } finally {
        await runtime.dispose();
      }
    },
    30000
  );

  it('composites 8-bit and 16-bit Source alpha over an opaque color in the output encoding', async () => {
    const { runtime } = await createRuntime();
    try {
      const raw = Buffer.alloc(64 * 32 * 4);
      for (let i = 0; i < 64 * 32; i++)
        raw.set(i % 64 < 32 ? [10, 20, 30, 0] : [255, 0, 0, 128], i * 4);
      const eight = await sharp(raw, { raw: { width: 64, height: 32, channels: 4 } })
        .png()
        .toBuffer();
      const composite = { kind: 'composite', color: '#ffffff' } as const;
      const webp = await convert(
        runtime,
        await makeJob(
          'composite-8',
          eight,
          'png',
          64,
          32,
          conversion('webp', { alpha: 'opaque', alphaOperation: composite })
        )
      );
      expect(webp.facts).toMatchObject({ format: 'webp', alpha: 'opaque' });
      expectNear(await encodedPixel(webp.bytes, 10, 16), [255, 255, 255], 3);
      expectNear(await encodedPixel(webp.bytes, 50, 16), [255, 127, 127], 4);

      const sixteen = await sharp(eight).toColourspace('rgb16').png().toBuffer();
      const png16 = await convert(
        runtime,
        await makeJob('composite-16', sixteen, 'png', 64, 32, {
          path: 'convert',
          depth: { kind: 'single', bits: 16 },
          alpha: 'opaque',
          alphaOperation: composite,
        })
      );
      expect(png16.facts).toMatchObject({ alpha: 'opaque', depth: { kind: 'single', bits: 16 } });
      const samples = await sharp(png16.bytes)
        .toColourspace('rgb16')
        .raw({ depth: 'ushort' })
        .toBuffer();
      const u16 = new Uint16Array(samples.buffer, samples.byteOffset, samples.byteLength / 2);
      expect([...u16.subarray((16 * 64 + 10) * 3, (16 * 64 + 10) * 3 + 3)]).toEqual([
        65535, 65535, 65535,
      ]);

      const p3 = await sharp(Buffer.alloc(32 * 16 * 4), {
        raw: { width: 32, height: 16, channels: 4 },
      })
        .withIccProfile('p3')
        .png()
        .toBuffer();
      const p3Red = await convert(
        runtime,
        await makeJob('composite-p3', p3, 'png', 32, 16, {
          path: 'convert',
          gamut: 'p3',
          alpha: 'opaque',
          alphaOperation: { kind: 'composite', color: '#ff0000' },
        })
      );
      expect(p3Red.facts).toMatchObject({ gamut: 'p3', alpha: 'opaque' });
      expectNear(await encodedPixel(p3Red.bytes, 16, 8), [234, 51, 34], 2);

      // A composite color under gamut conversion lands in the output gamut, not the Source's.
      const narrowed = await convert(
        runtime,
        await makeJob('composite-p3-srgb', p3, 'png', 32, 16, {
          path: 'convert',
          gamut: 'srgb',
          gamutOperation: 'convert',
          alpha: 'opaque',
          alphaOperation: { kind: 'composite', color: '#ff8800' },
        })
      );
      expect(narrowed.facts).toMatchObject({ gamut: 'srgb', alpha: 'opaque' });
      expectNear(await encodedPixel(narrowed.bytes, 16, 8), [255, 136, 0], 2);
      const widened = await convert(
        runtime,
        await makeJob('composite-srgb-p3', eight, 'png', 64, 32, {
          path: 'convert',
          gamut: 'p3',
          gamutOperation: 'convert',
          alpha: 'opaque',
          alphaOperation: { kind: 'composite', color: '#ff0000' },
        })
      );
      expect(widened.facts).toMatchObject({ gamut: 'p3', alpha: 'opaque' });
      expectNear(await encodedPixel(widened.bytes, 10, 16), [234, 51, 34], 2);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('promotes a grayscale Source to RGB for a chromatic composite', async () => {
    const { runtime } = await createRuntime();
    try {
      const grey = await sharp(Buffer.alloc(32 * 16 * 2), {
        raw: { width: 32, height: 16, channels: 2 },
      })
        .toColourspace('b-w')
        .png()
        .toBuffer();
      expect((await sharp(grey).metadata()).channels).toBe(2);
      const { facts, bytes } = await convert(
        runtime,
        await makeJob(
          'composite-grey',
          grey,
          'png',
          32,
          16,
          conversion('jpg', {
            alpha: 'opaque',
            alphaOperation: { kind: 'composite', color: '#ff8800' },
          })
        )
      );
      expect(facts).toMatchObject({ format: 'jpg', alpha: 'opaque' });
      expectNear(await encodedPixel(bytes, 16, 8), [255, 136, 0], 6);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  const pixels = (rgb: readonly number[]) =>
    sharp(Buffer.from(Array.from({ length: 32 * 16 }, () => rgb).flat()), {
      raw: { width: 32, height: 16, channels: 3 },
    });
  const sample = [149, 32, 10] as const;
  const srgbCicp = Buffer.from([1, 13, 0, 1]);
  /** Stored samples with an embedded ICC profile and an admitted sRGB cICP declaration. */
  const declaredSrgb = async (profile: Buffer) =>
    addPngChunk(
      addPngChunk(
        await pixels(sample).png().toBuffer(),
        'iCCP',
        Buffer.concat([Buffer.from('icc\0\0', 'latin1'), deflateSync(profile)])
      ),
      'cICP',
      srgbCicp
    );
  const builtInProfile = async (gamut: 'srgb' | 'p3') => {
    const { icc } = await sharp(
      await pixels(sample).withIccProfile(gamut).png().toBuffer()
    ).metadata();
    if (!icc) throw new Error('Missing profile');
    return icc;
  };
  /** The built-in sRGB profile with its tone curves replaced by a linear one. */
  const linearSrgbProfile = async () => {
    const profile = Buffer.from(await builtInProfile('srgb'));
    for (let tag = 0; tag < profile.readUInt32BE(128); tag++) {
      const entry = 132 + tag * 12;
      if (!/^[rgb]TRC$/.test(profile.toString('ascii', entry, entry + 4))) continue;
      const offset = profile.readUInt32BE(entry + 4);
      profile.write('curv', offset, 'ascii');
      profile.writeUInt32BE(0, offset + 4);
      profile.writeUInt32BE(1, offset + 8);
      profile.writeUInt16BE(0x0100, offset + 12);
    }
    return profile;
  };
  /** Samples after color management to sRGB, as a viewer shows them. */
  const shownPixel = async (bytes: Buffer) => {
    const data = await sharp(bytes).toColourspace('srgb').raw().toBuffer();
    return [...data.subarray((4 * 16 + 8) * 3, (4 * 16 + 8) * 3 + 3)];
  };

  const iccChunk = (profile: Buffer) =>
    Buffer.concat([Buffer.from('icc\0\0', 'latin1'), deflateSync(profile)]);
  /** Stored samples at 8-bit scale without color management, and the embedded profile. */
  const storedAt = async (bytes: Buffer, x: number, y: number) => {
    const image = sharp(bytes, { ignoreIcc: true });
    const { depth, icc } = await sharp(bytes).metadata();
    const sixteen = depth === 'ushort';
    const { data, info } = await (sixteen
      ? image.toColourspace('rgb16')
      : image.toColourspace('srgb')
    )
      .raw({ depth: sixteen ? 'ushort' : 'uchar' })
      .toBuffer({ resolveWithObject: true });
    const samples = sixteen
      ? [...new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)].map((v) => v / 257)
      : [...data];
    const offset = (y * info.width + x) * info.channels;
    return { samples: samples.slice(offset, offset + 3), icc };
  };

  it('keeps the samples and profile of grey and 16-bit Sources padded with chromatic color', async () => {
    const { runtime } = await createRuntime();
    try {
      const grey8 = await sharp({
        create: { width: 64, height: 32, channels: 3, background: '#757575' },
      })
        .toColourspace('b-w')
        .png()
        .toBuffer();
      const grey16 = await sharp(grey8).toColourspace('grey16').png().toBuffer();
      const rgb8 = await sharp(grey8).toColourspace('srgb').png().toBuffer();
      const rgb16 = await sharp(grey8).toColourspace('rgb16').png().toBuffer();
      const linear = await linearSrgbProfile();
      const p3 = await builtInProfile('p3');
      // Grey beside an RGB profile, which libvips drops from grey saves and color-manages when
      // turning grey into RGB; a linear tone curve makes any color management visible.
      for (const [name, source, profile, gamut, red] of [
        ['grey-linear-8', grey8, linear, 'srgb', [255, 0, 0]],
        ['grey-linear-16', grey16, linear, 'srgb', [255, 0, 0]],
        ['grey-p3-8', grey8, p3, 'p3', [234, 51, 35]],
        ['grey-p3-16', grey16, p3, 'p3', [234, 51, 35]],
        ['rgb-linear-8', rgb8, linear, 'srgb', [255, 0, 0]],
        ['rgb-linear-16', rgb16, linear, 'srgb', [255, 0, 0]],
      ] as const) {
        const tagged = addPngChunk(source, 'iCCP', iccChunk(profile));
        for (const [format, bits] of [
          ['png', 8],
          ['png', 16],
          ['jpg', 8],
        ] as const) {
          const padded = await convert(
            runtime,
            await makeJob(`${name}-${format}-${bits}`, tagged, 'png', 64, 32, {
              ...conversion(format),
              gamut,
              depth: { kind: 'single', bits },
              framing: 'contain',
              contentWidth: 32,
              contentHeight: 16,
              padding: '#ff0000',
            })
          );
          expect(padded.facts).toMatchObject({ gamut, depth: { kind: 'single', bits } });
          const content = await storedAt(padded.bytes, 32, 16);
          expect(content.icc?.equals(profile)).toBe(true);
          expectNear(content.samples, [117, 117, 117], 2);
          expectNear((await storedAt(padded.bytes, 4, 16)).samples, red, 3);
        }
      }
    } finally {
      await runtime.dispose();
    }
  }, 60000);

  it('replaces the profile beside an sRGB cICP when a padded grey Source leaves PNG', async () => {
    const { runtime } = await createRuntime();
    try {
      const grey8 = await sharp({
        create: { width: 64, height: 32, channels: 3, background: '#757575' },
      })
        .toColourspace('b-w')
        .png()
        .toBuffer();
      const linear = await linearSrgbProfile();
      const srgb = await builtInProfile('srgb');
      const declared = addPngChunk(addPngChunk(grey8, 'iCCP', iccChunk(linear)), 'cICP', srgbCicp);
      const leaving = await convert(
        runtime,
        await makeJob('grey-cicp-jpg', declared, 'png', 64, 32, {
          ...conversion('jpg'),
          framing: 'contain',
          contentWidth: 32,
          contentHeight: 16,
          padding: '#ff0000',
        })
      );
      const content = await storedAt(leaving.bytes, 32, 16);
      expect(content.icc?.equals(srgb)).toBe(true);
      expectNear(content.samples, [117, 117, 117], 2);
      expectNear((await storedAt(leaving.bytes, 4, 16)).samples, [255, 0, 0], 3);
    } finally {
      await runtime.dispose();
    }
  }, 60000);

  it('keeps sRGB samples declared by cICP over a Display-P3 or linear profile when leaving PNG', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      for (const [name, profile] of [
        ['p3', await builtInProfile('p3')],
        ['linear', await linearSrgbProfile()],
      ] as const) {
        const source = await declaredSrgb(profile);
        const kept = await convert(
          runtime,
          await makeJob(`cicp-${name}-webp`, source, 'png', 16, 8, conversion('webp'))
        );
        expect(kept.facts).toMatchObject({ format: 'webp', gamut: 'srgb' });
        expectNear(await shownPixel(kept.bytes), [...sample], 3);
      }
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('keeps PNG orientation when replacing the profile beside a cICP declaration', async () => {
    const { runtime } = await createRuntime();
    try {
      // The left half becomes the top half once orientation 6 turns the image upright.
      const halves = Buffer.alloc(32 * 16 * 3);
      for (let i = 0; i < 32 * 16; i++) halves.set(i % 32 < 16 ? sample : [10, 32, 149], i * 3);
      const rotated = addPngChunk(
        await sharp(halves, { raw: { width: 32, height: 16, channels: 3 } })
          .withIccProfile('p3')
          .withMetadata({ orientation: 6 })
          .png()
          .toBuffer(),
        'cICP',
        srgbCicp
      );
      expect((await sharp(rotated).metadata()).orientation).toBe(6);
      const upright = await convert(
        runtime,
        await makeJob('cicp-rotated', rotated, 'png', 8, 16, conversion('webp'))
      );
      expect(upright.facts).toMatchObject({ width: 8, height: 16, orientation: 1 });
      expectNear(await encodedPixel(upright.bytes, 6, 2), await encodedPixel(rotated, 2, 8), 3);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('converts sRGB samples declared by cICP over a Display-P3 profile into Display-P3', async () => {
    const { runtime } = await createRuntime();
    try {
      const widened = await convert(
        runtime,
        await makeJob(
          'cicp-p3-convert',
          await declaredSrgb(await builtInProfile('p3')),
          'png',
          16,
          8,
          conversion('png', { gamut: 'p3', gamutOperation: 'convert' })
        )
      );
      expect(widened.facts).toMatchObject({ format: 'png', gamut: 'p3' });
      const expected = await encodedPixel(
        await pixels(sample).withIccProfile('p3').png().toBuffer(),
        8,
        4
      );
      expectNear(await encodedPixel(widened.bytes, 8, 4), expected, 2);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('rejects cICP declarations other than full-range sRGB when leaving PNG', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      for (const [name, declaration, gamut] of [
        ['p3', [12, 13, 0, 1], 'p3'],
        ['rec2020', [9, 13, 0, 1], 'rec2020'],
      ] as const) {
        const declared = addPngChunk(
          await pixels([128, 128, 128]).png().toBuffer(),
          'cICP',
          Buffer.from(declaration)
        );
        const job = await makeJob(
          `cicp-${name}-webp`,
          declared,
          'png',
          16,
          8,
          conversion('webp', { gamut })
        );
        const failed = await runtime.runPromise(
          RenditionProcessor.use((p) => p.process(job)).pipe(Effect.flip)
        );
        // The worker refuses this Source on every retry.
        expect(failed).toMatchObject({
          _tag: 'SourceFailure',
          operation: 'resize-rendition',
          persistent: true,
        });
      }
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);

  it('rejects gamut conversion of 16-bit Source samples the 8-bit working space would distort', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const sixteen = await sharp({
        create: { width: 32, height: 16, channels: 3, background: '#c08040' },
      })
        .withIccProfile('p3')
        .toColourspace('rgb16')
        .png()
        .toBuffer();
      const job = await makeJob(
        'convert-16',
        sixteen,
        'png',
        16,
        8,
        conversion('png', { gamut: 'srgb', gamutOperation: 'convert' })
      );
      const exit = await runtime.runPromiseExit(RenditionProcessor.use((p) => p.process(job)));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 30000);
});

renditionProcessorContract(drivenAdapterIntegrationTests, async () => {
  const { runtime } = await createRuntime(60000);
  const jpg = await sharp({
    create: { width: 320, height: 180, channels: 3, background: '#112233' },
  })
    .jpeg()
    .toBuffer();
  const sampleJob = await makeJob('contract-jpg', jpg, 'jpg', 160, 90);
  const animation = await animatedWebp(64, 48, 3, [
    { fill: { r: 255, g: 0, b: 0, alpha: 1 }, delayMs: 100 },
    { fill: { r: 0, g: 255, b: 0, alpha: 1 }, delayMs: 40 },
    { fill: { r: 0, g: 0, b: 255, alpha: 1 }, delayMs: 60 },
  ]);
  const animationJob = await makeJob('contract-animation', animation, 'webp', 64, 48);
  const port = await runtime.runPromise(RenditionProcessor);
  return {
    port,
    sampleSource: {
      sourceId: sampleJob.sourceId,
      layout: 'asset-layout-1',
      facts: sampleJob.sourceFacts,
    },
    sampleSupplementary: {
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
    },
    sampleAnimation: {
      sourceId: animationJob.sourceId,
      layout: 'asset-layout-1',
      facts: {
        ...animationJob.sourceFacts,
        model: 'animated-sdr-webp',
        animation: { frames: 3, loop: 3, delaysMs: [100, 40, 60] },
      },
    },
    close: () => runtime.dispose(),
  };
});

describe('native animation and static extraction', drivenAdapterIntegrationTests, () => {
  const red = { r: 255, g: 0, b: 0, alpha: 1 };
  const halfGreen = { r: 0, g: 255, b: 0, alpha: 0.5 };
  const clear = { r: 0, g: 0, b: 255, alpha: 0 };
  const timing = { frames: 3, loop: 3, delaysMs: [100, 40, 60] };
  /** An opaque red canvas, a half-transparent green square blended over it, then a replaced
   * fully transparent corner: composition decides every displayed frame. */
  const composed = () =>
    animatedWebp(64, 48, 3, [
      { fill: red, delayMs: 100 },
      { fill: halfGreen, delayMs: 40, rect: { x: 16, y: 16, width: 16, height: 16 } },
      { fill: clear, delayMs: 60, rect: { x: 0, y: 0, width: 8, height: 8 }, replace: true },
    ]);

  async function animatedJob(
    sourceId: string,
    body: Buffer,
    width: number,
    height: number,
    overrides: Partial<RenditionProcessingJob> = {}
  ) {
    const meta = await sharp(body, { animated: true }).metadata();
    const job = await makeJob(sourceId, body, 'webp', width, height, {
      motion: 'animated',
      alpha: 'binary',
      ...overrides,
    });
    return {
      ...job,
      sourceFacts: {
        ...job.sourceFacts,
        model: 'animated-sdr-webp',
        animation: { frames: meta.pages ?? 1, loop: meta.loop ?? 0, delaysMs: meta.delay ?? [] },
      },
    };
  }

  async function processed(
    runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
    job: RenditionProcessingJob
  ) {
    const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(job)));
    if (result.kind !== 'processed') throw new Error('Expected processed animation');
    const bytes = await drain(result.bytes);
    await runtime.runPromise(result.closed);
    expect(result.facts).toMatchObject({
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
      width: job.width,
      height: job.height,
      format: job.format,
      motion: job.motion,
      range: 'sdr',
      orientation: 1,
    });
    return { facts: result.facts, bytes };
  }

  /** Displayed RGBA samples of every frame, without color management. */
  async function frames(bytes: Buffer) {
    const { data, info } = await sharp(bytes, { animated: true })
      .keepIccProfile()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const meta = await sharp(bytes, { animated: true }).metadata();
    const pageHeight = meta.pageHeight ?? info.height;
    return (frame: number, x: number, y: number) => {
      const offset = ((frame * pageHeight + y) * info.width + x) * 4;
      return [...data.subarray(offset, offset + 4)];
    };
  }

  it('resizes an animation in WebP keeping composed frames, timing, loop count and alpha', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const { facts, bytes } = await processed(
        runtime,
        await animatedJob('resize-animation', await composed(), 32, 24)
      );
      expect(facts).toMatchObject({ animation: timing, gamut: 'srgb' });
      expect(facts.alpha).not.toBe('opaque');
      const meta = await sharp(bytes, { animated: true }).metadata();
      expect(meta).toMatchObject({ format: 'webp', pages: 3, pageHeight: 24, loop: 3 });
      expect(meta.delay).toEqual([100, 40, 60]);
      const pixel = await frames(bytes);
      expectNear(pixel(0, 12, 12), [255, 0, 0, 255], 12);
      expectNear(pixel(1, 12, 12), [127, 128, 0, 255], 12);
      expectNear(pixel(1, 2, 2), [255, 0, 0, 255], 12);
      expect(pixel(2, 0, 0)[3]).toBe(0);
      expectNear(pixel(2, 12, 12), [127, 128, 0, 255], 12);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('converts an animation to GIF with the same delays, play count and thresholded alpha', async () => {
    const { runtime } = await createRuntime();
    try {
      const job = await animatedJob('gif-animation', await composed(), 64, 48, {
        ...conversion('gif'),
        alphaOperation: { kind: 'threshold' },
      });
      const { facts, bytes } = await processed(runtime, job);
      expect(facts).toMatchObject({ animation: timing, alpha: 'binary', gamut: 'srgb' });
      const meta = await sharp(bytes, { animated: true }).metadata();
      expect(meta).toMatchObject({ format: 'gif', pages: 3, loop: 3 });
      expect(meta.delay).toEqual([100, 40, 60]);
      // Three plays are the first and two repetitions.
      const netscape = bytes.indexOf('NETSCAPE2.0');
      expect(bytes.readUInt16LE(netscape + 13)).toBe(2);
      const pixel = await frames(bytes);
      expectNear(pixel(0, 40, 40), [255, 0, 0, 255], 8);
      expectNear(pixel(1, 20, 20), [127, 128, 0, 255], 8);
      expect(pixel(2, 2, 2)[3]).toBe(0);
      expectNear(pixel(2, 20, 20), [127, 128, 0, 255], 8);
    } finally {
      await runtime.dispose();
    }
  });

  it('pads and crops every frame of an animation', async () => {
    const { runtime } = await createRuntime();
    try {
      const contained = await processed(
        runtime,
        await animatedJob('contain-animation', await composed(), 32, 32, {
          framing: 'contain',
          contentWidth: 32,
          contentHeight: 24,
          padding: 'transparent',
        })
      );
      expect(contained.facts.animation).toEqual(timing);
      const padded = await frames(contained.bytes);
      for (const frame of [0, 1, 2]) {
        expect(padded(frame, 16, 1)[3]).toBe(0);
        expect(padded(frame, 16, 30)[3]).toBe(0);
      }
      expectNear(padded(1, 12, 16), [127, 128, 0, 255], 12);
      expect(padded(2, 0, 4)[3]).toBe(0);

      const covered = await processed(
        runtime,
        await animatedJob('cover-animation', await composed(), 24, 24, { framing: 'cover' })
      );
      expect(covered.facts.animation).toEqual(timing);
      const cropped = await frames(covered.bytes);
      expectNear(cropped(0, 8, 12), [255, 0, 0, 255], 12);
      expectNear(cropped(1, 8, 12), [127, 128, 0, 255], 12);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports a still when every encoded frame merges, leaving no timeline to verify', async () => {
    const { runtime } = await createRuntime();
    try {
      const identical = await animatedWebp(64, 48, 0, [
        { fill: red, delayMs: 100 },
        { fill: red, delayMs: 50, rect: { x: 8, y: 8, width: 16, height: 16 } },
      ]);
      // Only the left corner moves, so a centred cover crop keeps identical frames.
      const corner = await animatedWebp(96, 48, 0, [
        { fill: red, delayMs: 100 },
        { fill: clear, delayMs: 50, rect: { x: 0, y: 0, width: 8, height: 8 }, replace: true },
      ]);
      for (const job of [
        await animatedJob('identical-gif', identical, 64, 48, {
          ...conversion('gif'),
          alphaOperation: { kind: 'threshold' },
          alpha: 'opaque',
        }),
        await animatedJob('identical-webp', identical, 32, 24, { alpha: 'opaque' }),
        await animatedJob('cover-identical', corner, 24, 24, { framing: 'cover', alpha: 'opaque' }),
      ]) {
        const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(job)));
        if (result.kind !== 'processed') throw new Error('Expected processed output');
        const bytes = await drain(result.bytes);
        await runtime.runPromise(result.closed);
        expect(result.facts, job.sourceId).toMatchObject({ motion: 'static' });
        expect(result.facts.animation, job.sourceId).toBeUndefined();
        expect((await sharp(bytes, { animated: true }).metadata()).pages ?? 1).toBe(1);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('converts every frame of an sRGB animation into the Display-P3 output profile', async () => {
    const { runtime } = await createRuntime();
    try {
      const { facts, bytes } = await processed(
        runtime,
        await animatedJob('p3-animation', await composed(), 64, 48, {
          ...conversion('webp'),
          gamut: 'p3',
          gamutOperation: 'convert',
        })
      );
      expect(facts).toMatchObject({ gamut: 'p3', animation: timing });
      expect((await sharp(bytes).metadata()).icc).toBeDefined();
      const pixel = await frames(bytes);
      expectNear(pixel(0, 40, 40), [234, 51, 35, 255], 6);
      expectNear(pixel(2, 40, 40), [234, 51, 35, 255], 6);
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps or converts the Display-P3 profile of every frame of a profiled animation', async () => {
    const { runtime } = await createRuntime();
    try {
      const p3 = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } })
        .withIccProfile('p3')
        .png()
        .toBuffer();
      const icc = (await sharp(p3).metadata()).icc;
      if (!icc) throw new Error('Missing Display-P3 profile');
      // Display-P3 samples of red outside sRGB, then of sRGB green and sRGB red.
      const wideRed = { r: 255, g: 0, b: 0, alpha: 1 };
      const p3Green = { r: 117, g: 251, b: 76, alpha: 1 };
      const p3Red = { r: 234, g: 51, b: 35, alpha: 1 };
      const source = await animatedWebp(
        64,
        48,
        0,
        [
          { fill: wideRed, delayMs: 100 },
          { fill: p3Green, delayMs: 100 },
          { fill: p3Red, delayMs: 100 },
        ],
        icc
      );
      const p3Timing = { frames: 3, loop: 0, delaysMs: [100, 100, 100] };

      const kept = await processed(
        runtime,
        await animatedJob('p3-keep-animation', source, 32, 24, {
          gamut: 'p3',
          alpha: 'opaque',
        })
      );
      expect(kept.facts).toMatchObject({ gamut: 'p3', animation: p3Timing });
      expect((await sharp(kept.bytes).metadata()).icc?.equals(icc)).toBe(true);
      const keptPixel = await frames(kept.bytes);
      expectNear(keptPixel(0, 16, 12), [255, 0, 0, 255], 4);
      expectNear(keptPixel(1, 16, 12), [117, 251, 76, 255], 4);
      expectNear(keptPixel(2, 16, 12), [234, 51, 35, 255], 4);

      // Converted output pads every frame with the requested sRGB color.
      const converted = await processed(
        runtime,
        await animatedJob('p3-gif-animation', source, 48, 48, {
          ...conversion('gif'),
          gamut: 'srgb',
          gamutOperation: 'convert',
          alpha: 'opaque',
          framing: 'contain',
          contentWidth: 48,
          contentHeight: 36,
          padding: '#336699',
        })
      );
      expect(converted.facts).toMatchObject({ gamut: 'srgb', animation: p3Timing });
      const convertedPixel = await frames(converted.bytes);
      expectNear(convertedPixel(0, 24, 24), [255, 0, 0, 255], 8);
      expectNear(convertedPixel(1, 24, 24), [0, 255, 0, 255], 8);
      expectNear(convertedPixel(2, 24, 24), [255, 0, 0, 255], 8);
      for (const frame of [0, 1, 2])
        expectNear(convertedPixel(frame, 24, 2), [51, 102, 153, 255], 8);
    } finally {
      await runtime.dispose();
    }
  });

  it('extracts the first fully composed frame of an animation as a still', async () => {
    const { runtime } = await createRuntime();
    try {
      const partialFirst = await animatedWebp(64, 48, 0, [
        {
          fill: { r: 0, g: 0, b: 255, alpha: 1 },
          delayMs: 100,
          rect: { x: 0, y: 0, width: 16, height: 16 },
        },
        { fill: red, delayMs: 100 },
      ]);
      const still = await processed(
        runtime,
        await animatedJob('still-animation', partialFirst, 64, 48, {
          ...conversion('png'),
          motion: 'static',
        })
      );
      expect(still.facts.animation).toBeUndefined();
      const meta = await sharp(still.bytes).metadata();
      expect(meta).toMatchObject({ format: 'png', width: 64, height: 48 });
      expect(meta.pages ?? 1).toBe(1);
      expectNear(await encodedPixel(still.bytes, 4, 4), [0, 0, 255, 255], 0);
      expect((await encodedPixel(still.bytes, 40, 40))[3]).toBe(0);

      const jpeg = await processed(
        runtime,
        await animatedJob('jpeg-animation', await composed(), 32, 24, {
          ...conversion('jpg'),
          motion: 'static',
          alpha: 'opaque',
          alphaOperation: { kind: 'drop' },
        })
      );
      expect(jpeg.facts).toMatchObject({ alpha: 'opaque' });
      expectNear(await encodedPixel(jpeg.bytes, 12, 12), [255, 0, 0], 12);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports the timing of the recorded 1,850-frame picture within its facts budget', async () => {
    const { runtime } = await createRuntime();
    try {
      const recorded = await pictureAnimation(1850, 10000000, 0);
      const { facts } = await processed(
        runtime,
        await animatedJob('recorded-553', recorded, 1, 1, {
          ...conversion('webp'),
          alpha: 'opaque',
          gamut: 'p3',
          gamutOperation: 'convert',
        })
      );
      expect(facts.animation).toEqual({
        frames: 1850,
        loop: 0,
        delaysMs: Array(1850).fill(10000000),
      });
    } finally {
      await runtime.dispose();
    }
  }, 60000);

  it.each([
    [
      'GIF of delays GIF rounds',
      { ...conversion('gif'), alphaOperation: { kind: 'threshold' } },
      [100, 15, 60],
    ],
    ['animated AVIF', conversion('avif'), [100, 40, 60]],
    ['WebP of delays WebP rewrites', {}, [100, 10, 60]],
  ] as const)('rejects %s before staging', async (_name, overrides, delaysMs) => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const job = await animatedJob('unsupported-animation', await composed(), 64, 48, overrides);
      const exit = await runtime.runPromise(
        RenditionProcessor.use((p) =>
          p.process({
            ...job,
            sourceFacts: { ...job.sourceFacts, animation: { ...timing, delaysMs } },
          })
        ).pipe(Effect.exit)
      );
      if (!Exit.isFailure(exit)) throw new Error('Expected unsupported animation');
      expect(Cause.squash(exit.cause)).toMatchObject({
        operation: 'unsupported-path',
        persistent: true,
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  /** Noisy full-canvas frames keep the native child encoding long enough to interrupt. */
  async function heavyAnimation() {
    const size = 512;
    const noise = (seed: number) => {
      const raw = Buffer.alloc(size * size * 4);
      for (let i = 0; i < raw.length; i++)
        raw[i] = i % 4 === 3 ? 255 : ((i + seed) * 2654435761) >>> 24;
      return raw;
    };
    return animatedWebp(
      size,
      size,
      0,
      Array.from({ length: 40 }, (_, i) => ({ fill: noise(i), delayMs: 100 }))
    );
  }

  it('kills and reaps the child, and removes staging, when an animation is cancelled mid-encode', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const job = await animatedJob('cancel-animation', await heavyAnimation(), 512, 512, {
        ...conversion('gif'),
        alpha: 'opaque',
      });
      await runtime.runPromise(
        Effect.gen(function* () {
          const fiber = yield* RenditionProcessor.use((p) => p.process(job)).pipe(
            Effect.forkDetach
          );
          let children: number[] = [];
          for (let attempt = 0; attempt < 500 && children.length === 0; attempt++) {
            yield* Effect.sleep('10 millis');
            children = workerChildren();
          }
          expect(children).toHaveLength(1);
          yield* Effect.sleep('300 millis');
          expect(fiber.pollUnsafe()).toBeUndefined();
          yield* Fiber.interrupt(fiber);
          for (const pid of children) expect(alive(pid)).toBe(false);
        })
      );
      expect(await readdir(stagingDir)).toEqual([]);
      expect(workerChildren()).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 60000);

  it('bounds animation processing by the deadline, reaping the child and staging', async () => {
    const { runtime, stagingDir } = await createRuntime(500);
    try {
      const job = await animatedJob('deadline-animation', await heavyAnimation(), 512, 512, {
        ...conversion('gif'),
        alpha: 'opaque',
      });
      const exit = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(job)).pipe(Effect.exit)
      );
      if (!Exit.isFailure(exit)) throw new Error('Expected deadline failure');
      expect(Cause.squash(exit.cause)).toMatchObject({ cause: 'timeout', bound: 'deadline' });
      expect(workerChildren()).toEqual([]);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }, 60000);
});

describe('native stored-input rendition processing', drivenAdapterIntegrationTests, () => {
  async function storedInput(source: Buffer, width: number, height: number) {
    const bytes = await encodeSdrHq1(
      sharp(source).resize(width, height, { fit: 'fill' }),
      'webp'
    ).toBuffer();
    const materializedId = createHash('sha256').update(bytes).digest('hex');
    storedInputs.set(`asset_native/${materializedId}`, bytes);
    const input: MaterializedRendition = {
      materializedId,
      sourceId: 'stored-source',
      sourceDigest: '0'.repeat(64),
      profileRevision: 'sdr-hq-1',
      facts: {
        width,
        height,
        format: 'webp',
        mimeType: 'image/webp',
        byteLength: bytes.length,
        digest: materializedId,
        motion: 'static',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        orientation: 1,
      },
    };
    return input;
  }

  it('decodes the stored input instead of the Source and rejects stored bytes that changed', async () => {
    const { runtime } = await createRuntime();
    try {
      const source = await sharp({
        create: { width: 400, height: 300, channels: 3, background: '#3366cc' },
      })
        .jpeg()
        .toBuffer();
      const input = await storedInput(source, 200, 150);
      const job = await makeJob('stored-source', source, 'jpg', 200, 150, {
        input,
        path: 'convert',
        format: 'png',
        mimeType: 'image/png',
      });
      // The Source bytes are absent: only the stored input can satisfy this job.
      stored.delete('stored-source');
      const processed = await runtime.runPromise(
        Effect.gen(function* () {
          const result = yield* (yield* RenditionProcessor).process(job);
          if (result.kind !== 'processed') throw new Error('Expected output');
          return { facts: result.facts, bytes: yield* Effect.promise(() => drain(result.bytes)) };
        })
      );
      expect(processed.facts).toMatchObject({ width: 200, height: 150, format: 'png' });
      const pixel = await sharp(processed.bytes)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .raw()
        .toBuffer();
      expect([...pixel].slice(0, 3).map((value) => Math.round(value / 8))).toEqual(
        [0x33, 0x66, 0xcc].map((value) => Math.round(value / 8))
      );

      storedInputs.set(`asset_native/${input.materializedId}`, Buffer.from('changed bytes'));
      const failed = await runtime.runPromiseExit(
        RenditionProcessor.use((processor) => processor.process(job))
      );
      expect(Exit.isFailure(failed)).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses to enlarge a stored input', async () => {
    const { runtime } = await createRuntime();
    try {
      const source = await sharp({
        create: { width: 400, height: 300, channels: 3, background: '#000000' },
      })
        .png()
        .toBuffer();
      const input = await storedInput(source, 200, 150);
      const job = await makeJob('stored-source', source, 'png', 300, 225, { input });
      const failed = await runtime.runPromiseExit(
        RenditionProcessor.use((processor) => processor.process(job))
      );
      expect(Exit.isFailure(failed)).toBe(true);
      if (Exit.isFailure(failed))
        expect(Cause.squash(failed.cause)).toMatchObject({
          operation: 'unsupported-path',
          persistent: true,
        });
    } finally {
      await runtime.dispose();
    }
  });
});
