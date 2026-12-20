/**
 * Composition load tests of the process's native stack: real rendition and legacy delivery
 * children admitted through one shared limiter, under full queues, slow storage, native failure,
 * process death, memory pressure, deadlines and shutdown.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharpTransformerLayer } from '../src/adapters/assets/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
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

/** A promise resolved from outside. */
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

async function stack(options: { timeoutMs?: number; maxFiles?: number } = {}) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'native-composition-'));
  const native = nativeWorkLayer({
    maxFiles: options.maxFiles ?? 2,
    maxBackgroundFiles: 1,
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
      renditionProcessorLayer({ timeoutMs: options.timeoutMs ?? 60000, stagingDir }),
      sharpTransformerLayer({ maxInputPixels: 268402689, timeoutMs: options.timeoutMs ?? 60000 })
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
  return { runtime, dispose };
}

const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .jpeg({ quality: 92 })
    .toBuffer();

async function job(
  sourceId: string,
  options: { gate?: Promise<void>; stored?: boolean; size?: number } = {}
): Promise<RenditionProcessingJob> {
  const size = options.size ?? 640;
  const body = await photo(size, size);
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
    maxOutputBytes: 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
    ...(options.stored ? { storedProfile: 'sdr-hq-1' as const } : {}),
  };
}

/** Processes a job to its exit: processed output geometry, or the failure. */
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

/** Legacy delivery resize of a gated body, drained to its output width. */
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

/** Live native children of this process and whether each encodes stored (background) output. */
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
        await new Promise((resolve) => setTimeout(resolve, 5));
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
      await new Promise((resolve) => setTimeout(resolve, 300));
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

  it('kills and reaps a stored file at its deadline, and the waiting file meets its own', {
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
