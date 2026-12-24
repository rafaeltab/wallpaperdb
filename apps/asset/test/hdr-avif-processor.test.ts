import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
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

async function createRuntime(toolchainDir: string | undefined = hdrToolchainDir) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-avif-test-staging-'));
  stagingDirs.push(stagingDir);
  const runtime = ManagedRuntime.make(
    renditionProcessorLayer({
      timeoutMs: 60000,
      stagingDir,
      ...(toolchainDir ? { hdrToolchainDir: toolchainDir } : {}),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          nativeWorkLayer({ maxFiles: 2, maxBackgroundFiles: 1 }),
          Layer.succeed(SourceBytes, sourceBytes),
          Layer.succeed(MaterializedBytes, controlledMaterializedBytes(new Map()))
        )
      )
    )
  );
  return { runtime, stagingDir };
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
});
