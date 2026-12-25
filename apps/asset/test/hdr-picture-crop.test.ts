import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { createStagedByteBudget, pictureCropLayer } from '../src/adapters/sources/index.js';
import {
  PictureCrop,
  type PictureCropRegion,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import {
  compareAppearance,
  cropSquare,
  decodeTransfer,
  hdrChart,
  mapColor,
  type Raster,
  resample,
  turnAndMirror,
} from './fixtures/hdr-color.js';
import { type Chart, chartSource, pq10 } from './fixtures/hdr-processing.js';
import { decodeAvif, hdrToolchainDir, markQualifiedBuild } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** The fixture-class limits of the same-transfer path (see hdr-avif-processor.test.ts). */
const thresholds = {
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
} as const;

async function cropper(
  toolchainDir: string | undefined = hdrToolchainDir,
  timeoutMs = 60000,
  maxStagedBytes = 268435456
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-crop-test-'));
  scratch.push(stagingDir);
  const stagedBudget = createStagedByteBudget(maxStagedBytes);
  const runtime = ManagedRuntime.make(
    pictureCropLayer({
      timeoutMs,
      stagedBudget,
      stagingDir,
      ...(toolchainDir ? { hdrToolchainDir: toolchainDir } : {}),
    }).pipe(Layer.provide(nativeWorkLayer()))
  );
  return { runtime, stagingDir, stagedBudget };
}

function facts(body: Buffer, chart: Chart, size: Pick<Raster, 'width' | 'height'>): SourceFacts {
  return {
    model: `hdr-${chart.transfer}-avif`,
    mimeType: 'image/avif',
    width: size.width,
    height: size.height,
    hasAlpha: chart.alpha,
    orientation: 1,
    byteLength: body.length,
    digest: createHash('sha256').update(body).digest('hex'),
  };
}

const crop = (
  runtime: Awaited<ReturnType<typeof cropper>>['runtime'],
  body: Buffer,
  sourceFacts: SourceFacts,
  region: PictureCropRegion,
  maxOutputBytes = 5242880
) =>
  runtime.runPromise(
    PictureCrop.use((port) =>
      port.crop({
        bytes: (async function* () {
          yield body;
        })(),
        facts: sourceFacts,
        region,
        size: 512,
        maxOutputBytes,
      })
    )
  );

const toLight = (signal: Raster, chart: Chart) =>
  mapColor(signal, (rgb) => decodeTransfer(chart.transfer, chart.gamut, rgb));

/** A 96 x 64 chart: the region below is its 48-pixel square at (24, 8). */
const quarter = { x: 0.25, y: 0.125, width: 0.5, height: 0.75 };

/** A qualified build whose tools never finish. */
async function stalledTools() {
  const stalled = await mkdtemp(join(tmpdir(), 'hdr-crop-stalled-'));
  scratch.push(stalled);
  await mkdir(join(stalled, 'bin'));
  await markQualifiedBuild(stalled);
  for (const tool of ['avifdec', 'avifenc', 'ffmpeg']) {
    await writeFile(join(stalled, 'bin', tool), '#!/bin/sh\nexec /bin/sleep 1000\n');
    await chmod(join(stalled, 'bin', tool), 0o755);
  }
  return stalled;
}

describe('native canonical picture crop', drivenAdapterIntegrationTests, () => {
  it.each([
    { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true },
    { transfer: 'hlg', gamut: 'p3', bits: 12, alpha: false },
  ] satisfies Chart[])(
    'enlarges a $transfer crop to the canonical square and keeps its appearance',
    async (chart) => {
      const { runtime, stagingDir, stagedBudget } = await cropper();
      try {
        const body = await chartSource(chart);
        const source = toLight((await decodeAvif(body)).signal, chart);
        const result = await crop(runtime, body, facts(body, chart, source), quarter);
        if (result.kind !== 'cropped') throw new Error(`Expected a crop, got ${result.kind}`);
        expect(result.facts).toEqual({
          model: `hdr-${chart.transfer}-avif`,
          mimeType: 'image/avif',
          width: 512,
          height: 512,
          hasAlpha: chart.alpha,
          orientation: 1,
          byteLength: result.bytes.length,
          digest: createHash('sha256').update(result.bytes).digest('hex'),
        });
        const output = Buffer.from(result.bytes);
        const decoded = await decodeAvif(output);
        expect(decoded.info).toContain('Resolution     : 512x512');
        expect(decoded.info).toContain(`Bit Depth      : ${chart.bits}`);
        expect(decoded.info).toContain(`Transfer Char. : ${chart.transfer === 'pq' ? 16 : 18}`);
        expect(decoded.info).toContain(`Color Primaries: ${chart.gamut === 'p3' ? 12 : 9}`);
        expect(decoded.info).toContain('Transformations: None');
        expect(decoded.info).toContain('XMP Metadata   : Absent');
        expect(decoded.info).toContain('Exif Metadata  : Absent');
        expect(decoded.info).toContain('ICC Profile    : Absent');
        expect(output.includes('HDR-FIXTURE-PRIVATE')).toBe(false);
        expect(output.includes('GPSLatitude')).toBe(false);
        const appearance = compareAppearance(
          resample(cropSquare(source, 24, 8, 48), 512, 512),
          toLight(decoded.signal, chart),
          chart.gamut,
          thresholds[chart.bits]
        );
        expect(appearance.failures).toEqual([]);
        expect(await readdir(stagingDir)).toEqual([]);
        expect(stagedBudget.usedBytes()).toBe(0);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it('reduces a crop larger than the canonical square', async () => {
    const { runtime } = await cropper();
    try {
      const chart = { ...pq10, alpha: true };
      const large = resample(hdrChart(true), 1152, 768);
      const body = await chartSource(chart, 0, true, {}, large);
      const source = toLight((await decodeAvif(body)).signal, chart);
      const result = await crop(runtime, body, facts(body, chart, source), {
        x: 192 / 1152,
        y: 0,
        width: 768 / 1152,
        height: 1,
      });
      if (result.kind !== 'cropped') throw new Error(`Expected a crop, got ${result.kind}`);
      const decoded = await decodeAvif(Buffer.from(result.bytes));
      const appearance = compareAppearance(
        resample(cropSquare(source, 192, 0, 768), 512, 512),
        toLight(decoded.signal, chart),
        chart.gamut,
        thresholds[10]
      );
      expect(appearance.failures).toEqual([]);
      expect(appearance.maxAlphaError).toBeLessThanOrEqual(2 / 1023);
    } finally {
      await runtime.dispose();
    }
  });

  it.each([
    { irot: 1, mirror: 'none' },
    { irot: 3, mirror: 'left-right' },
    { irot: 2, mirror: 'top-bottom' },
  ] as const)(
    'crops a picture rotated $irot and mirrored $mirror where it is displayed',
    async ({ irot, mirror }) => {
      const { runtime } = await cropper();
      try {
        const upright = toLight((await decodeAvif(await chartSource(pq10))).signal, pq10);
        const displayed = turnAndMirror(upright, irot, mirror);
        const body = await chartSource(pq10, 0, true, {
          irot,
          ...(mirror === 'none' ? {} : { imir: mirror === 'top-bottom' ? 0 : 1 }),
        });
        const left = Math.round(displayed.width / 4);
        const result = await crop(runtime, body, facts(body, pq10, displayed), {
          x: left / displayed.width,
          y: 8 / displayed.height,
          width: 32 / displayed.width,
          height: 32 / displayed.height,
        });
        if (result.kind !== 'cropped') throw new Error(`Expected a crop, got ${result.kind}`);
        expect(result.facts).toMatchObject({ width: 512, height: 512, orientation: 1 });
        const decoded = await decodeAvif(Buffer.from(result.bytes));
        expect(decoded.info).toContain('Transformations: None');
        const appearance = compareAppearance(
          resample(cropSquare(displayed, left, 8, 32), 512, 512),
          toLight(decoded.signal, pq10),
          pq10.gamut,
          thresholds[10]
        );
        expect(appearance.failures).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it('rejects a region that is not a square part of the picture without running a tool', async () => {
    const { runtime, stagingDir } = await cropper();
    try {
      const body = await chartSource(pq10);
      const source = facts(body, pq10, { width: 96, height: 64 });
      for (const region of [
        { x: 0, y: 0, width: 0.5, height: 0.5 },
        { x: 0.75, y: 0, width: 0.5, height: 0.75 },
        { x: 0, y: 0, width: 0, height: 0 },
        { x: Number.NaN, y: 0, width: 0.5, height: 0.75 },
      ])
        expect(await crop(runtime, body, source, region)).toEqual({ kind: 'invalid-crop' });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('crops only the HDR models of the running build', async () => {
    const withTools = await cropper();
    const withoutTools = await cropper('');
    try {
      const body = await chartSource(pq10);
      const hdr = facts(body, pq10, { width: 96, height: 64 });
      const sdr = { ...hdr, model: 'sdr-webp', mimeType: 'image/webp' };
      const supports = (target: typeof withTools, candidate: SourceFacts) =>
        target.runtime.runPromise(
          PictureCrop.use((port) => Effect.succeed(port.supports(candidate)))
        );
      expect(await supports(withTools, hdr)).toBe(true);
      expect(await supports(withTools, sdr)).toBe(false);
      expect(await supports(withTools, { ...hdr, width: 4096, height: 4097 })).toBe(false);
      expect(await supports(withoutTools, hdr)).toBe(false);
      expect(await crop(withTools.runtime, body, sdr, quarter)).toEqual({
        kind: 'unsupported-source-model',
      });
      expect(await crop(withoutTools.runtime, body, hdr, quarter)).toEqual({
        kind: 'unsupported-source-model',
      });
    } finally {
      await withTools.runtime.dispose();
      await withoutTools.runtime.dispose();
    }
  });

  it('refuses a picture whose bytes are not the model its facts state', async () => {
    const { runtime, stagingDir } = await cropper();
    try {
      const hlg = await chartSource({ ...pq10, transfer: 'hlg' });
      const failed = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield hlg;
            })(),
            facts: facts(hlg, pq10, { width: 96, height: 64 }),
            region: quarter,
            size: 512,
            maxOutputBytes: 5242880,
          })
        ).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ operation: 'crop-picture', persistent: true });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports a result beyond the byte limit', async () => {
    const { runtime, stagingDir } = await cropper();
    try {
      const body = await chartSource(pq10);
      const source = facts(body, pq10, { width: 96, height: 64 });
      expect(await crop(runtime, body, source, quarter, 64)).toEqual({
        kind: 'output-limit-exceeded',
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses a picture that needs more scratch than the whole budget', async () => {
    const { runtime } = await cropper(hdrToolchainDir, 60000, 1024);
    try {
      const body = await chartSource(pq10);
      const source = facts(body, pq10, { width: 96, height: 64 });
      expect(await crop(runtime, body, source, quarter, 5242880)).toEqual({
        kind: 'processing-limit-exceeded',
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('ends a crop at its deadline, reaps the tool and removes its scratch', async () => {
    const { runtime, stagingDir, stagedBudget } = await cropper(await stalledTools(), 400);
    try {
      const body = await chartSource(pq10);
      const source = facts(body, pq10, { width: 96, height: 64 });
      await expect(crop(runtime, body, source, quarter, 5242880)).rejects.toMatchObject({
        operation: 'crop-picture',
        bound: 'deadline',
      });
      expect(await readdir(stagingDir)).toEqual([]);
      expect(stagedBudget.usedBytes()).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('calls a crop busy when it reaches its deadline without a native slot', async () => {
    const { runtime } = await cropper(await stalledTools(), 400);
    try {
      const body = await chartSource(pq10);
      const source = facts(body, pq10, { width: 96, height: 64 });
      const attempt = () => crop(runtime, body, source, quarter, 5242880);
      // Two crops take both native slots, so the third only waits.
      const ended = await Promise.allSettled([attempt(), attempt(), attempt()]);
      expect(ended.map((crop) => crop.status === 'rejected' && crop.reason.bound)).toEqual([
        'deadline',
        'deadline',
        'capacity',
      ]);
    } finally {
      await runtime.dispose();
    }
  });
});
