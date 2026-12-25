import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RenditionProcessor,
  type RenditionProcessingJob,
} from '../src/capabilities/sources/index.js';
import { compareAppearance, hdrChart, type Raster, resample } from './fixtures/hdr-color.js';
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
const whole = { width: 96, height: 64, framing: 'proportional' } as const;

const sdrJob = (
  format: 'jpg' | 'png',
  id: string,
  body: Buffer,
  chart: Chart,
  geometry: Geometry
): RenditionProcessingJob => ({
  ...job(id, body, chart, geometry),
  path: 'hdr-to-sdr',
  format,
  mimeType: format === 'jpg' ? 'image/jpeg' : 'image/png',
  range: 'sdr',
  gamut: 'srgb',
  gamutOperation: 'convert',
  depth: { kind: 'single', bits: format === 'jpg' ? 8 : 16 },
});

const encodings = (['pq', 'hlg'] as const).flatMap((transfer) =>
  (['p3', 'rec2020'] as const).flatMap((gamut) =>
    ([8, 10, 12] as const).map((bits) => ({ transfer, gamut, bits }))
  )
);
const toneCharts: Chart[] = (['pq', 'hlg'] as const).flatMap((transfer) =>
  (['p3', 'rec2020'] as const).map((gamut) => ({ transfer, gamut, bits: 12, alpha: false }))
);

/** The 16-bit codes of a PNG as written, as the sRGB signal the checks compare. */
async function png16Signal(bytes: Buffer): Promise<Raster> {
  const { data, info } = await sharp(bytes)
    .toColourspace('rgb16')
    .ensureAlpha()
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  const samples = new Uint16Array(data.buffer, data.byteOffset, data.length / 2);
  return {
    width: info.width,
    height: info.height,
    data: Float64Array.from(samples, (sample) => sample / 65535),
  };
}

/** The chunks of a PNG before its image data: type and payload. */
function leadingPngChunks(bytes: Buffer) {
  const chunks = new Map<string, Buffer>();
  for (let offset = 8; bytes.toString('latin1', offset + 4, offset + 8) !== 'IDAT'; ) {
    const length = bytes.readUInt32BE(offset);
    chunks.set(
      bytes.toString('latin1', offset + 4, offset + 8),
      bytes.subarray(offset + 8, offset + 8 + length)
    );
    offset += 12 + length;
  }
  return chunks;
}

describe('native HDR to SDR JPEG processing', drivenAdapterIntegrationTests, () => {
  it.each(encodings.map((encoding) => ({ ...encoding, alpha: false })))(
    'maps opaque $bits-bit $transfer $gamut to an 8-bit JPEG within the SDR limits',
    async (chart) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = chartLight((await decodeAvif(body)).signal, chart);
        for (const geometry of sdrGeometries) {
          const id = `${chart.transfer}-${chart.gamut}-${chart.bits}-${geometry.name}`;
          const { facts, bytes } = await processed(
            runtime,
            sdrJob('jpg', id, body, chart, geometry)
          );
          expect(facts, id).toEqual({
            width: geometry.width,
            height: geometry.height,
            format: 'jpg',
            mimeType: 'image/jpeg',
            byteLength: bytes.length,
            digest: createHash('sha256').update(bytes).digest('hex'),
            motion: 'static',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: 8 },
            alpha: 'opaque',
            orientation: 1,
          });
          const metadata = await sharp(bytes).metadata();
          expect(metadata, id).toMatchObject({
            format: 'jpeg',
            width: geometry.width,
            height: geometry.height,
            chromaSubsampling: '4:4:4',
            hasAlpha: false,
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
        }
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  // Eight bits cannot show every step of the chart, whatever the codec. The lossless WebP of
  // the same job is that 8-bit grade exactly, so it shows what rounding alone costs, and the
  // JPEG may not fail any part of the tone policy that the WebP meets.
  it.each(toneCharts)(
    'fails no part of the tone policy for $transfer $gamut that the lossless 8-bit grade meets',
    async (chart) => {
      const { runtime } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = chartLight((await decodeAvif(body)).signal, chart);
        const failures = async (format: 'jpg' | 'webp') => {
          const request = { ...sdrJob('jpg', `tone-${format}`, body, chart, whole), format };
          const mimeType = format === 'jpg' ? 'image/jpeg' : 'image/webp';
          const { bytes } = await processed(runtime, { ...request, mimeType });
          const measured = evaluateSdrToneMap(
            source,
            await gammaDecoded(bytes),
            chart.gamut,
            referenceSrgb(source, chart.gamut)
          );
          return measured.failures;
        };
        const lossless = await failures('webp');
        expect((await failures('jpg')).filter((failure) => !lossless.includes(failure))).toEqual(
          []
        );
      } finally {
        await runtime.dispose();
      }
    }
  );

  // Resized, the chart's ramp has a separate level at almost every pixel, and JPEG's error on
  // single pixels then steps back down further than the lossless grade does. The size of that
  // step is pinned here so it cannot grow unnoticed.
  it('steps back down a resized neutral ramp by no more than the measured codes', async () => {
    const { runtime } = await createRuntime();
    try {
      const worst = { jpg: 0, webp: 0 };
      const geometry = sdrGeometries[0];
      for (const encoding of encodings) {
        const chart: Chart = { ...encoding, alpha: false };
        const body = await chartSource(chart);
        const light = resampledLight(chartLight((await decodeAvif(body)).signal, chart), geometry);
        const reversal = async (format: 'jpg' | 'webp') => {
          const request = { ...sdrJob('jpg', `ramp-${format}`, body, chart, geometry), format };
          const mimeType = format === 'jpg' ? 'image/jpeg' : 'image/webp';
          const { bytes } = await processed(runtime, { ...request, mimeType });
          const { measurements } = evaluateSdrToneMap(
            light,
            await gammaDecoded(bytes),
            chart.gamut,
            referenceSrgb(light, chart.gamut)
          );
          return 255 * Number(measurements.largestNeutralReversal);
        };
        worst.jpg = Math.max(worst.jpg, await reversal('jpg'));
        worst.webp = Math.max(worst.webp, await reversal('webp'));
      }
      // Measured: 1.07 of the 255 steps of the sRGB signal at most, where the lossless grade of
      // the same jobs never steps back at all.
      expect(worst.webp).toBe(0);
      expect(worst.jpg).toBeLessThanOrEqual(1.1);
    } finally {
      await runtime.dispose();
    }
  });

  it('writes a Source whose alpha plane covers every pixel', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(chart, 0, true, {}, hdrChart(false));
      const source = chartLight((await decodeAvif(body)).signal, chart);
      for (const geometry of [whole, sdrGeometries[0]]) {
        const id = `covered-${geometry.width}`;
        const request = { ...sdrJob('jpg', id, body, chart, geometry), alpha: 'opaque' as const };
        const { facts, bytes } = await processed(runtime, request);
        expect(facts).toMatchObject({ format: 'jpg', alpha: 'opaque', width: geometry.width });
        expect((await sharp(bytes).metadata()).channels).toBe(3);
        const appearance = compareAppearance(
          srgbToRec2020Light(
            referenceSrgb(resample(source, geometry.width, geometry.height), chart.gamut)
          ),
          srgbToRec2020Light(await gammaDecoded(bytes)),
          'rec2020',
          sdrThresholds
        );
        expect(appearance.failures, id).toEqual([]);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('declares the 2.2 power transfer of its samples in an ICC profile a reader applies', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 12, alpha: false };
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const { bytes } = await processed(runtime, sdrJob('jpg', 'profile', body, chart, whole));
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

  it('declines a Source with transparency instead of flattening it', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };
    const { runtime, stagingDir } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const request = sdrJob('jpg', 'alpha', body, chart, whole);
      const failed = await runtime
        .runPromise(RenditionProcessor.use((p) => p.process(request)))
        .catch((error: unknown) => error);
      expect(failed).toMatchObject({ operation: 'unsupported-path', persistent: true });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports an output over its byte limit without keeping it', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: false };
    const { runtime, stagingDir } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const request = { ...sdrJob('jpg', 'limit', body, chart, whole), maxOutputBytes: 64 };
      const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(request)));
      expect(result.kind).toBe('output-limit-exceeded');
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
});

describe('native HDR to SDR PNG processing', drivenAdapterIntegrationTests, () => {
  it.each(encodings.flatMap((encoding) => [false, true].map((alpha) => ({ ...encoding, alpha }))))(
    'maps $bits-bit $transfer $gamut alpha=$alpha to a 16-bit PNG within the SDR limits',
    async (chart) => {
      const { runtime, stagingDir } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = chartLight((await decodeAvif(body)).signal, chart);
        for (const geometry of sdrGeometries) {
          const id = `${chart.transfer}-${chart.gamut}-${chart.bits}-${chart.alpha}-${geometry.name}`;
          const { facts, bytes } = await processed(
            runtime,
            sdrJob('png', id, body, chart, geometry)
          );
          expect(facts, id).toEqual({
            width: geometry.width,
            height: geometry.height,
            format: 'png',
            mimeType: 'image/png',
            byteLength: bytes.length,
            digest: createHash('sha256').update(bytes).digest('hex'),
            motion: 'static',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: 16 },
            alpha: chart.alpha ? 'fractional' : 'opaque',
            orientation: 1,
          });
          const metadata = await sharp(bytes).metadata();
          expect(metadata, id).toMatchObject({
            format: 'png',
            width: geometry.width,
            height: geometry.height,
            depth: 'ushort',
            hasAlpha: chart.alpha,
          });
          expect(metadata.exif ?? metadata.xmp, id).toBeUndefined();
          expect(bytes.includes('HDR-FIXTURE-PRIVATE'), id).toBe(false);
          expect(bytes.includes('GPSLatitude'), id).toBe(false);
          const appearance = compareAppearance(
            srgbToRec2020Light(referenceSrgb(resampledLight(source, geometry), chart.gamut)),
            srgbToRec2020Light(await png16Signal(bytes)),
            'rec2020',
            sdrThresholds
          );
          expect(appearance.failures, id).toEqual([]);
          expect(appearance.maxAlphaError, id).toBeLessThanOrEqual(2 / 65535);
        }
        expect(await readdir(stagingDir)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it.each(toneCharts)(
    'writes a $transfer $gamut picture that meets the tone policy',
    async (chart) => {
      const { runtime } = await createRuntime();
      try {
        const body = await chartSource(chart);
        const source = chartLight((await decodeAvif(body)).signal, chart);
        const { bytes } = await processed(runtime, sdrJob('png', 'tone', body, chart, whole));
        const measured = evaluateSdrToneMap(
          source,
          await png16Signal(bytes),
          chart.gamut,
          referenceSrgb(source, chart.gamut)
        );
        expect(measured.failures, JSON.stringify(measured.measurements)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it('declares full-range sRGB by code points and by the sRGB chunk, with no profile', async () => {
    const chart: Chart = { transfer: 'hlg', gamut: 'p3', bits: 10, alpha: true };
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const { bytes } = await processed(runtime, sdrJob('png', 'signal', body, chart, whole));
      const chunks = leadingPngChunks(bytes);
      expect([...chunks.keys()].slice(0, 3)).toEqual(['IHDR', 'cICP', 'sRGB']);
      for (const other of ['iCCP', 'gAMA', 'cHRM']) expect(chunks.has(other), other).toBe(false);
      // BT.709 primaries, sRGB transfer, RGB matrix, full range; perceptual intent.
      expect([...(chunks.get('cICP') ?? [])]).toEqual([1, 13, 0, 1]);
      expect([...(chunks.get('sRGB') ?? [])]).toEqual([0]);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports an output over its byte limit without keeping it', async () => {
    const chart: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };
    const { runtime, stagingDir } = await createRuntime();
    try {
      const body = await chartSource(chart);
      const request = { ...sdrJob('png', 'limit', body, chart, whole), maxOutputBytes: 64 };
      const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(request)));
      expect(result.kind).toBe('output-limit-exceeded');
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
});
