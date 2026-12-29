import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import {
  encodeRgbJpeg,
  type GainMapJpeg,
  gainMapBetween,
  iccSignals,
  readGainMapJpeg,
  resampleCrop,
  toCodes,
  writeGainMapJpeg,
} from '../image/index.js';
import { workerExitFor, workerExits } from './worker-exits.js';

class GainMapCropWorkerError extends Error {
  readonly _tag = 'GainMapCropWorkerError';
}

const positive = z.number().int().positive();
const offset = z.number().int().nonnegative();
const job = z
  .object({
    sourceByteLength: positive,
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    /** The base's size as displayed, after its stored orientation. */
    sourceWidth: positive,
    sourceHeight: positive,
    /** The displayed pixels to keep. */
    crop: z.object({ left: offset, top: offset, size: positive }).strict(),
    size: positive,
    maxOutputBytes: positive,
    outputPath: z.string().min(1),
  })
  .strict()
  .parse(JSON.parse(process.argv[2] ?? 'null'));

/** Enough rounds for near-black samples to survive coefficient rounding. */
const baseRounds = 6;

sharp.cache(false);
sharp.concurrency(1);

const chunks: Buffer[] = [];
let length = 0;
for await (const chunk of process.stdin) {
  length += chunk.length;
  if (length > job.sourceByteLength) process.exit(workerExits.mismatchedBytes);
  chunks.push(chunk);
}
const source = Buffer.concat(chunks);
if (
  length !== job.sourceByteLength ||
  createHash('sha256').update(source).digest('hex') !== job.sourceDigest
)
  process.exit(workerExits.mismatchedBytes);

/** The profile the crop needs, or nothing when its colours cannot be kept. A profile is written
 * anew, so nothing else that a phone put in its own is copied. */
async function outputProfile(gainMap: GainMapJpeg, baseIcc: Buffer | undefined) {
  const gamut = baseIcc ? iccSignals(baseIcc).gamut : 'srgb';
  if (gamut !== 'srgb' && gamut !== 'p3') return undefined;
  if (gainMap.gain.kind === 'log' && !gainMap.gain.inBasePrimaries) {
    const { icc } = await sharp(gainMap.map).metadata();
    if (!icc || iccSignals(icc).gamut !== gamut) return undefined;
  }
  if (gamut === 'srgb') return {};
  const profiled = await sharp({
    create: { width: 1, height: 1, channels: 3, background: '#000' },
  })
    .withIccProfile('p3')
    .jpeg()
    .toBuffer();
  const { icc } = await sharp(profiled).metadata();
  if (!icc) throw new GainMapCropWorkerError('No Display P3 profile');
  return { icc };
}

async function samples(image: sharp.Sharp) {
  // Keeping the profile returns the stored codes without colour management.
  const { data, info } = await image.keepIccProfile().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

async function cropped(gainMap: GainMapJpeg) {
  const options = { failOn: 'warning', limitInputPixels: false } as const;
  const { icc, orientation } = await sharp(gainMap.base, options).metadata();
  const profile = await outputProfile(gainMap, icc);
  if (!profile) return undefined;
  const { left, top, size } = job.crop;
  const { sdr, hdr } = resampleCrop(
    {
      base: await samples(
        sharp(gainMap.base, options).rotate().extract({ left, top, width: size, height: size })
      ),
      map: await samples(sharp(gainMap.map, options)),
      model: gainMap,
      orientation: orientation ?? 1,
      width: job.sourceWidth,
      height: job.sourceHeight,
      left,
      top,
    },
    job.size
  );
  const base = encodeRgbJpeg(toCodes(sdr), job.size, { rounds: baseRounds });
  // The map corrects the base as it decodes, so base rounding does not reach the HDR picture.
  const decoded = await samples(sharp(Buffer.concat([base.head, base.image]), options));
  const map = gainMapBetween(decoded.data, hdr, gainMap.headroomStops);
  return writeGainMapJpeg(
    base,
    encodeRgbJpeg(map.samples, job.size, { rounds: 0 }),
    map.declaration,
    profile.icc
  );
}

/** The facts come from the bytes as written, not from what was asked for. */
async function writtenFacts(bytes: Buffer) {
  const gainMap = readGainMapJpeg(bytes);
  const { width, height, orientation, exif, format } = await sharp(bytes, {
    failOn: 'warning',
  }).metadata();
  if (!gainMap || !width || !height || exif || format !== 'jpeg')
    throw new GainMapCropWorkerError('Written JPEG is not a plain gain-map picture');
  return {
    model: `gain-map-${gainMap.family}-jpeg`,
    mimeType: 'image/jpeg',
    width,
    height,
    hasAlpha: false,
    orientation: orientation ?? 1,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
}

try {
  const gainMap = readGainMapJpeg(source);
  if (!gainMap) throw new GainMapCropWorkerError('Source has no gain map');
  const bytes = await cropped(gainMap);
  if (!bytes) process.stdout.write(JSON.stringify({ unsupported: true }));
  else if (bytes.length > job.maxOutputBytes)
    process.stdout.write(JSON.stringify({ limitExceeded: true }));
  else {
    const facts = await writtenFacts(bytes);
    await writeFile(job.outputPath, bytes, { flag: 'wx' });
    process.stdout.write(JSON.stringify({ facts }));
  }
} catch (error) {
  process.exit(workerExitFor(error));
}
