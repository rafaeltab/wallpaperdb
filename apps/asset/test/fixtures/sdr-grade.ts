import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { hdrToSdrFilterGraph } from '../../src/adapters/sources/hdr-avif-filters.js';
import {
  RenditionProcessor,
  type RenditionProcessingJob,
} from '../../src/capabilities/sources/index.js';
import { cropCenter, decodeTransfer, mapColor, type Raster, resample } from './hdr-color.js';
import { type Chart, type createRuntime, drain, hdrScratchDir } from './hdr-processing.js';
import { hdrToolchainDir } from './hdr-tools.js';

/** One changed geometry per framing the HDR to SDR path runs. */
export const sdrGeometries = [
  { name: 'proportional', width: 57, height: 38, framing: 'proportional' },
  { name: 'cover', width: 40, height: 40, framing: 'cover' },
  { name: 'fill', width: 40, height: 48, framing: 'fill' },
] as const;

/** The Source resampled in display-linear light, as the reference for a changed geometry. */
export function resampledLight(light: Raster, geometry: (typeof sdrGeometries)[number]) {
  if (geometry.framing !== 'cover') return resample(light, geometry.width, geometry.height);
  const scale = Math.max(geometry.width / light.width, geometry.height / light.height);
  const scaled = resample(
    light,
    Math.max(geometry.width, Math.round(light.width * scale)),
    Math.max(geometry.height, Math.round(light.height * scale))
  );
  return cropCenter(scaled, geometry.width, geometry.height);
}

export const srgbEncode = (linear: number) =>
  linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;

export const chartLight = (signal: Raster, chart: Chart) =>
  mapColor(signal, (rgb) => decodeTransfer(chart.transfer, chart.gamut, rgb));

/** The 8-bit codes of an 8-bit still as written, without applying its profile. */
export async function codes(bytes: Buffer) {
  const { data, info } = await sharp(bytes)
    .keepIccProfile()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** The picture a reader sees when it decodes the codes with a 2.2 power, as the sRGB signal
 * the checks compare. */
export async function gammaDecoded(bytes: Buffer): Promise<Raster> {
  const { data, width, height } = await codes(bytes);
  const signal = new Float64Array(data.length);
  for (let i = 0; i < data.length; i += 4) {
    for (let ch = 0; ch < 3; ch++) signal[i + ch] = srgbEncode(((data[i + ch] ?? 0) / 255) ** 2.2);
    signal[i + 3] = (data[i + 3] ?? 0) / 255;
  }
  return { width, height, data: signal };
}

const run = promisify(execFile);
const tool = (name: string) => join(hdrToolchainDir, 'bin', name);

/** The grade of an 8-bit SDR path before it is rounded to 8 bits: the same decoder and the same
 * filter graph, written at 16 bits. Returns the 2.2 power signal in [0, 1]. */
export async function unroundedGrade(body: Buffer, chart: Chart, width: number, height: number) {
  const dir = await hdrScratchDir('hdr-sdr-control-');
  await writeFile(join(dir, 'source.avif'), body);
  await run(tool('avifdec'), [
    '-c',
    'dav1d',
    '-d',
    '16',
    join(dir, 'source.avif'),
    join(dir, 'decoded.png'),
  ]);
  const graph = hdrToSdrFilterGraph(
    {
      transfer: chart.transfer,
      gamut: chart.gamut,
      alpha: false,
      sourceWidth: width,
      sourceHeight: height,
      width,
      height,
      framing: 'proportional',
    },
    { transfer: 4, bits: 16 }
  );
  const { stdout } = await run(
    tool('ffmpeg'),
    [
      '-v',
      'error',
      '-i',
      join(dir, 'decoded.png'),
      '-filter_complex',
      graph,
      '-map',
      '[out]',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb48le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: width * height * 6 + 1024 }
  );
  return Float64Array.from(
    { length: width * height * 3 },
    (_, i) => stdout.readUInt16LE(i * 2) / 65535
  );
}

/** Runs one job and returns the facts and bytes of what it wrote. */
export async function processed(
  runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
  request: RenditionProcessingJob
) {
  const result = await runtime.runPromise(RenditionProcessor.use((p) => p.process(request)));
  if (result.kind !== 'processed') throw new Error(`Expected processed ${request.sourceId}`);
  const bytes = await drain(result.bytes);
  await runtime.runPromise(result.closed);
  return { facts: result.facts, bytes };
}
