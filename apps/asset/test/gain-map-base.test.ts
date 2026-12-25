import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type RenditionProcessingJob,
  RenditionProcessor,
} from '../src/capabilities/sources/index.js';
import { baseSrgbSignal, codes, splitJpegs } from './fixtures/gain-map.js';
import {
  compareAppearance,
  cropCenter,
  type Raster,
  resample,
  turnAndMirror,
} from './fixtures/hdr-color.js';
import { createRuntime, drain, job, pq10, removeHdrScratch } from './fixtures/hdr-processing.js';
import { sdrThresholds, srgbToRec2020Light } from './fixtures/sdr-tone.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

type Geometry = Pick<RenditionProcessingJob, 'width' | 'height' | 'framing'>;

const files = [
  { name: 'android-iso', gamut: 'p3', width: 384, height: 512 },
  { name: 'android-xmp', gamut: 'srgb', width: 403, height: 302 },
  { name: 'apple-new', gamut: 'p3', width: 384, height: 512 },
  { name: 'apple-old', gamut: 'p3', width: 384, height: 512 },
] as const;

interface File {
  readonly name: string;
  readonly gamut: 'srgb' | 'p3';
  readonly width: number;
  readonly height: number;
}
const bytesOf = (file: File) => readFileSync(`./test/fixtures/gain-map/gainmap-${file.name}.jpg`);

const baseJob = (
  file: File,
  geometry: Geometry,
  body = bytesOf(file),
  id = file.name
): RenditionProcessingJob => ({
  ...job(`${id}-${geometry.framing}-${geometry.width}`, body, pq10, geometry, {
    model: 'gain-map-jpeg',
    mimeType: 'image/jpeg',
    width: file.width,
    height: file.height,
  }),
  path: 'embedded-sdr-base',
  format: 'webp',
  mimeType: 'image/webp',
  range: 'sdr',
  gamut: 'srgb',
  gamutOperation: file.gamut === 'srgb' ? 'keep' : 'convert',
  depth: { kind: 'single', bits: 8 },
});

/** The reference geometry: the signal resampled with a triangle filter, cropped for cover. */
function resampled(signal: Raster, geometry: Geometry) {
  if (geometry.framing !== 'cover') return resample(signal, geometry.width, geometry.height);
  const scale = Math.max(geometry.width / signal.width, geometry.height / signal.height);
  const scaled = resample(
    signal,
    Math.max(geometry.width, Math.round(signal.width * scale)),
    Math.max(geometry.height, Math.round(signal.height * scale))
  );
  return cropCenter(scaled, geometry.width, geometry.height);
}

async function written(bytes: Buffer): Promise<Raster> {
  const { data, info } = await sharp(bytes).keepIccProfile().ensureAlpha().raw().toBuffer({
    resolveWithObject: true,
  });
  return { width: info.width, height: info.height, data: Float64Array.from(data, (v) => v / 255) };
}

const geometriesOf = (file: File): Geometry[] => [
  { width: file.width, height: file.height, framing: 'proportional' },
  { width: 173, height: Math.round((173 * file.height) / file.width), framing: 'proportional' },
  { width: 200, height: 200, framing: 'cover' },
  { width: 211, height: 173, framing: 'fill' },
];

/** The authored base as the sRGB signal a reader of the Source's base sees. */
async function authored(body: Buffer, gamut: File['gamut']) {
  const [base] = splitJpegs(body);
  if (!base) throw new TypeError('The file has no base image');
  return baseSrgbSignal(await codes(base), gamut);
}

async function processed(job: RenditionProcessingJob) {
  const { runtime } = await createRuntime(undefined);
  try {
    const result = await runtime.runPromise(
      RenditionProcessor.use((processor) => processor.process(job))
    );
    if (result.kind !== 'processed') throw new TypeError(result.kind);
    const bytes = await drain(result.bytes);
    await runtime.runPromise(result.close());
    return { facts: result.facts, bytes };
  } finally {
    await runtime.dispose();
  }
}

/** Failures of the written WebP against the reference signal, under the unchanged limits for
 * an authored SDR base. */
const failures = async (reference: Raster, bytes: Buffer) =>
  compareAppearance(
    srgbToRec2020Light(reference),
    srgbToRec2020Light(await written(bytes)),
    'rec2020',
    sdrThresholds
  ).failures;

describe('authored SDR base of a gain-map JPEG as WebP', drivenAdapterIntegrationTests, () => {
  it.each(files)('keeps the authored grade of the $name file at every geometry', async (file) => {
    const signal = await authored(bytesOf(file), file.gamut);

    for (const geometry of geometriesOf(file)) {
      const { facts, bytes } = await processed(baseJob(file, geometry));

      expect(facts).toMatchObject({
        width: geometry.width,
        height: geometry.height,
        format: 'webp',
        mimeType: 'image/webp',
        motion: 'static',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        orientation: 1,
      });
      expect([geometry, await failures(resampled(signal, geometry), bytes)]).toEqual([
        geometry,
        [],
      ]);
      // Nothing of the Source's metadata or its gain map travels with the base.
      const metadata = await sharp(bytes).metadata();
      expect([metadata.exif, metadata.xmp, metadata.iptc]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(bytes.includes('MPF\0', 0, 'latin1')).toBe(false);
    }
  });

  it('writes a base without a profile exactly, sample for sample', async () => {
    const file = files[1];
    const { bytes } = await processed(
      baseJob(file, { width: file.width, height: file.height, framing: 'proportional' })
    );
    const [base] = splitJpegs(bytesOf(file));

    expect((await codes(bytes)).data).toEqual((await codes(base ?? Buffer.alloc(0))).data);
  });

  it('runs a materialized sdr-hq-1 job for the authored base', async () => {
    const file = files[0];
    const geometry = { width: 192, height: 256, framing: 'proportional' } as const;
    const { facts } = await processed({ ...baseJob(file, geometry), storedProfile: 'sdr-hq-1' });

    expect(facts).toMatchObject({ width: 192, height: 256, format: 'webp', range: 'sdr' });
  });

  it('applies a stored orientation once', async () => {
    const upright = bytesOf(files[3]);
    // The EXIF orientation field: 6 asks a reader to turn the picture a quarter clockwise.
    const field = Buffer.from('011200030000000100010000', 'hex');
    const at = upright.indexOf(field);
    expect(at).toBeGreaterThan(0);
    const turned = Buffer.from(upright);
    turned.writeUInt8(6, at + 9);
    const file = { ...files[3], width: 512, height: 384 };
    const geometry = { width: 256, height: 192, framing: 'proportional' } as const;

    const { facts, bytes } = await processed(baseJob(file, geometry, turned, 'turned'));

    expect(facts).toMatchObject({ width: 256, height: 192, orientation: 1 });
    const displayed = turnAndMirror(await authored(upright, 'p3'), 3, 'none');
    expect(await failures(resampled(displayed, geometry), bytes)).toEqual([]);
  });

  it('refuses output larger than the limit it was given', async () => {
    const file = files[0];
    const geometry = { width: file.width, height: file.height, framing: 'proportional' } as const;

    const result = await (async () => {
      const { runtime } = await createRuntime(undefined);
      try {
        return await runtime.runPromise(
          RenditionProcessor.use((processor) =>
            processor.process({ ...baseJob(file, geometry), maxOutputBytes: 1000 })
          )
        );
      } finally {
        await runtime.dispose();
      }
    })();

    expect(result.kind).toBe('output-limit-exceeded');
  });
});
