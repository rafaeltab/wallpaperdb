import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { createStagedByteBudget, renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  type RenditionProcessingJob,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

const sources = new Map<string, { body: Buffer; gate?: Promise<void> }>();
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  sources.clear();
});

async function harness(options: { maxFiles: number; maxStagedBytes: number }) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'rendition-staging-budget-'));
  const budget = createStagedByteBudget(options.maxStagedBytes);
  const native = nativeWorkLayer({ maxFiles: options.maxFiles, maxBackgroundFiles: 1 });
  const storage = Layer.mergeAll(
    Layer.succeed(SourceBytes, {
      put: () => Effect.die('unused'),
      readCandidate: () => Effect.die('unused'),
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
  const runtime = ManagedRuntime.make(
    renditionProcessorLayer({ timeoutMs: 30000, stagedBudget: budget, stagingDir }).pipe(
      Layer.provide(Layer.merge(native, storage))
    )
  );
  cleanup.push(async () => {
    await runtime.dispose();
    await rm(stagingDir, { recursive: true, force: true });
  });
  return { runtime, budget, stagingDir };
}

const solidJpeg = () =>
  sharp({ create: { width: 640, height: 640, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .jpeg({ quality: 92 })
    .toBuffer();

const noisyJpeg = () => {
  const raw = Buffer.alloc(640 * 640 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width: 640, height: 640, channels: 3 } })
    .jpeg({ quality: 92 })
    .toBuffer();
};

async function makeJob(
  sourceId: string,
  options: { body?: Buffer; gate?: Promise<void>; maxOutputBytes?: number } = {}
): Promise<RenditionProcessingJob> {
  const body = options.body ?? (await solidJpeg());
  sources.set(sourceId, { body, gate: options.gate });
  return {
    assetId: 'asset_budget',
    sourceId,
    sourceFacts: {
      model: 'sdr-jpeg',
      mimeType: 'image/jpeg',
      width: 640,
      height: 640,
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      hasAlpha: false,
      orientation: 1,
    },
    path: 'sdr-resize',
    format: 'jpg',
    mimeType: 'image/jpeg',
    width: 320,
    height: 320,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    framing: 'proportional',
    contentWidth: 320,
    contentHeight: 320,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 30000,
  };
}

function renditionWorkers() {
  try {
    return execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.includes('rendition-worker'));
  } catch {
    return [];
  }
}

describe('rendition processor upfront staging budget', drivenAdapterIntegrationTests, () => {
  it('reserves upfront output capacity before launching workers so concurrent transforms cannot over-stage', async () => {
    const { runtime, budget, stagingDir } = await harness({
      maxFiles: 2,
      maxStagedBytes: 8192,
    });
    const storage = gate();
    const firstJob = await makeJob('concurrent-first', { gate: storage.opened });
    const first = runtime.runPromiseExit(
      RenditionProcessor.use((processor) => processor.process(firstJob))
    );
    try {
      await vi.waitFor(() => expect(renditionWorkers()).toHaveLength(1), {
        timeout: 15000,
        interval: 10,
      });
      expect(budget.usedBytes()).toBe(8192);

      const secondJob = await makeJob('concurrent-second');
      const second = await runtime.runPromiseExit(
        RenditionProcessor.use((processor) => processor.process(secondJob))
      );
      expect(Exit.isFailure(second)).toBe(true);
      expect(JSON.stringify(second)).toContain('"bound":"capacity"');
      expect(renditionWorkers()).toHaveLength(1);
    } finally {
      storage.open();
    }
    const firstExit = await first;
    if (Exit.isFailure(firstExit) || firstExit.value.kind !== 'processed')
      throw new Error('Expected processed output');
    const held = firstExit.value;
    expect(budget.usedBytes()).toBe(held.facts.byteLength);
    expect(held.facts.byteLength).toBeLessThan(8192);
    await runtime.runPromise(held.close());
    expect(budget.usedBytes()).toBe(0);
    expect(await readdir(stagingDir)).toEqual([]);
  });

  it('allows small output within remaining staging budget while failing larger output with capacity', async () => {
    const { runtime, budget, stagingDir } = await harness({
      maxFiles: 1,
      maxStagedBytes: 8192,
    });
    const smallJob = await makeJob('small-within-remaining');
    const held = await runtime.runPromise(
      RenditionProcessor.use((processor) => processor.process(smallJob))
    );
    if (held.kind !== 'processed') throw new Error('Expected processed output');
    expect(budget.usedBytes()).toBe(held.facts.byteLength);

    const largeJob = await makeJob('exceeds-remaining-budget', { body: await noisyJpeg() });
    const rejected = await runtime.runPromiseExit(
      RenditionProcessor.use((processor) => processor.process(largeJob))
    );
    expect(Exit.isFailure(rejected)).toBe(true);
    expect(JSON.stringify(rejected)).toContain('"bound":"capacity"');
    expect(budget.usedBytes()).toBe(held.facts.byteLength);
    expect(await readdir(stagingDir)).toHaveLength(1);

    await runtime.runPromise(held.close());
    expect(budget.usedBytes()).toBe(0);
    expect(await readdir(stagingDir)).toEqual([]);
  });

  it('still reports output-limit-exceeded when job maxOutputBytes is reached inside staging headroom', async () => {
    const { runtime, budget, stagingDir } = await harness({
      maxFiles: 1,
      maxStagedBytes: 64 * 1024,
    });
    const job = await makeJob('over-job-cap', { maxOutputBytes: 128 });
    const result = await runtime.runPromise(
      RenditionProcessor.use((processor) => processor.process(job))
    );
    expect(result).toEqual({ kind: 'output-limit-exceeded' });
    expect(budget.usedBytes()).toBe(0);
    expect(await readdir(stagingDir)).toEqual([]);
  });
});
