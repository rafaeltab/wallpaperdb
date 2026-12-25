import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import { gamma22SrgbProfile, jpegWithProfile, pngWithSrgbSignal } from '../native/index.js';

class HdrSdrStillWorkerError extends Error {
  readonly _tag = 'HdrSdrStillWorkerError';
}

/** Settings of the SDR stills written from an HDR grade. Below quality 100, or with subsampled
 * chroma, JPEG measured outside the SDR limits at the edges between saturated colors. Any
 * change needs new qualification evidence. */
const jpegSettings = { quality: 100, chromaSubsampling: '4:4:4' } as const;

const job = z
  .object({
    /** `jpg` reads an opaque 8-bit PNG whose samples use the 2.2 power transfer; `png` reads a
     * 16-bit RGB or RGBA PNG whose samples use the sRGB transfer. */
    format: z.enum(['jpg', 'png']),
    inputPath: z.string().min(1),
    outputPath: z.string().min(1),
    maxOutputBytes: z.number().int().positive(),
  })
  .parse(JSON.parse(process.argv[2] ?? 'null'));

sharp.cache(false);
sharp.concurrency(1);

const opened = () => sharp(job.inputPath, { limitInputPixels: false, failOn: 'warning' });

/** The RGB samples of a picture that covers every pixel. JPEG has no alpha and nothing is
 * composited here, so any other picture is refused. */
function opaqueRgb(data: Buffer, channels: number) {
  if (channels === 3) return data;
  if (channels !== 4) throw new HdrSdrStillWorkerError('Expected RGB or RGBA');
  const rgb = Buffer.alloc((data.length / 4) * 3);
  for (let from = 0, to = 0; from < data.length; from += 4, to += 3) {
    if (data[from + 3] !== 255) throw new HdrSdrStillWorkerError('Picture is not opaque');
    rgb[to] = data[from] ?? 0;
    rgb[to + 1] = data[from + 1] ?? 0;
    rgb[to + 2] = data[from + 2] ?? 0;
  }
  return rgb;
}

async function encodeJpeg() {
  // Raw samples cross to the encoder, so no color management can touch the codes.
  const { data, info } = await opened().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const encoded = await sharp(opaqueRgb(data, info.channels), {
    raw: { width, height, channels: 3 },
    limitInputPixels: false,
  })
    .jpeg(jpegSettings)
    .toBuffer();
  const profile = gamma22SrgbProfile();
  const bytes = jpegWithProfile(encoded, profile);
  const written = await sharp(bytes, { limitInputPixels: false }).metadata();
  const profiled = written.format === 'jpeg' && Boolean(written.icc?.equals(profile));
  if (!profiled || written.chromaSubsampling !== jpegSettings.chromaSubsampling)
    throw new HdrSdrStillWorkerError('Written JPEG is not the profiled still');
  return { bytes, written };
}

async function encodePng() {
  const source = await opened().metadata();
  if (source.depth !== 'ushort') throw new HdrSdrStillWorkerError('Expected 16-bit samples');
  const encoded = await opened().toColourspace('rgb16').png().toBuffer();
  const bytes = pngWithSrgbSignal(encoded);
  const written = await sharp(bytes, { limitInputPixels: false }).metadata();
  if (written.format !== 'png' || written.depth !== 'ushort' || written.icc)
    throw new HdrSdrStillWorkerError('Written PNG is not the 16-bit still');
  return { bytes, written };
}

async function run() {
  const { bytes, written } = await (job.format === 'jpg' ? encodeJpeg() : encodePng());
  if (bytes.length > job.maxOutputBytes) return { limitExceeded: true as const };
  await writeFile(job.outputPath, bytes, { flag: 'wx' });
  // The facts come from the bytes as written, not from what was asked for.
  return {
    width: written.width,
    height: written.height,
    alpha: written.hasAlpha === true,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
}

process.stdout.write(JSON.stringify(await run()));
