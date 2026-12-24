/**
 * Composition load tests of the process's native stack: real rendition and legacy delivery
 * children admitted through one shared limiter, under full queues, slow storage, native failure,
 * process death, memory pressure, deadlines and shutdown.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharpTransformerLayer } from '../src/adapters/assets/index.js';
import { NativeWork, nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import { ImageTransformer } from '../src/capabilities/delivery/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  type RenditionProcessingJob,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { serviceCompositionTests } from './helpers/tags.js';

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

/** Source bytes in memory; a gated Source streams nothing until its gate opens, as slow
 * storage does, so its child waits inside its native slot. */
const sources = new Map<string, { body: Buffer; gate?: Promise<void> }>();
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  sources.clear();
});

async function stack(
  options: {
    timeoutMs?: number;
    maxFiles?: number;
    maxPendingFiles?: number;
    maxStagedBytes?: number;
  } = {}
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'native-composition-'));
  const native = nativeWorkLayer({
    maxFiles: options.maxFiles ?? 2,
    maxBackgroundFiles: 1,
    ...(options.maxPendingFiles !== undefined ? { maxPendingFiles: options.maxPendingFiles } : {}),
  });
  const storage = Layer.mergeAll(
    Layer.succeed(SourceBytes, {
      put: () => Effect.die('unused'),
      prepare: () => Effect.die('unused'),
      read: (sourceId) =>
        Effect.sync(() => {
          const source = sources.get(sourceId);
          if (!source) throw new Error('Missing Source');
          return {
            bytes: (async function* () {
              await source.gate;
              yield source.body;
            })(),
            close: () => Effect.void,
            closed: Effect.void,
          };
        }),
    }),
    Layer.succeed(MaterializedBytes, controlledMaterializedBytes(new Map()))
  );
  // One build: every adapter below receives the same limiter instance.
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      renditionProcessorLayer({
        timeoutMs: options.timeoutMs ?? 60000,
        stagingDir,
        ...(options.maxStagedBytes !== undefined ? { maxStagedBytes: options.maxStagedBytes } : {}),
      }),
      sharpTransformerLayer({ maxInputPixels: 268402689, timeoutMs: options.timeoutMs ?? 60000 }),
      native
    ).pipe(Layer.provide(Layer.merge(native, storage)))
  );
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await runtime.dispose();
    await rm(stagingDir, { recursive: true, force: true });
  };
  cleanup.push(dispose);
  return { runtime, dispose, stagingDir };
}

const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .jpeg({ quality: 92 })
    .toBuffer();

async function job(
  sourceId: string,
  options: {
    gate?: Promise<void>;
    stored?: boolean;
    size?: number;
    maxOutputBytes?: number;
    body?: Buffer;
  } = {}
): Promise<RenditionProcessingJob> {
  const size = options.size ?? 640;
  const body = options.body ?? (await photo(size, size));
  sources.set(sourceId, { body, gate: options.gate });
  const width = Math.round(size / 2);
  return {
    assetId: 'asset_native',
    sourceId,
    sourceFacts: {
      model: 'sdr-jpeg',
      mimeType: 'image/jpeg',
      width: size,
      height: size,
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      hasAlpha: false,
      orientation: 1,
    },
    path: 'sdr-resize',
    format: 'jpg',
    mimeType: 'image/jpeg',
    width,
    height: width,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    framing: 'proportional',
    contentWidth: width,
    contentHeight: width,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
    ...(options.stored ? { storedProfile: 'sdr-hq-1' as const } : {}),
  };
}

const process1 =
  (runtime: ManagedRuntime.ManagedRuntime<RenditionProcessor, never>) =>
  (input: RenditionProcessingJob) =>
    runtime.runPromiseExit(
      Effect.gen(function* () {
        const result = yield* (yield* RenditionProcessor).process(input);
        if (result.kind !== 'processed') return result.kind;
        yield* result.close();
        return `${result.facts.width}x${result.facts.height}`;
      })
    );

const legacyResize =
  (runtime: ManagedRuntime.ManagedRuntime<ImageTransformer, never>) =>
  async (body: Buffer, opened: Promise<void>) => {
    const output = await runtime.runPromise(
      ImageTransformer.use((transformer) =>
        transformer.resize(
          {
            close() {},
            async *[Symbol.asyncIterator]() {
              await opened;
              yield body;
            },
          },
          { width: 100, fit: 'contain', mimeType: 'image/jpeg' }
        )
      )
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of output) chunks.push(chunk);
    return (await sharp(Buffer.concat(chunks)).metadata()).width;
  };

function nativeChildren() {
  let listing = '';
  try {
    listing = execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], {
      encoding: 'utf8',
    });
  } catch {
    return [];
  }
  return listing
    .split('\n')
    .filter((line) => /rendition-worker|resize-worker/.test(line))
    .map((line) => ({
      pid: Number(line.trim().split(/\s+/)[0]),
      background: line.includes('"profile":"sdr-hq'),
    }));
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function childrenAtLeast(count: number) {
  return vi.waitFor(
    () => {
      const children = nativeChildren();
      expect(children.length).toBeGreaterThanOrEqual(count);
      return children;
    },
    { timeout: 20000, interval: 10 }
  );
}

describe('native stack on one shared limiter', serviceCompositionTests, () => {
  it('admits on-request, stored and legacy delivery files through one limit under full queues', {
    timeout: 120000,
  }, async () => {
    const { runtime } = await stack();
    const storage = gate();
    const run = process1(runtime);
    const resize = legacyResize(runtime);
    const legacyBody = await photo(400, 200);
    const jobs = [
      ...(await Promise.all(
        [0, 1, 2, 3].map((index) => job(`foreground-${index}`, { gate: storage.opened }))
      )),
      ...(await Promise.all(
        [0, 1, 2].map((index) => job(`stored-${index}`, { gate: storage.opened, stored: true }))
      )),
    ];
    let maxFiles = 0;
    let maxBackground = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const children = nativeChildren();
        maxFiles = Math.max(maxFiles, children.length);
        maxBackground = Math.max(
          maxBackground,
          children.filter((child) => child.background).length
        );
        // biome-ignore lint/plugin/noTestSetTimeout: samples OS child process table periodically during concurrent load without tight-looping ps
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    try {
      const outcomes = Promise.all([
        ...jobs.map(run),
        resize(legacyBody, storage.opened),
        resize(legacyBody, storage.opened),
      ]);
      // Slow storage holds both files of the process while seven more wait.
      await childrenAtLeast(2);
      await runtime.runPromise(Effect.yieldNow.pipe(Effect.repeat({ times: 50 })));
      expect(nativeChildren()).toHaveLength(2);
      storage.open();
      const settled = await outcomes;
      for (const exit of settled.slice(0, 7)) expect(exit).toEqual(Exit.succeed('320x320'));
      expect(settled.slice(7)).toEqual([100, 100]);
    } finally {
      sampling = false;
      await sampler;
    }
    expect(maxFiles).toBe(2);
    expect(maxBackground).toBe(1);
  });

  it('fails a child killed from outside, as the OOM killer does, and returns its slot', {
    timeout: 60000,
  }, async () => {
    const { runtime } = await stack({ maxFiles: 1 });
    const run = process1(runtime);
    const storage = gate();
    const killed = run(await job('killed', { gate: storage.opened, stored: true }));
    const [child] = await childrenAtLeast(1);
    if (!child) throw new Error('Expected a native child');
    process.kill(child.pid, 'SIGKILL');
    // The slot returns although storage still has not delivered the Source.
    const exit = await killed;
    expect(Exit.isFailure(exit)).toBe(true);
    // A killed child is not a property of its input, so the work stays retryable.
    expect(JSON.stringify(exit)).not.toContain('"persistent":true');
    expect(alive(child.pid)).toBe(false);
    expect(await run(await job('after-death'))).toEqual(Exit.succeed('320x320'));
    storage.open();
  });

  it('fails under native memory pressure without degraded output and returns its slot', {
    timeout: 60000,
  }, async () => {
    const { runtime } = await stack({ maxFiles: 1 });
    const run = process1(runtime);
    const storage = gate();
    const pressured = run(await job('pressured', { gate: storage.opened, size: 4000 }));
    const [child] = await childrenAtLeast(1);
    if (!child) throw new Error('Expected a native child');
    // Cap the child's address space just above its current size, so decoding cannot allocate.
    const status = await readFile(`/proc/${child.pid}/status`, 'utf8');
    const virtualKiB = Number(/VmSize:\s+(\d+)/.exec(status)?.[1] ?? 0);
    const limit = String((virtualKiB + 8192) * 1024);
    execFileSync('prlimit', ['--pid', String(child.pid), `--as=${limit}:${limit}`]);
    storage.open();
    const exit = await pressured;
    expect(Exit.isFailure(exit)).toBe(true);
    expect(alive(child.pid)).toBe(false);
    expect(await run(await job('after-pressure'))).toEqual(Exit.succeed('320x320'));
  });

  // Quarantined: https://github.com/rafaeltab/wallpaperdb/issues/1440
  it('kills and reaps a stored file at its deadline, and the waiting file meets its own', {
    tags: [...serviceCompositionTests.tags, 'status/flaky', 'status/quarantined'],
    timeout: 60000,
  }, async () => {
    const { runtime } = await stack({ timeoutMs: 2000, maxFiles: 1 });
    const run = process1(runtime);
    const storage = gate();
    const late = run(await job('late', { gate: storage.opened, stored: true }));
    const [child] = await childrenAtLeast(1);
    if (!child) throw new Error('Expected a native child');
    // One deadline spans the slot wait, so a file queued behind the stuck one fails as well.
    const waiting = run(await job('waiting'));
    expect(JSON.stringify(await late)).toContain('"bound":"deadline"');
    expect(alive(child.pid)).toBe(false);
    expect(JSON.stringify(await waiting)).toContain('"bound":"deadline"');
    expect(nativeChildren()).toEqual([]);
    expect(await run(await job('next'))).toEqual(Exit.succeed('320x320'));
    storage.open();
  });

  it('kills and reaps a running native child on cancellation and returns its slot', {
    timeout: 60000,
  }, async () => {
    const { runtime, stagingDir } = await stack({ maxFiles: 1 });
    const storage = gate();
    const cancelledJob = await job('cancelled', { gate: storage.opened });
    const fiber = runtime.runFork(
      Effect.gen(function* () {
        const result = yield* (yield* RenditionProcessor).process(cancelledJob);
        if (result.kind === 'processed') yield* result.close();
        return result.kind;
      })
    );
    const [child] = await childrenAtLeast(1);
    if (!child) throw new Error('Expected a native child');
    await runtime.runPromise(Fiber.interrupt(fiber));
    expect(alive(child.pid)).toBe(false);
    expect(nativeChildren()).toEqual([]);
    expect(await readdir(stagingDir)).toEqual([]);
    expect(await process1(runtime)(await job('after-cancel'))).toEqual(Exit.succeed('320x320'));
    storage.open();
  });

  it('fails corrupt native input cleanly, removes staging and returns its slot', {
    timeout: 60000,
  }, async () => {
    const { runtime, stagingDir } = await stack({ maxFiles: 1 });
    const run = process1(runtime);
    const corrupt = await run(
      await job('corrupt', { body: Buffer.from('not-a-valid-jpeg-stream-bytes') })
    );
    expect(Exit.isFailure(corrupt)).toBe(true);
    expect(JSON.stringify(corrupt)).toContain('"persistent":true');
    expect(nativeChildren()).toEqual([]);
    expect(await readdir(stagingDir)).toEqual([]);
    expect(await run(await job('after-corrupt'))).toEqual(Exit.succeed('320x320'));
  });

  it('fails an output over maxOutputBytes without degrading it or leaving staging files', {
    timeout: 60000,
  }, async () => {
    const { runtime, stagingDir } = await stack({ maxFiles: 1 });
    expect(await process1(runtime)(await job('too-large', { maxOutputBytes: 128 }))).toEqual(
      Exit.succeed('output-limit-exceeded')
    );
    expect(await readdir(stagingDir)).toEqual([]);
  });

  it('fails excess queued native work fast when maxPendingFiles is reached', {
    timeout: 60000,
  }, async () => {
    const { runtime } = await stack({ maxFiles: 1, maxPendingFiles: 1 });
    const run = process1(runtime);
    const storage = gate();
    const running = run(await job('running', { gate: storage.opened }));
    await childrenAtLeast(1);
    const queued = run(await job('queued'));
    await runtime.runPromise(Effect.yieldNow.pipe(Effect.repeat({ times: 20 })));
    const excess = await run(await job('excess'));
    expect(JSON.stringify(excess)).toContain('"bound":"capacity"');
    storage.open();
    expect(await running).toEqual(Exit.succeed('320x320'));
    expect(await queued).toEqual(Exit.succeed('320x320'));
  });

  it('rejects additional staged outputs past maxStagedBytes until open responses close', {
    timeout: 60000,
  }, async () => {
    const { runtime, stagingDir } = await stack({ maxFiles: 1, maxStagedBytes: 8192 });
    const run = process1(runtime);
    const firstJob = await job('staged-first');
    const held = await runtime.runPromise(
      RenditionProcessor.use((processor) => processor.process(firstJob))
    );
    if (held.kind !== 'processed') throw new Error('Expected staged output');
    expect(held.facts.byteLength).toBeLessThan(8192);
    const noisy = Buffer.alloc(640 * 640 * 3);
    for (let i = 0; i < noisy.length; i++) noisy[i] = (i * 2654435761) >>> 24;
    const noisyJpeg = await sharp(noisy, { raw: { width: 640, height: 640, channels: 3 } })
      .jpeg({ quality: 92 })
      .toBuffer();
    const second = await run(await job('staged-second', { body: noisyJpeg }));
    expect(JSON.stringify(second)).toContain('"bound":"capacity"');
    await runtime.runPromise(held.close());
    expect(await readdir(stagingDir)).toEqual([]);
    expect(await run(await job('after-close'))).toEqual(Exit.succeed('320x320'));
  });

  it('cancels a queued legacy inspection without waiting for the admission deadline', {
    timeout: 60000,
  }, async () => {
    const { runtime } = await stack({ maxFiles: 1, timeoutMs: 30000 });
    const input = await photo(64, 64);
    let closed = false;
    let bodyRead = false;
    await runtime.runPromise(
      Effect.gen(function* () {
        const work = yield* NativeWork;
        const transformer = yield* ImageTransformer;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* work
          .run(
            'foreground',
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const queued = yield* transformer
          .inspect({
            close() {
              closed = true;
            },
            async *[Symbol.asyncIterator]() {
              bodyRead = true;
              yield input;
            },
          })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
        const started = Date.now();
        yield* Fiber.interrupt(queued);
        expect(Date.now() - started).toBeLessThan(5000);
        expect(closed).toBe(true);
        expect(bodyRead).toBe(false);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
      })
    );
  });

  it('fails legacy resize fast when the shared native pending queue is full', {
    timeout: 60000,
  }, async () => {
    const { runtime } = await stack({ maxFiles: 1, maxPendingFiles: 1, timeoutMs: 30000 });
    const input = await photo(64, 64);
    let closed = false;
    await runtime.runPromise(
      Effect.gen(function* () {
        const work = yield* NativeWork;
        const transformer = yield* ImageTransformer;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* work
          .run(
            'foreground',
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const queued = yield* work.run('foreground', Effect.void).pipe(Effect.forkChild);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
        const started = Date.now();
        const exit = yield* Effect.exit(
          transformer.resize(
            {
              close() {
                closed = true;
              },
              async *[Symbol.asyncIterator]() {
                yield input;
              },
            },
            { width: 32, fit: 'contain', mimeType: 'image/jpeg' }
          )
        );
        expect(Date.now() - started).toBeLessThan(5000);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.stringify(exit)).toContain('resize_capacity');
        expect(closed).toBe(true);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(queued);
      })
    );
  });

  it('kills and reaps every running child of every lane at shutdown', {
    timeout: 60000,
  }, async () => {
    const { runtime, dispose } = await stack();
    const run = process1(runtime);
    const storage = gate();
    const running = [
      run(await job('foreground', { gate: storage.opened })),
      run(await job('stored', { gate: storage.opened, stored: true })),
    ];
    const children = await childrenAtLeast(2);
    await dispose();
    for (const child of children) expect(alive(child.pid)).toBe(false);
    expect(nativeChildren()).toEqual([]);
    for (const exit of await Promise.all(running)) expect(Exit.isFailure(exit)).toBe(true);
    storage.open();
  });
});
