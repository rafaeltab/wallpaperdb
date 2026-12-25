import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import { encodingSignals, inspectSharpFacts, readGainMapJpeg } from '../native/index.js';
import { workerExitFor, workerExits } from './worker-exits.js';

declare module 'sharp' {
  /** The triangle filter, which sharp's runtime has and its types omit. */
  interface KernelEnum {
    linear: 'linear';
  }
}

class GainMapBaseWorkerError extends Error {
  readonly _tag = 'GainMapBaseWorkerError';
}

const job = z
  .object({
    sourceByteLength: z.number().int().positive(),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    /** The base's size as displayed, after its stored orientation. */
    sourceWidth: z.number().int().positive(),
    sourceHeight: z.number().int().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    framing: z.enum(['proportional', 'cover', 'fill']),
    /** Whether the base's Display P3 samples are converted to sRGB. */
    convert: z.boolean(),
    maxOutputBytes: z.number().int().positive(),
    outputPath: z.string().min(1),
  })
  .strict()
  .parse(JSON.parse(process.argv[2] ?? 'null'));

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

try {
  const gainMap = readGainMapJpeg(source);
  if (!gainMap) throw new GainMapBaseWorkerError('Source has no gain map');
  // Cover scales the whole picture until it fills the frame, then keeps the centre in whole
  // pixels. Reducing with a triangle filter is what this path's fidelity was measured with.
  const scale = Math.max(job.width / job.sourceWidth, job.height / job.sourceHeight);
  const cover = job.framing === 'cover';
  const scaledWidth = cover ? Math.max(job.width, Math.round(job.sourceWidth * scale)) : job.width;
  const scaledHeight = cover
    ? Math.max(job.height, Math.round(job.sourceHeight * scale))
    : job.height;
  // The base's stored orientation is applied once.
  const resized = sharp(gainMap.base, {
    failOn: 'warning',
    limitInputPixels: job.sourceWidth * job.sourceHeight,
  })
    .rotate()
    .resize(scaledWidth, scaledHeight, { fit: 'fill', kernel: 'linear' })
    .extract({
      left: Math.floor((scaledWidth - job.width) / 2),
      top: Math.floor((scaledHeight - job.height) / 2),
      width: job.width,
      height: job.height,
    });
  const profiled = job.convert ? resized.withIccProfile('srgb') : resized.keepIccProfile();
  const bytes = await profiled.webp({ lossless: true, effort: 4 }).toBuffer();
  if (bytes.length > job.maxOutputBytes)
    process.stdout.write(JSON.stringify({ limitExceeded: true }));
  else {
    // The facts come from the bytes as written, not from what was asked for.
    const options = { failOn: 'warning', limitInputPixels: job.width * job.height } as const;
    const written = await sharp(bytes, options).metadata();
    const plain = !written.exif && !written.xmp && !written.iptc && (written.pages ?? 1) === 1;
    if (written.format !== 'webp' || !plain || !written.width || !written.height)
      throw new GainMapBaseWorkerError('Written WebP is not a plain still');
    const facts = await inspectSharpFacts(bytes, written, encodingSignals('webp', bytes), options);
    await writeFile(job.outputPath, bytes, { flag: 'wx' });
    process.stdout.write(
      JSON.stringify({
        facts: {
          width: written.width,
          height: written.height,
          format: 'webp',
          mimeType: 'image/webp',
          byteLength: bytes.length,
          digest: createHash('sha256').update(bytes).digest('hex'),
          motion: 'static',
          ...facts,
          orientation: written.orientation ?? 1,
        },
      })
    );
  }
} catch (error) {
  process.exit(workerExitFor(error));
}
