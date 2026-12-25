import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RenditionProcessor,
  type RenditionProcessingJob,
} from '../src/capabilities/sources/index.js';
import {
  compareAppearance,
  cropCenter,
  decodeTransfer,
  hdrChart,
  mapColor,
  type Raster,
  resample,
} from './fixtures/hdr-color.js';
import {
  type Chart,
  chartSource,
  createRuntime,
  drain,
  job,
  removeHdrScratch,
} from './fixtures/hdr-processing.js';
import { decodeAvif } from './fixtures/hdr-tools.js';
import {
  evaluateSdrToneMap,
  referenceSrgb,
  sdrThresholds,
  srgbToRec2020Light,
} from './fixtures/sdr-tone.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

type SdrBits = 8 | 10 | 12;
type Geometry = Pick<RenditionProcessingJob, 'width' | 'height' | 'framing'>;

const sdrJob = (
  id: string,
  body: Buffer,
  chart: Chart,
  geometry: Geometry,
  bits: SdrBits
): RenditionProcessingJob => ({
  ...job(id, body, chart, geometry),
  path: 'hdr-to-sdr',
  range: 'sdr',
  gamut: 'srgb',
  gamutOperation: 'convert',
  depth: { kind: 'single', bits },
});

const toLight = (signal: Raster, chart: Chart) =>
  mapColor(signal, (rgb) => decodeTransfer(chart.transfer, chart.gamut, rgb));

const wholeFrame = { width: 96, height: 64, framing: 'proportional' } as const;
const geometries = [
  { name: 'proportional', width: 57, height: 38, framing: 'proportional' },
  { name: 'cover', width: 40, height: 40, framing: 'cover' },
  { name: 'fill', width: 40, height: 48, framing: 'fill' },
] as const;

/** The Source resampled in display-linear light, as the reference for a changed geometry. */
function resampled(light: Raster, geometry: (typeof geometries)[number]) {
  if (geometry.framing !== 'cover') return resample(light, geometry.width, geometry.height);
  const scale = Math.max(geometry.width / light.width, geometry.height / light.height);
  const scaled = resample(
    light,
    Math.max(geometry.width, Math.round(light.width * scale)),
    Math.max(geometry.height, Math.round(light.height * scale))
  );
  return cropCenter(scaled, geometry.width, geometry.height);
}

async function process(
  runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
  request: RenditionProcessingJob
) {
  const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(request)));
  if (result.kind !== 'processed') throw new Error(`Expected processed ${request.sourceId}`);
  const bytes = await drain(result.bytes);
  await runtime.runPromise(result.closed);
  return { facts: result.facts, bytes, decoded: await decodeAvif(bytes) };
}

const transfers = ['pq', 'hlg'] as const;
const gamuts = ['p3', 'rec2020'] as const;
/** The one depth that holds near-black tones within the tone policy. */
const output = 12;

/** The tone policy is read from 12-bit Sources. Coarser Sources move the chart's highlight
 * steps enough that the reference itself leaves the policy; they are held to the reference
 * below instead. */
const toneCharts: Chart[] = transfers.flatMap((transfer) =>
  gamuts.map((gamut) => ({ transfer, gamut, bits: 12, alpha: false }))
);

const charts: Chart[] = transfers.flatMap((transfer) =>
  gamuts.flatMap((gamut) =>
    ([8, 10, 12] as const).flatMap((bits) =>
      [false, true].map((alpha) => ({ transfer, gamut, bits, alpha }))
    )
  )
);

describe('native HDR to SDR AVIF processing', drivenAdapterIntegrationTests, () => {
  it.each(toneCharts)('grades $transfer $gamut into sRGB within the tone policy', async (chart) => {
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const source = toLight((await decodeAvif(body)).signal, chart);
      const { decoded } = await process(runtime, sdrJob('tone', body, chart, wholeFrame, output));
      const measured = evaluateSdrToneMap(
        source,
        decoded.signal,
        chart.gamut,
        referenceSrgb(source, chart.gamut)
      );
      expect(measured.failures, JSON.stringify(measured.measurements)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('clips light above the graded peak to white instead of regrading the picture', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 12, alpha: false };
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(chart, 0, true, { clli: [4000, 400] }, hdrChart(false, 4000));
      const source = toLight((await decodeAvif(body)).signal, chart);
      const { decoded } = await process(runtime, sdrJob('peak', body, chart, wholeFrame, output));
      const appearance = compareAppearance(
        srgbToRec2020Light(referenceSrgb(source, chart.gamut)),
        srgbToRec2020Light(decoded.signal),
        'rec2020',
        sdrThresholds
      );
      expect(appearance.failures).toEqual([]);
      // The last column of the neutral ramp holds 4000 cd/m2.
      const brightest = [...decoded.signal.data.subarray(95 * 4, 95 * 4 + 3)];
      expect(Math.min(...brightest)).toBeGreaterThan(0.999);
    } finally {
      await runtime.dispose();
    }
  });

  it.each(charts)(
    'maps $bits-bit $transfer $gamut alpha=$alpha to sRGB across changed geometry',
    async (chart) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const body = await chartSource(chart);
        expect(body.includes('HDR-FIXTURE-PRIVATE-EXIF')).toBe(true);
        const source = toLight((await decodeAvif(body)).signal, chart);
        for (const geometry of geometries) {
          const id = `${chart.transfer}-${chart.gamut}-${chart.bits}-${chart.alpha}-${geometry.name}`;
          const { facts, bytes, decoded } = await process(
            runtime,
            sdrJob(id, body, chart, geometry, output)
          );
          expect(facts, id).toEqual({
            width: geometry.width,
            height: geometry.height,
            format: 'avif',
            mimeType: 'image/avif',
            byteLength: bytes.length,
            digest: createHash('sha256').update(bytes).digest('hex'),
            motion: 'static',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: output },
            alpha: chart.alpha ? 'fractional' : 'opaque',
            orientation: 1,
          });
          for (const line of [
            `Resolution     : ${geometry.width}x${geometry.height}`,
            `Bit Depth      : ${output}`,
            'Color Primaries: 1',
            'Transfer Char. : 13',
            'Matrix Coeffs. : 6',
            'Range          : Full',
            `Alpha          : ${chart.alpha ? 'Not premultiplied' : 'Absent'}`,
            'Gain map       : Absent',
            'XMP Metadata   : Absent',
            'Exif Metadata  : Absent',
            'ICC Profile    : Absent',
          ])
            expect(decoded.info, id).toContain(line);
          expect(bytes.includes('HDR-FIXTURE-PRIVATE-CAMERA'), id).toBe(false);
          expect(bytes.includes('GPSLatitude'), id).toBe(false);
          expect(bytes.includes('HDR-FIXTURE-PRIVATE-EXIF'), id).toBe(false);
          const appearance = compareAppearance(
            srgbToRec2020Light(referenceSrgb(resampled(source, geometry), chart.gamut)),
            srgbToRec2020Light(decoded.signal),
            'rec2020',
            sdrThresholds
          );
          expect(appearance.failures, id).toEqual([]);
          expect(appearance.maxAlphaError, id).toBeLessThanOrEqual(2 / (2 ** output - 1));
        }
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );
});
