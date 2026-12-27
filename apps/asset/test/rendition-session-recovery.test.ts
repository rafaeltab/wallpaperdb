import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Cause, Effect, Exit, Fiber, Layer, Logger, ManagedRuntime, Scope } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialNativeLimits, nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  type RenditionProcessingJob,
  RenditionProcessor,
  type RenditionProcessorPort,
  SourceBytes,
  SourceFailure,
} from '../src/capabilities/sources/index.js';
import { chartSource, half, pq10 } from './fixtures/hdr-processing.js';
import { hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const photo = (width: number, height: number, background = '#2468ac') =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background,
      noise: { type: 'gaussian', mean: 120, sigma: 40 },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();

function storedJob(
  bytes: Buffer,
  source: { readonly width: number; readonly height: number },
  width: number,
  overrides: Partial<RenditionProcessingJob> = {}
): RenditionProcessingJob {
  const height = Math.round((width * source.height) / source.width);
  return {
    assetId: 'asset_recovery',
    sourceId: 'source_recovery',
    sourceFacts: {
      model: 'sdr-jpeg',
      mimeType: 'image/jpeg',
      ...source,
      byteLength: bytes.length,
      digest: digestOf(bytes),
      hasAlpha: false,
      orientation: 1,
    },
    path: 'sdr-resize',
    format: 'jpg',
    mimeType: 'image/jpeg',
    width,
    height,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    framing: 'proportional',
    contentWidth: width,
    contentHeight: height,
    maxOutputBytes: 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
    storedProfile: 'sdr-hq-1',
    ...overrides,
  };
}

function workers(pattern = 'rendition-worker') {
  try {
    return execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.includes(pattern))
      .map((line) => Number(line.trim().split(/\s+/)[0]));
  } catch {
    return [];
  }
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openAsset(
  sources: Readonly<Record<string, Buffer>>,
  options: {
    readonly timeoutMs?: number;
    readonly beforeBytes?: (sourceId: string, readIndex: number) => Promise<unknown>;
    readonly materialized?: Readonly<Record<string, Buffer>>;
    readonly hdrToolchainDir?: string;
    readonly warnings?: string[];
  } = {}
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'rendition-recovery-'));
  cleanups.push(() => rm(stagingDir, { recursive: true, force: true }));
  const readsBySource: string[] = [];
  let closedReads = 0;
  let materializedReads = 0;
  const captureWarnings = options.warnings
    ? Logger.layer([
        Logger.make(({ message }) => {
          options.warnings?.push(String(message));
        }),
      ])
    : Layer.empty;
  const runtime = ManagedRuntime.make(
    Layer.merge(
      captureWarnings,
      renditionProcessorLayer({
        timeoutMs: options.timeoutMs ?? 30000,
        stagingDir,
        ...(options.hdrToolchainDir ? { hdrToolchainDir: options.hdrToolchainDir } : {}),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            nativeWorkLayer({ ...initialNativeLimits, maxBackgroundFiles: 1 }),
            Layer.succeed(MaterializedBytes, {
              put: () => Effect.die('unused'),
              read: (_assetId, input) => {
                const body = options.materialized?.[input.materializedId];
                if (!body)
                  return Effect.fail(
                    new SourceFailure({ operation: 'read-materialized', cause: null })
                  );
                return Effect.sync(() => {
                  materializedReads++;
                  return {
                    bytes: Readable.from([body]),
                    close: () => Effect.void,
                    closed: Effect.void,
                  };
                });
              },
              reclaim: () => Effect.die('unused'),
            }),
            Layer.succeed(SourceBytes, {
              put: () => Effect.die('unused'),
              readCandidate: () => Effect.die('unused'),
              prepare: () => Effect.die('unused'),
              read: (sourceId) => {
                const body = sources[sourceId];
                if (!body)
                  return Effect.fail(
                    new SourceFailure({ operation: 'read-original', cause: null })
                  );
                return Effect.sync(() => {
                  const index = readsBySource.push(sourceId);
                  return {
                    bytes: (async function* () {
                      await options.beforeBytes?.(sourceId, index);
                      yield body;
                    })(),
                    close: () =>
                      Effect.sync(() => {
                        closedReads++;
                      }),
                    closed: Effect.void,
                  };
                });
              },
            })
          )
        )
      )
    )
  );
  cleanups.push(() => runtime.dispose());
  const processor = await runtime.runPromise(RenditionProcessor);
  const scope = await Effect.runPromise(Scope.make());
  const process = await Effect.runPromise(
    processor.forAsset('asset_recovery').pipe(Scope.provide(scope))
  );
  const render = (job: RenditionProcessingJob, run: RenditionProcessorPort['process'] = process) =>
    runtime.runPromise(
      run(job).pipe(
        Effect.andThen((result) =>
          result.kind === 'output-limit-exceeded'
            ? Effect.succeed(result.kind)
            : Effect.promise(() => Readable.from(result.bytes).toArray()).pipe(
                Effect.map((chunks) => digestOf(Buffer.concat(chunks))),
                Effect.ensuring(result.close())
              )
        )
      )
    );
  return {
    runtime,
    process,
    render,
    alone: (job: RenditionProcessingJob) => render(job, processor.process),
    reads: () => [...readsBySource],
    closedReads: () => closedReads,
    materializedReads: () => materializedReads,
    staged: () => readdir(stagingDir),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe('rendition session recovery and isolation', drivenAdapterIntegrationTests, () => {
  it('cleans up worker, staging, Source stream and permit on cancel during worker replacement', async () => {
    const size = { width: 1200, height: 800 };
    const bytes = await photo(size.width, size.height);
    let replacementReadStarted!: () => void;
    const replacementReading = new Promise<void>((resolve) => {
      replacementReadStarted = resolve;
    });
    const asset = await openAsset(
      { source_recovery: bytes },
      {
        beforeBytes: (_sourceId, readIndex) => {
          if (readIndex !== 2) return Promise.resolve();
          replacementReadStarted();
          return new Promise(() => undefined);
        },
      }
    );

    expect(await asset.render(storedJob(bytes, size, 300))).toMatch(/^[a-f0-9]{64}$/);
    const [first] = workers();
    if (!first) throw new Error('Expected session worker');
    process.kill(first, 'SIGSEGV');

    const cancelled = asset.runtime.runFork(asset.process(storedJob(bytes, size, 600)));
    await replacementReading;
    // Wait until the replacement worker spawns beside the stalled Source read.
    await vi.waitFor(() => expect(workers().filter((pid) => pid !== first)).toHaveLength(1), {
      timeout: 10000,
      interval: 5,
    });

    await Effect.runPromise(Fiber.interrupt(cancelled));
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    expect(asset.closedReads()).toBe(2);

    // Single background permit returned; a fresh worker serves the next size.
    expect(await asset.render(storedJob(bytes, size, 300))).toMatch(/^[a-f0-9]{64}$/);
    expect(asset.reads()).toHaveLength(3);
    await asset.close();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('recovers a size when a reused worker crashes mid-render and returns its permit', async () => {
    const large = { width: 4000, height: 3000 };
    const bytes = await photo(large.width, large.height);
    const asset = await openAsset({ source_recovery: bytes });
    const target = storedJob(bytes, large, 3900);
    const expected = await asset.alone(target);

    expect(await asset.render(storedJob(bytes, large, 300))).toMatch(/^[a-f0-9]{64}$/);
    const [first] = workers();
    if (!first) throw new Error('Expected session worker');

    const recovered = asset.render(target);
    // Job 2 creates its own directory beside the session's before sending to the worker.
    await vi.waitFor(async () => expect(await asset.staged()).toHaveLength(2), {
      timeout: 10000,
      interval: 2,
    });
    process.kill(first, 'SIGSEGV');

    expect(await recovered).toBe(expected);
    const after = workers();
    expect(after).toHaveLength(1);
    expect(after).not.toContain(first);
    expect(await asset.staged()).toHaveLength(1);
    expect(asset.reads()).toHaveLength(3);

    expect(await asset.render(storedJob(bytes, large, 300))).toMatch(/^[a-f0-9]{64}$/);
    expect(workers()).toEqual(after);
    expect(asset.reads()).toHaveLength(3);

    await asset.close();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('ends the worker without replacing it on deadline expiry mid-session and returns its permit', async () => {
    const large = { width: 4000, height: 3000 };
    const bytes = await photo(large.width, large.height);
    const asset = await openAsset({ source_recovery: bytes }, { timeoutMs: 1500 });

    expect(await asset.render(storedJob(bytes, large, 100))).toMatch(/^[a-f0-9]{64}$/);
    expect(workers()).toHaveLength(1);
    expect(asset.reads()).toHaveLength(1);

    const slowAvif = storedJob(bytes, large, 3900, {
      path: 'convert',
      format: 'avif',
      mimeType: 'image/avif',
      storedProfile: 'sdr-hq-2',
    });
    const exit = await asset.runtime.runPromiseExit(asset.process(slowAvif));
    if (!Exit.isFailure(exit)) throw new Error('Expected deadline failure');
    expect(Cause.squash(exit.cause)).toMatchObject({ bound: 'deadline' });
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    expect(asset.reads()).toHaveLength(1);

    expect(await asset.render(storedJob(bytes, large, 100))).toMatch(/^[a-f0-9]{64}$/);
    expect(asset.reads()).toHaveLength(2);
    await asset.close();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('keeps one-shot gain-map, derived and HDR AVIF jobs outside the SDR session worker', async () => {
    const size = { width: 1200, height: 800 };
    const sdrBytes = await photo(size.width, size.height);
    const gainMapBytes = readFileSync('./test/fixtures/gain-map/gainmap-android-xmp.jpg');
    const hdrAvifBytes = await chartSource(pq10);
    const derivedInput = await photo(600, 400, '#5588aa');
    const asset = await openAsset(
      {
        source_recovery: sdrBytes,
        source_gainmap: gainMapBytes,
        source_hdr_avif: hdrAvifBytes,
      },
      { materialized: { ['a'.repeat(64)]: derivedInput }, hdrToolchainDir }
    );

    const firstSdr = storedJob(sdrBytes, size, 300);
    const secondSdr = storedJob(sdrBytes, size, 600, { format: 'webp', mimeType: 'image/webp' });
    const gainMapBase: RenditionProcessingJob = {
      ...storedJob(gainMapBytes, { width: 403, height: 302 }, 200, {
        sourceId: 'source_gainmap',
        path: 'embedded-sdr-base',
        format: 'webp',
        mimeType: 'image/webp',
        storedProfile: 'sdr-hq-1',
      }),
      sourceFacts: {
        model: 'gain-map-jpeg',
        mimeType: 'image/jpeg',
        width: 403,
        height: 302,
        byteLength: gainMapBytes.length,
        digest: digestOf(gainMapBytes),
        hasAlpha: false,
        orientation: 1,
      },
    };
    const hdrAvifFacts: RenditionProcessingJob['sourceFacts'] = {
      model: 'hdr-avif',
      mimeType: 'image/avif',
      width: 96,
      height: 64,
      byteLength: hdrAvifBytes.length,
      digest: digestOf(hdrAvifBytes),
      hasAlpha: false,
      orientation: 1,
    };
    const hdrResize: RenditionProcessingJob = {
      assetId: 'asset_recovery',
      sourceId: 'source_hdr_avif',
      sourceFacts: hdrAvifFacts,
      path: 'hdr-resize',
      format: 'avif',
      mimeType: 'image/avif',
      ...half,
      contentWidth: half.width,
      contentHeight: half.height,
      motion: 'static',
      range: 'hdr',
      gamut: 'rec2020',
      depth: { kind: 'single', bits: 10 },
      alpha: 'opaque',
      gamutOperation: 'keep',
      alphaOperation: { kind: 'keep' },
      maxOutputBytes: 64 * 1024 * 1024,
      readExpiresAt: Date.now() + 60000,
    };
    const hdrToSdrJpg: RenditionProcessingJob = {
      ...hdrResize,
      path: 'hdr-to-sdr',
      format: 'jpg',
      mimeType: 'image/jpeg',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      gamutOperation: 'convert',
    };
    const derived = storedJob(sdrBytes, size, 300, {
      input: {
        materializedId: 'a'.repeat(64),
        sourceId: 'source_recovery',
        sourceDigest: digestOf(sdrBytes),
        profileRevision: 'sdr-hq-1',
        provenance: {
          path: 'sdr-resize',
          sdrPrecedence: 'authored-sdr',
          privacy: 'generated-output-1',
        },
        facts: {
          format: 'jpg',
          mimeType: 'image/jpeg',
          width: 600,
          height: 400,
          byteLength: derivedInput.length,
          digest: digestOf(derivedInput),
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          orientation: 1,
        },
      },
    });

    const expected = {
      firstSdr: await asset.alone(firstSdr),
      gainMapBase: await asset.alone(gainMapBase),
      derived: await asset.alone(derived),
      hdrResize: await asset.alone(hdrResize),
      hdrToSdrJpg: await asset.alone(hdrToSdrJpg),
      secondSdr: await asset.alone(secondSdr),
    };
    const baselineReads = asset.reads().length;
    const baselineMatReads = asset.materializedReads();

    expect(await asset.render(firstSdr)).toBe(expected.firstSdr);
    const [sessionPid] = workers();
    if (!sessionPid) throw new Error('Expected session worker');

    // Interleaved one-shot gain-map, derived and HDR AVIF jobs run outside the session worker.
    expect(await asset.render(gainMapBase)).toBe(expected.gainMapBase);
    expect(workers('gain-map-base-worker')).toEqual([]);
    expect(workers()).toEqual([sessionPid]);

    expect(await asset.render(derived)).toBe(expected.derived);
    expect(asset.materializedReads()).toBe(baselineMatReads + 1);
    expect(workers()).toEqual([sessionPid]);

    expect(await asset.render(hdrResize)).toBe(expected.hdrResize);
    expect(await asset.render(hdrToSdrJpg)).toBe(expected.hdrToSdrJpg);
    expect(workers('hdr-sdr-still-worker')).toEqual([]);
    expect(workers()).toEqual([sessionPid]);

    // The next SDR stored size still reuses the untouched session worker without re-reading Source.
    expect(await asset.render(secondSdr)).toBe(expected.secondSdr);
    expect(workers()).toEqual([sessionPid]);
    expect(asset.reads().slice(baselineReads)).toEqual([
      'source_recovery',
      'source_gainmap',
      'source_hdr_avif',
      'source_hdr_avif',
    ]);

    await asset.close();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('rejects a job whose Source digest differs from the worker already held for that Source', async () => {
    const size = { width: 1200, height: 800 };
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset({ source_recovery: bytes });

    expect(await asset.render(storedJob(bytes, size, 300))).toMatch(/^[a-f0-9]{64}$/);
    const bad = storedJob(bytes, size, 600);
    const mismatched: RenditionProcessingJob = {
      ...bad,
      sourceFacts: { ...bad.sourceFacts, digest: '0'.repeat(64) },
    };
    const exit = await asset.runtime.runPromiseExit(asset.process(mismatched));
    if (!Exit.isFailure(exit)) throw new Error('Expected mismatched digest rejection');
    expect(Cause.squash(exit.cause)).toMatchObject({ persistent: true });
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('releases the worker when the Asset scope closes while a job is starting', async () => {
    const size = { width: 1200, height: 800 };
    const bytes = await photo(size.width, size.height);
    let stagingStarted!: () => void;
    let resumeStaging!: () => void;
    const staging = new Promise<void>((resolve) => {
      stagingStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resumeStaging = resolve;
    });
    const asset = await openAsset(
      { source_recovery: bytes },
      {
        beforeBytes: () => {
          stagingStarted();
          return gate;
        },
      }
    );

    const running = asset.runtime.runPromiseExit(asset.process(storedJob(bytes, size, 300)));
    await staging;
    await vi.waitFor(() => expect(workers()).toHaveLength(1), { timeout: 10000, interval: 5 });
    await asset.close();
    resumeStaging();
    const exit = await running;
    if (Exit.isSuccess(exit) && exit.value.kind === 'processed') {
      await Effect.runPromise(exit.value.close());
    }
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('replaces an idle worker that already exited without rendering to it', async () => {
    const size = { width: 1200, height: 800 };
    const bytes = await photo(size.width, size.height);
    const warnings: string[] = [];
    const asset = await openAsset({ source_recovery: bytes }, { warnings });
    const next = storedJob(bytes, size, 600);
    const expected = await asset.alone(next);

    expect(await asset.render(storedJob(bytes, size, 300))).toMatch(/^[a-f0-9]{64}$/);
    const [first] = workers();
    if (!first) throw new Error('Expected session worker');
    process.kill(first, 'SIGSEGV');
    await vi.waitFor(
      () => {
        expect(() => process.kill(first, 0)).toThrow();
      },
      { timeout: 10000, interval: 5 }
    );

    expect(await asset.render(next)).toBe(expected);
    expect(warnings.some((line) => line.includes('Reused rendition worker failed'))).toBe(false);
    await asset.close();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });
});
