import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeWork, nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  type RenditionProcessingJob,
  type SourceBytesPort,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import {
  compareAppearance,
  cropCenter,
  decodeTransfer,
  encodeTransfer,
  hdrChart,
  mapColor,
  resample,
  type Gamut,
  type Raster,
  type Thresholds,
  type Transfer,
} from './fixtures/hdr-color.js';
import { decodeAvif, encodeAvif, hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const primaries = { p3: 12, rec2020: 9 } as const;
const transfers = { pq: 16, hlg: 18 } as const;

/** Fixture-class limits fixed before any measurement of this path, from the accepted research
 * gates for synthetic PQ and HLG charts: a coded depth keeps 95% of every luminance region
 * within its Delta E ITP limit, and no sample may exceed the maximum. */
const thresholds: Readonly<Record<8 | 10 | 12, Thresholds>> = {
  8: {
    deltaEMean: 1.5,
    deltaEP95: 3,
    deltaEMax: 8,
    luminanceRelativeP95: 0.08,
    luminanceFloorNits: 0.1,
  },
  10: {
    deltaEMean: 0.75,
    deltaEP95: 1.5,
    deltaEMax: 4,
    luminanceRelativeP95: 0.035,
    luminanceFloorNits: 0.025,
  },
  12: {
    deltaEMean: 0.5,
    deltaEP95: 1,
    deltaEMax: 3,
    luminanceRelativeP95: 0.025,
    luminanceFloorNits: 0.01,
  },
};

const stored = new Map<string, Buffer>();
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
        close: () => Effect.void,
        closed: Effect.void,
      });
    }),
};

async function createRuntime(
  toolchainDir: string | undefined = hdrToolchainDir,
  timeoutMs = 60000,
  maxFiles = 2
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-avif-test-staging-'));
  stagingDirs.push(stagingDir);
  const native = nativeWorkLayer({ maxFiles, maxBackgroundFiles: 1 });
  const runtime = ManagedRuntime.make(
    Layer.merge(
      renditionProcessorLayer({
        timeoutMs,
        stagingDir,
        ...(toolchainDir ? { hdrToolchainDir: toolchainDir } : {}),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            native,
            Layer.succeed(SourceBytes, sourceBytes),
            Layer.succeed(MaterializedBytes, controlledMaterializedBytes(new Map()))
          )
        )
      ),
      native
    )
  );
  return { runtime, stagingDir };
}

/** A toolchain of the qualified revision whose first tool records its process and never
 * finishes, so a test can observe that process being killed. */
async function stalledToolchain() {
  const dir = await mkdtemp(join(tmpdir(), 'hdr-stalled-toolchain-'));
  stagingDirs.push(dir);
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'revision'), 'hdr-toolchain-1\n');
  for (const tool of ['avifdec', 'avifenc', 'ffmpeg']) {
    const path = join(dir, 'bin', tool);
    await writeFile(path, `#!/bin/sh\necho $$ > '${join(dir, 'pid')}'\nexec /bin/sleep 1000\n`);
    await chmod(path, 0o755);
  }
  const toolProcess = () =>
    vi.waitFor(
      async () => {
        const pid = Number.parseInt(await readFile(join(dir, 'pid'), 'utf8'), 10);
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 5000, interval: 10 }
    );
  return { dir, toolProcess };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface Chart {
  readonly transfer: Transfer;
  readonly gamut: Gamut;
  readonly bits: 8 | 10 | 12;
  readonly alpha: boolean;
}

async function chartSource(chart: Chart, matrix = 0, fullRange = true) {
  const light = hdrChart(chart.alpha);
  const signal = mapColor(light, (rgb) => encodeTransfer(chart.transfer, chart.gamut, rgb));
  return encodeAvif(signal, {
    primaries: primaries[chart.gamut],
    transfer: transfers[chart.transfer],
    matrix,
    bits: chart.bits,
    alpha: chart.alpha,
    fullRange,
    privateMetadata: true,
  });
}

function job(
  sourceId: string,
  body: Buffer,
  chart: Chart,
  target: Pick<RenditionProcessingJob, 'width' | 'height' | 'framing'>
): RenditionProcessingJob {
  stored.set(sourceId, body);
  return {
    assetId: 'asset_hdr',
    sourceId,
    sourceFacts: {
      model: 'hdr-avif',
      mimeType: 'image/avif',
      width: 96,
      height: 64,
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      hasAlpha: chart.alpha,
      orientation: 1,
    },
    path: 'hdr-resize',
    format: 'avif',
    mimeType: 'image/avif',
    ...target,
    contentWidth: target.width,
    contentHeight: target.height,
    motion: 'static',
    range: 'hdr',
    gamut: chart.gamut,
    depth: { kind: 'single', bits: chart.bits },
    alpha: chart.alpha ? 'fractional' : 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    maxOutputBytes: 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
  };
}

async function drain(bytes: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of bytes) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const toLight = (signal: Raster, chart: Chart) =>
  mapColor(signal, (rgb) => decodeTransfer(chart.transfer, chart.gamut, rgb));

const geometries = [
  { name: 'proportional', width: 57, height: 38, framing: 'proportional' },
  { name: 'cover', width: 40, height: 40, framing: 'cover' },
  { name: 'fill', width: 40, height: 48, framing: 'fill' },
] as const;

/** The independent reference at matched geometry: the Source as dav1d decodes it, resampled in
 * display-linear light. */
function reference(light: Raster, geometry: (typeof geometries)[number]) {
  if (geometry.framing !== 'cover') return resample(light, geometry.width, geometry.height);
  const scale = Math.max(geometry.width / light.width, geometry.height / light.height);
  const scaled = resample(
    light,
    Math.max(geometry.width, Math.round(light.width * scale)),
    Math.max(geometry.height, Math.round(light.height * scale))
  );
  return cropCenter(scaled, geometry.width, geometry.height);
}

const charts: Chart[] = (['pq', 'hlg'] as const).flatMap((transfer) =>
  (['p3', 'rec2020'] as const).flatMap((gamut) =>
    ([8, 10, 12] as const).flatMap((bits) =>
      [false, true].map((alpha) => ({ transfer, gamut, bits, alpha }))
    )
  )
);

describe('native same-transfer HDR AVIF processing', drivenAdapterIntegrationTests, () => {
  it.each(charts)(
    'keeps $transfer $gamut $bits-bit appearance, signaling and alpha=$alpha across changed geometry',
    async (chart) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = toLight((await decodeAvif(body)).signal, chart);
        for (const geometry of geometries) {
          const id = `${chart.transfer}-${chart.gamut}-${chart.bits}-${chart.alpha}-${geometry.name}`;
          const result = await runtime.runPromise(
            RenditionProcessor.use((p) => p.process(job(id, body, chart, geometry)))
          );
          if (result.kind !== 'processed') throw new Error(`Expected processed ${id}`);
          const bytes = await drain(result.bytes);
          await runtime.runPromise(result.closed);
          expect(result.facts, id).toEqual({
            width: geometry.width,
            height: geometry.height,
            format: 'avif',
            mimeType: 'image/avif',
            byteLength: bytes.length,
            digest: createHash('sha256').update(bytes).digest('hex'),
            motion: 'static',
            range: 'hdr',
            gamut: chart.gamut,
            depth: { kind: 'single', bits: chart.bits },
            alpha: chart.alpha ? 'fractional' : 'opaque',
            orientation: 1,
          });
          const decoded = await decodeAvif(bytes);
          expect(decoded.info, id).toContain(
            `Resolution     : ${geometry.width}x${geometry.height}`
          );
          expect(decoded.info, id).toContain(`Bit Depth      : ${chart.bits}`);
          expect(decoded.info, id).toContain(`Color Primaries: ${primaries[chart.gamut]}`);
          expect(decoded.info, id).toContain(`Transfer Char. : ${transfers[chart.transfer]}`);
          expect(decoded.info, id).toContain('Matrix Coeffs. : 0');
          expect(decoded.info, id).toContain('Range          : Full');
          expect(decoded.info, id).toContain(
            `Alpha          : ${chart.alpha ? 'Not premultiplied' : 'Absent'}`
          );
          expect(decoded.info, id).toContain('Gain map       : Absent');
          expect(decoded.info, id).toContain('XMP Metadata   : Absent');
          expect(decoded.info, id).toContain('Exif Metadata  : Absent');
          expect(decoded.info, id).toContain('ICC Profile    : Absent');
          expect(bytes.includes('HDR-FIXTURE-PRIVATE-CAMERA'), id).toBe(false);
          expect(bytes.includes('GPSLatitude'), id).toBe(false);
          const appearance = compareAppearance(
            reference(source, geometry),
            toLight(decoded.signal, chart),
            chart.gamut,
            thresholds[chart.bits]
          );
          expect(appearance.failures, id).toEqual([]);
          expect(appearance.maxAlphaError, id).toBeLessThanOrEqual(2 / (2 ** chart.bits - 1));
        }
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it.each([
    { matrix: 9, fullRange: true, range: 'Full' },
    { matrix: 9, fullRange: false, range: 'Limited' },
    { matrix: 1, fullRange: true, range: 'Full' },
    { matrix: 6, fullRange: false, range: 'Limited' },
  ])(
    'writes back matrix $matrix at $range range without leaving the fidelity limits',
    async ({ matrix, fullRange, range }) => {
      const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };
      const { runtime } = await createRuntime();
      try {
        const body = await chartSource(chart, matrix, fullRange);
        const source = toLight((await decodeAvif(body)).signal, chart);
        const geometry = geometries[0];
        const result = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process(job(`matrix-${matrix}-${range}`, body, chart, geometry))
          )
        );
        if (result.kind !== 'processed') throw new Error('Expected processed');
        const decoded = await decodeAvif(await drain(result.bytes));
        expect(decoded.info).toContain(`Matrix Coeffs. : ${matrix}`);
        expect(decoded.info).toContain(`Range          : ${range}`);
        expect(decoded.info).toContain('Format         : YUV444');
        const appearance = compareAppearance(
          reference(source, geometry),
          toLight(decoded.signal, chart),
          chart.gamut,
          thresholds[chart.bits]
        );
        expect(appearance.failures).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  const pq10: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: false };
  const half = { width: 48, height: 32, framing: 'proportional' } as const;

  it('kills and reaps the running tool on cancellation, frees its native slot and cleans staging', async () => {
    const stalled = await stalledToolchain();
    const { runtime, stagingDir } = await createRuntime(stalled.dir, 60000, 1);
    try {
      const body = await chartSource(pq10);
      const fiber = runtime.runFork(
        RenditionProcessor.use((p) => p.process(job('cancelled', body, pq10, half)))
      );
      const pid = await stalled.toolProcess();
      expect(alive(pid)).toBe(true);
      await runtime.runPromise(Fiber.interrupt(fiber));
      expect(alive(pid)).toBe(false);
      await runtime.runPromise(
        NativeWork.use((native) => native.run('foreground', Effect.void)).pipe(
          Effect.timeout('2 seconds')
        )
      );
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('kills and reaps the running tool at the deadline with a typed failure', async () => {
    const stalled = await stalledToolchain();
    const { runtime, stagingDir } = await createRuntime(stalled.dir, 400);
    try {
      const body = await chartSource(pq10);
      const pending = runtime.runPromiseExit(
        RenditionProcessor.use((p) => p.process(job('deadline', body, pq10, half)))
      );
      const pid = await stalled.toolProcess();
      const exit = await pending;
      if (!Exit.isFailure(exit)) throw new Error('Expected a deadline failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        cause: 'timeout',
        bound: 'deadline',
      });
      expect(Cause.squash(exit.cause)).not.toHaveProperty('persistent');
      expect(alive(pid)).toBe(false);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('kills and reaps the running tool on shutdown and cleans staging', async () => {
    const stalled = await stalledToolchain();
    const { runtime, stagingDir } = await createRuntime(stalled.dir);
    const body = await chartSource(pq10);
    const pending = runtime.runPromiseExit(
      RenditionProcessor.use((p) => p.process(job('shutdown', body, pq10, half)))
    );
    const pid = await stalled.toolProcess();
    await runtime.dispose();
    expect(Exit.isFailure(await pending)).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(await readdir(stagingDir)).toEqual([]);
  });

  it('reports output beyond the encoded cap and removes its staging', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const body = await chartSource(pq10);
      const result = await runtime.runPromise(
        RenditionProcessor.use((p) =>
          p.process({ ...job('capped', body, pq10, half), maxOutputBytes: 64 })
        )
      );
      expect(result).toEqual({ kind: 'output-limit-exceeded' });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects Source bytes that differ from their facts as a persistent failure', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const base = job('tampered', await chartSource(pq10), pq10, half);
      const failed = await runtime.runPromise(
        RenditionProcessor.use((p) =>
          p.process({ ...base, sourceFacts: { ...base.sourceFacts, digest: 'f'.repeat(64) } })
        ).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ operation: 'resize-rendition', persistent: true });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects a Source whose actual encoding is not the one its job describes', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const eightBit = await chartSource({ ...pq10, bits: 8 });
      const sdr = await encodeAvif(hdrChart(false), {
        primaries: 1,
        transfer: 13,
        matrix: 0,
        bits: 10,
        alpha: false,
      });
      for (const [id, body] of [
        ['wrong-depth', eightBit],
        ['sdr-transfer', sdr],
      ] as const) {
        const failed = await runtime.runPromise(
          RenditionProcessor.use((p) => p.process(job(id, body, pq10, half))).pipe(Effect.flip)
        );
        expect(failed, id).toMatchObject({ operation: 'resize-rendition', persistent: true });
      }
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('leaves HDR unqualified and refuses its jobs without the qualified toolchain build', async () => {
    const otherBuild = await mkdtemp(join(tmpdir(), 'hdr-other-toolchain-'));
    stagingDirs.push(otherBuild);
    await writeFile(join(otherBuild, 'revision'), 'hdr-toolchain-0\n');
    const body = await chartSource(pq10);
    const hdrJob = job('no-toolchain', body, pq10, half);
    const supplementary = {
      range: 'hdr',
      gamut: 'rec2020',
      depth: { kind: 'single', bits: 10 },
      alpha: 'opaque',
    } as const;
    const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };
    for (const dir of [undefined, otherBuild]) {
      const { runtime } = await createRuntime(dir ?? '');
      try {
        const processor = await runtime.runPromise(
          RenditionProcessor.use((p) => Effect.succeed(p))
        );
        expect(processor.qualification.outputs(hdrJob.sourceFacts, supplementary, limits)).toEqual(
          []
        );
        const failed = await runtime.runPromise(processor.process(hdrJob).pipe(Effect.flip));
        expect(failed).toMatchObject({ operation: 'unsupported-path', persistent: true });
      } finally {
        await runtime.dispose();
      }
    }
    const { runtime } = await createRuntime();
    try {
      const processor = await runtime.runPromise(RenditionProcessor.use((p) => Effect.succeed(p)));
      expect(
        processor.qualification.outputs(hdrJob.sourceFacts, supplementary, limits)
      ).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  });
});
