import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { RenditionProcessor } from '../src/capabilities/sources/index.js';
import {
  compareAppearance,
  cropCenter,
  decodeTransfer,
  mapColor,
  type Raster,
  resample,
  turnAndMirror,
  type Thresholds,
} from './fixtures/hdr-color.js';
import {
  type Chart,
  chartSource,
  createRuntime,
  drain,
  half,
  job,
  pq10,
  primaries,
  removeHdrScratch,
  transfers,
} from './fixtures/hdr-processing.js';
import { decodeAvif } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

/** Fixture-class limits fixed before any measurement of this path: the `avif-8`, `avif-10` and
 * `avif-12` synthetic-chart thresholds of the HDR research suite (commit fd1c43e7), unchanged.
 * They apply per luminance region. */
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
        expect(body.includes('HDR-FIXTURE-PRIVATE-EXIF')).toBe(true);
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
          expect(bytes.includes('HDR-FIXTURE-PRIVATE-EXIF'), id).toBe(false);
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

  it.each(
    ([0, 1, 2, 3] as const).flatMap((irot) =>
      ([undefined, 0, 1] as const).map((imir) => ({ irot, imir: imir ?? ('none' as const) }))
    )
  )(
    'applies container rotation $irot and mirror $imir once and writes an upright picture',
    async ({ irot, imir }) => {
      const { runtime } = await createRuntime();
      try {
        const upright = toLight((await decodeAvif(await chartSource(pq10))).signal, pq10);
        const displayed = turnAndMirror(
          upright,
          irot,
          imir === 'none' ? 'none' : imir === 0 ? 'top-bottom' : 'left-right'
        );
        const body = await chartSource(pq10, 0, true, {
          irot,
          ...(imir === 'none' ? {} : { imir }),
        });
        const target = {
          width: Math.round(displayed.width / 2),
          height: Math.round(displayed.height / 2),
          framing: 'proportional',
        } as const;
        const result = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process(
              job(`turned-${irot}-${imir}`, body, pq10, target, {
                width: displayed.width,
                height: displayed.height,
              })
            )
          )
        );
        if (result.kind !== 'processed') throw new Error('Expected processed');
        expect(result.facts).toMatchObject({
          width: target.width,
          height: target.height,
          orientation: 1,
        });
        const decoded = await decodeAvif(await drain(result.bytes));
        expect(decoded.info).toContain('Transformations: None');
        const appearance = compareAppearance(
          resample(displayed, target.width, target.height),
          toLight(decoded.signal, pq10),
          pq10.gamut,
          thresholds[pq10.bits]
        );
        expect(appearance.failures).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it('keeps the content light level of the Source', async () => {
    const { runtime } = await createRuntime();
    try {
      const body = await chartSource(pq10, 0, true, { clli: [1000, 400] });
      const result = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(job('clli', body, pq10, half)))
      );
      if (result.kind !== 'processed') throw new Error('Expected processed');
      const decoded = await decodeAvif(await drain(result.bytes));
      expect(decoded.info).toContain('CLLI           : 1000, 400');
    } finally {
      await runtime.dispose();
    }
  });
});
