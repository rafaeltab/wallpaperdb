import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { mkdtemp, readdir, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime, Scope } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  type RenditionProcessingJob,
  RenditionProcessor,
  type RenditionProcessorPort,
  SourceBytes,
} from '../src/capabilities/sources/index.js';
import { noisyAnimation } from './fixtures/animation.js';
import { unusedMaterializedBytesLayer } from './fixtures/controlled-sources.js';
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
    assetId: 'asset_session',
    sourceId: 'source_session',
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

function workers() {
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

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One Asset's processing scope over a processor with real workers. */
async function openAsset(
  bytes: Buffer,
  options: { readonly timeoutMs?: number; readonly beforeBytes?: () => Promise<unknown> } = {}
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'rendition-session-'));
  cleanups.push(() => rm(stagingDir, { recursive: true, force: true }));
  let reads = 0;
  const runtime = ManagedRuntime.make(
    renditionProcessorLayer({ timeoutMs: options.timeoutMs ?? 30000, stagingDir }).pipe(
      Layer.provide(
        Layer.mergeAll(
          nativeWorkLayer(),
          unusedMaterializedBytesLayer,
          Layer.succeed(SourceBytes, {
            put: () => Effect.die('unused'),
            readCandidate: () => Effect.die('unused'),
            prepare: () => Effect.die('unused'),
            read: () =>
              Effect.sync(() => {
                reads++;
                return {
                  bytes: (async function* () {
                    await options.beforeBytes?.();
                    yield bytes;
                  })(),
                  close: () => Effect.void,
                  closed: Effect.void,
                };
              }),
          })
        )
      )
    )
  );
  cleanups.push(() => runtime.dispose());
  const processor = await runtime.runPromise(RenditionProcessor);
  const scope = await Effect.runPromise(Scope.make());
  const process = await Effect.runPromise(
    processor.forAsset('asset_session').pipe(Scope.provide(scope))
  );
  /** The digest of the bytes a job produced, or how it ended without any. */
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
        ),
        Effect.catch((error) => Effect.succeed(error.persistent ? 'rejected' : 'failed'))
      )
    );
  return {
    runtime,
    process,
    render,
    alone: (job: RenditionProcessingJob) => render(job, processor.process),
    reads: () => reads,
    staged: () => readdir(stagingDir),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe('rendition processing of one Asset', drivenAdapterIntegrationTests, () => {
  const size = { width: 1200, height: 800 };

  it('renders every size with one worker and one Source read, as isolated workers would', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    const jobs = [
      storedJob(bytes, size, 900),
      storedJob(bytes, size, 300),
      storedJob(bytes, size, 600, { format: 'webp', mimeType: 'image/webp' }),
    ];
    const isolated: string[] = [];
    for (const job of jobs) isolated.push(await asset.alone(job));
    expect(asset.reads()).toBe(3);

    const pids = new Set<number>();
    const shared: string[] = [];
    for (const job of jobs) {
      shared.push(await asset.render(job));
      for (const pid of workers()) pids.add(pid);
    }
    expect(shared).toEqual(isolated);
    expect(new Set(shared).size).toBe(3);
    expect(pids.size).toBe(1);
    expect(asset.reads()).toBe(4);

    await asset.close();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('renders jobs that rewrite their input or change the pipeline as isolated workers would', async () => {
    const png = { sourceFacts: { mimeType: 'image/png', model: 'sdr-png', hasAlpha: true } };
    const { data, info } = await sharp(await photo(320, 200))
      .ensureAlpha(0.5)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const bytes = await sharp(data, { raw: info })
      .withIccProfile('srgb')
      .toColourspace('rgb16')
      .png()
      .toBuffer();
    expect((await sharp(bytes).metadata()).depth).toBe('ushort');
    const asset = await openAsset(bytes);
    const base = storedJob(bytes, { width: 320, height: 200 }, 160, { path: 'convert' });
    const job = (overrides: Partial<RenditionProcessingJob>): RenditionProcessingJob => ({
      ...base,
      sourceFacts: { ...base.sourceFacts, ...png.sourceFacts },
      ...overrides,
    });
    const keep = job({ format: 'webp', mimeType: 'image/webp', alpha: 'fractional' });
    const jobs = [
      // Narrowing to 8 bits replaces the staged input.
      keep,
      job({ alphaOperation: { kind: 'drop' } }),
      job({ alphaOperation: { kind: 'composite', color: '#336699' } }),
      keep,
    ];
    const isolated: string[] = [];
    for (const each of jobs) isolated.push(await asset.alone(each));
    expect(new Set(isolated).size).toBe(3);
    const shared: string[] = [];
    for (const each of jobs) shared.push(await asset.render(each));
    expect(shared).toEqual(isolated);
    expect(asset.reads()).toBe(jobs.length + 1);
  });

  it('renders the sizes of an animation as isolated workers would', async () => {
    const bytes = await noisyAnimation(96, 4, 50);
    const asset = await openAsset(bytes);
    const animated = (width: number, format: 'webp' | 'gif'): RenditionProcessingJob => {
      const job = storedJob(bytes, { width: 96, height: 96 }, width, {
        format,
        mimeType: `image/${format}`,
        motion: 'animated',
        ...(format === 'gif' ? { path: 'convert', storedProfile: 'sdr-hq-2' } : {}),
      });
      return {
        ...job,
        sourceFacts: {
          ...job.sourceFacts,
          model: 'animated-sdr-webp',
          mimeType: 'image/webp',
          animation: { frames: 4, loop: 0, delaysMs: [50, 50, 50, 50] },
        },
      };
    };
    const jobs = [animated(48, 'webp'), animated(32, 'gif'), animated(64, 'webp')];
    const isolated: string[] = [];
    for (const job of jobs) isolated.push(await asset.alone(job));
    expect(new Set(isolated).size).toBe(3);
    const shared: string[] = [];
    for (const job of jobs) shared.push(await asset.render(job));
    expect(shared).toEqual(isolated);
    expect(asset.reads()).toBe(jobs.length + 1);
  });

  it('never gives the worker of one Asset a job of another', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    await asset.render(storedJob(bytes, size, 300));
    const [own] = workers();
    await asset.render(storedJob(bytes, size, 600, { assetId: 'asset_other' }));
    // The other Asset's job read the Source itself, and its worker is gone.
    expect(asset.reads()).toBe(2);
    expect(workers()).toEqual([own]);
  });

  it('reads another Source of the Asset into a new worker', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    await asset.render(storedJob(bytes, size, 300));
    const [first] = workers();
    await asset.render(storedJob(bytes, size, 300, { sourceId: 'source_other' }));
    expect(asset.reads()).toBe(2);
    expect(workers()).toHaveLength(1);
    expect(workers()).not.toEqual([first]);
  });

  it.each([
    ['exceeds its output limit', { maxOutputBytes: 100 }, 'output-limit-exceeded'],
    [
      'holds more pixels than its facts admit',
      { declared: { width: 1080, height: 720 } },
      'rejected',
    ],
  ] as const)('keeps a size that %s from affecting the others', async (_name, bad, outcome) => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    const good = [storedJob(bytes, size, 300), storedJob(bytes, size, 600)] as const;
    const expected = [await asset.alone(good[0]), await asset.alone(good[1])];
    const job = storedJob(bytes, size, 900);
    const failing =
      'declared' in bad
        ? { ...job, sourceFacts: { ...job.sourceFacts, ...bad.declared } }
        : { ...job, ...bad };

    expect(await asset.render(good[0])).toBe(expected[0]);
    const [before] = workers();
    expect(await asset.render(failing)).toBe(outcome);
    // Nothing of the failed size stays behind.
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    expect(await asset.render(good[1])).toBe(expected[1]);
    expect(workers()).not.toContain(before);
  });

  it('rejects every size of an undecodable Source on its own', async () => {
    const whole = await photo(size.width, size.height);
    const bytes = whole.subarray(0, whole.length >> 1);
    const asset = await openAsset(bytes);
    expect(await asset.render(storedJob(bytes, size, 300))).toBe('rejected');
    expect(await asset.render(storedJob(bytes, size, 600))).toBe('rejected');
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('rejects a Source whose bytes differ from its facts', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(await photo(size.width, size.height, '#ffffff'));
    expect(await asset.render(storedJob(bytes, size, 300))).toBe('rejected');
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('renders the next size in a new worker after its worker crashed', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    const next = storedJob(bytes, size, 600);
    const expected = await asset.alone(next);
    await asset.render(storedJob(bytes, size, 300));
    const [crashed] = workers();
    if (!crashed) throw new Error('Expected a worker');
    process.kill(crashed, 'SIGSEGV');
    expect(await asset.render(next)).toBe(expected);
    expect(workers()).not.toContain(crashed);
  });

  it('reports a size whose new worker crashed as a failure that may pass on retry', async () => {
    const large = { width: 4000, height: 3000 };
    const bytes = await photo(large.width, large.height);
    const asset = await openAsset(bytes);
    const rendering = asset.render(storedJob(bytes, large, 3900));
    await vi.waitFor(() => expect(workers()).toHaveLength(1), { timeout: 10000, interval: 5 });
    for (const pid of workers()) process.kill(pid, 'SIGSEGV');
    expect(await rendering).toBe('failed');
    expect(await asset.staged()).toEqual([]);
    expect(await asset.render(storedJob(bytes, large, 300))).toMatch(/^[a-f0-9]{64}$/);
  });

  it('kills the worker of a cancelled size and renders the next in a new one', async () => {
    const large = { width: 4000, height: 3000 };
    const bytes = await photo(large.width, large.height);
    const asset = await openAsset(bytes);
    await asset.render(storedJob(bytes, large, 300));
    const [first] = workers();
    const cancelled = asset.runtime.runFork(asset.process(storedJob(bytes, large, 3900)));
    // The cancelled size has its own directory beside the worker's.
    await vi.waitFor(async () => expect(await asset.staged()).toHaveLength(2), { interval: 2 });
    await Effect.runPromise(Fiber.interrupt(cancelled));
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    expect(await asset.render(storedJob(bytes, large, 300))).toMatch(/^[a-f0-9]{64}$/);
    expect(workers()).not.toContain(first);
  });

  it('ends the worker of a size whose Source read outlasts its deadline', async () => {
    const bytes = await photo(size.width, size.height);
    let stalled = true;
    const asset = await openAsset(bytes, {
      timeoutMs: 10000,
      beforeBytes: () => (stalled ? new Promise(() => undefined) : Promise.resolve()),
    });
    expect(await asset.render(storedJob(bytes, size, 300))).toBe('failed');
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    stalled = false;
    expect(await asset.render(storedJob(bytes, size, 300))).toMatch(/^[a-f0-9]{64}$/);
  });

  it('kills an idle worker and starts no other when the service shuts down', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    await asset.render(storedJob(bytes, size, 300));
    expect(workers()).toHaveLength(1);
    await asset.runtime.dispose();
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    const late = await Effect.runPromiseExit(asset.process(storedJob(bytes, size, 600)));
    if (!Exit.isFailure(late)) throw new Error('Expected shutdown failure');
    expect(Cause.squash(late.cause)).toMatchObject({ bound: 'shutdown' });
    expect(workers()).toEqual([]);
  });

  it('attributes a size stopped by shutdown to the shutdown, starting no other worker', async () => {
    const large = { width: 4000, height: 3000 };
    const bytes = await photo(large.width, large.height);
    const asset = await openAsset(bytes);
    await asset.render(storedJob(bytes, large, 300));
    const stopped = Effect.runPromiseExit(asset.process(storedJob(bytes, large, 3900)));
    await vi.waitFor(async () => expect(await asset.staged()).toHaveLength(2), { interval: 2 });
    await asset.runtime.dispose();
    const exit = await stopped;
    if (!Exit.isFailure(exit)) throw new Error('Expected shutdown failure');
    expect(Cause.squash(exit.cause)).toMatchObject({ bound: 'shutdown' });
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
  });

  it('reads no Source when the service shuts down as a worker is about to start', async () => {
    const bytes = await photo(size.width, size.height);
    const asset = await openAsset(bytes);
    // The session makes its own directory after the job's, then starts the worker.
    const create = fs.mkdtemp;
    let reached!: () => void;
    let resume!: () => void;
    const atSession = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let made = 0;
    const paused = async (prefix: string) => {
      if (prefix.endsWith('wallpaperdb-rendition-') && ++made === 2) {
        reached();
        await gate;
      }
      return create(prefix);
    };
    const spy = vi.spyOn(fs, 'mkdtemp').mockImplementation(paused as typeof fs.mkdtemp);
    syncBuiltinESMExports();
    cleanups.push(async () => {
      spy.mockRestore();
      syncBuiltinESMExports();
    });

    const running = Effect.runPromiseExit(asset.process(storedJob(bytes, size, 300)));
    await atSession;
    await asset.runtime.dispose();
    resume();
    const exit = await running;
    if (!Exit.isFailure(exit)) throw new Error('Expected shutdown failure');
    expect(Cause.squash(exit.cause)).toMatchObject({ bound: 'shutdown' });
    expect(workers()).toEqual([]);
    expect(await asset.staged()).toEqual([]);
    expect(asset.reads()).toBe(0);
  });
});
