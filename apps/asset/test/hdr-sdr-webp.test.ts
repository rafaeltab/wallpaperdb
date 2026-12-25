import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RenditionProcessor,
  type RenditionProcessingJob,
} from '../src/capabilities/sources/index.js';
import { compareAppearance } from './fixtures/hdr-color.js';
import {
  type Chart,
  chartSource,
  createRuntime,
  job,
  removeHdrScratch,
} from './fixtures/hdr-processing.js';
import { decodeAvif } from './fixtures/hdr-tools.js';
import {
  chartLight,
  codes,
  gammaDecoded,
  processed,
  resampledLight,
  sdrGeometries,
  srgbEncode,
  unroundedGrade,
} from './fixtures/sdr-grade.js';
import {
  evaluateSdrToneMap,
  referenceSrgb,
  sdrThresholds,
  srgbToRec2020Light,
} from './fixtures/sdr-tone.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

type Geometry = Pick<RenditionProcessingJob, 'width' | 'height' | 'framing'>;

const webpJob = (
  id: string,
  body: Buffer,
  chart: Chart,
  geometry: Geometry
): RenditionProcessingJob => ({
  ...job(id, body, chart, geometry),
  path: 'hdr-to-sdr',
  format: 'webp',
  mimeType: 'image/webp',
  range: 'sdr',
  gamut: 'srgb',
  gamutOperation: 'convert',
  depth: { kind: 'single', bits: 8 },
});

interface IccTag {
  readonly type: string;
  readonly body: Buffer;
}
function iccTags(profile: Buffer) {
  const tags = new Map<string, IccTag>();
  for (let index = 0; index < profile.readUInt32BE(128); index++) {
    const entry = 132 + index * 12;
    const offset = profile.readUInt32BE(entry + 4);
    const body = profile.subarray(offset, offset + profile.readUInt32BE(entry + 8));
    tags.set(profile.toString('latin1', entry, entry + 4), {
      type: body.toString('latin1', 0, 4),
      body,
    });
  }
  return tags;
}
const fixedAt = (body: Buffer, offset: number) => body.readInt32BE(offset) / 65536;

const charts: Chart[] = (['pq', 'hlg'] as const).flatMap((transfer) =>
  (['p3', 'rec2020'] as const).flatMap((gamut) =>
    ([8, 10, 12] as const).flatMap((bits) =>
      [false, true].map((alpha) => ({ transfer, gamut, bits, alpha }))
    )
  )
);
describe('native HDR to SDR WebP processing', drivenAdapterIntegrationTests, () => {
  it.each(charts)(
    'maps $bits-bit $transfer $gamut alpha=$alpha to an 8-bit WebP within the SDR limits',
    async (chart) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = chartLight((await decodeAvif(body)).signal, chart);
        for (const geometry of sdrGeometries) {
          const id = `${chart.transfer}-${chart.gamut}-${chart.bits}-${chart.alpha}-${geometry.name}`;
          const { facts, bytes } = await processed(runtime, webpJob(id, body, chart, geometry));
          expect(facts, id).toEqual({
            width: geometry.width,
            height: geometry.height,
            format: 'webp',
            mimeType: 'image/webp',
            byteLength: bytes.length,
            digest: createHash('sha256').update(bytes).digest('hex'),
            motion: 'static',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: 8 },
            alpha: chart.alpha ? 'fractional' : 'opaque',
            orientation: 1,
          });
          const metadata = await sharp(bytes).metadata();
          expect(metadata, id).toMatchObject({
            format: 'webp',
            width: geometry.width,
            height: geometry.height,
            hasAlpha: chart.alpha,
          });
          expect(metadata.exif ?? metadata.xmp, id).toBeUndefined();
          expect(bytes.includes('HDR-FIXTURE-PRIVATE'), id).toBe(false);
          expect(bytes.includes('GPSLatitude'), id).toBe(false);
          const appearance = compareAppearance(
            srgbToRec2020Light(referenceSrgb(resampledLight(source, geometry), chart.gamut)),
            srgbToRec2020Light(await gammaDecoded(bytes)),
            'rec2020',
            sdrThresholds
          );
          expect(appearance.failures, id).toEqual([]);
          expect(appearance.maxAlphaError, id).toBeLessThanOrEqual(2 / 255);
        }
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  const toneCharts: Chart[] = (['pq', 'hlg'] as const).flatMap((transfer) =>
    (['p3', 'rec2020'] as const).map((gamut) => ({ transfer, gamut, bits: 12, alpha: false }))
  );

  // Eight bits cannot show every step of the chart's highlight ramp, so the tone policy is read
  // from the grade before rounding, and the WebP is held to that grade code by code.
  it.each(toneCharts)(
    'rounds a $transfer $gamut grade that meets the tone policy to its nearest 8-bit codes',
    async (chart) => {
      const { runtime } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = chartLight((await decodeAvif(body)).signal, chart);
        const { width, height } = source;
        const control = await unroundedGrade(body, chart, width, height);
        const signal = new Float64Array(width * height * 4).fill(1);
        for (let pixel = 0; pixel < width * height; pixel++)
          for (let ch = 0; ch < 3; ch++)
            signal[pixel * 4 + ch] = srgbEncode((control[pixel * 3 + ch] ?? 0) ** 2.2);
        const measured = evaluateSdrToneMap(
          source,
          { width, height, data: signal },
          chart.gamut,
          referenceSrgb(source, chart.gamut)
        );
        expect(measured.failures, JSON.stringify(measured.measurements)).toEqual([]);
        const { bytes } = await processed(
          runtime,
          webpJob('control', body, chart, { width, height, framing: 'proportional' })
        );
        const written = await codes(bytes);
        let worst = 0;
        for (let pixel = 0; pixel < width * height; pixel++)
          for (let ch = 0; ch < 3; ch++)
            worst = Math.max(
              worst,
              Math.abs((written.data[pixel * 4 + ch] ?? 0) - 255 * (control[pixel * 3 + ch] ?? 0))
            );
        // Half a code is the rounding itself.
        expect(worst).toBeLessThanOrEqual(0.51);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it('declares the 2.2 power transfer of its samples in an ICC profile a reader applies', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 12, alpha: false };
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const { bytes } = await processed(
        runtime,
        webpJob('profile', body, chart, { width: 96, height: 64, framing: 'proportional' })
      );
      const profile = (await sharp(bytes).metadata()).icc;
      if (!profile) throw new Error('Expected an ICC profile');
      expect(profile.readUInt32BE(0)).toBe(profile.length);
      expect(profile.toString('latin1', 12, 24)).toBe('mntrRGB XYZ ');
      expect(profile.toString('latin1', 36, 40)).toBe('acsp');
      const tags = iccTags(profile);
      for (const channel of ['rTRC', 'gTRC', 'bTRC']) {
        const curve = tags.get(channel);
        expect(curve?.type).toBe('para');
        // Function type 0: light = signal ** gamma.
        expect(curve?.body.readUInt16BE(8)).toBe(0);
        expect(fixedAt(curve?.body ?? Buffer.alloc(16), 12)).toBeCloseTo(2.2, 4);
      }
      // The D50-adapted sRGB colorants every sRGB v4 profile carries.
      const colorants = {
        rXYZ: [0.43607, 0.22249, 0.01392],
        gXYZ: [0.38515, 0.71687, 0.09708],
        bXYZ: [0.14307, 0.06061, 0.7141],
        wtpt: [0.9642, 1, 0.8249],
      };
      for (const [name, expected] of Object.entries(colorants)) {
        const body_ = tags.get(name)?.body ?? Buffer.alloc(20);
        for (const [index, value] of expected.entries())
          expect(fixedAt(body_, 8 + index * 4), name).toBeCloseTo(value, 3);
      }
      // A color-managed reader that converts to sRGB lands on the picture the codes mean, and
      // not on the codes themselves: read as sRGB they would be too dark in the shadows.
      const raw = await codes(bytes);
      const managed = await sharp(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer();
      let worst = 0;
      let moved = 0;
      for (let i = 0; i < raw.data.length; i += 4)
        for (let ch = 0; ch < 3; ch++) {
          const code = raw.data[i + ch] ?? 0;
          const meant = 255 * srgbEncode((code / 255) ** 2.2);
          worst = Math.max(worst, Math.abs((managed[i + ch] ?? 0) - meant));
          moved = Math.max(moved, Math.abs((managed[i + ch] ?? 0) - code));
        }
      expect(worst).toBeLessThanOrEqual(1.5);
      expect(moved).toBeGreaterThan(4);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports an output over its byte limit without keeping it', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };
    const { runtime, stagingDir } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const request = {
        ...webpJob('limit', body, chart, { width: 96, height: 64, framing: 'proportional' }),
        maxOutputBytes: 64,
      };
      const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(request)));
      expect(result.kind).toBe('output-limit-exceeded');
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
});
