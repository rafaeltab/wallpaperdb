import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import { gamma22SrgbProfile, webpStillWithProfile } from '../native/index.js';

class HdrWebpWorkerError extends Error {
  readonly _tag = 'HdrWebpWorkerError';
}

const job = z
  .object({
    /** An 8-bit RGB or RGBA PNG whose samples already use the 2.2 power transfer. */
    inputPath: z.string().min(1),
    outputPath: z.string().min(1),
    maxOutputBytes: z.number().int().positive(),
  })
  .parse(JSON.parse(process.argv[2] ?? 'null'));

sharp.cache(false);
sharp.concurrency(1);
// Raw samples cross to the encoder, so no color management can touch the codes.
const { data, info } = await sharp(job.inputPath, { limitInputPixels: false, failOn: 'warning' })
  .raw()
  .toBuffer({ resolveWithObject: true });
const { width, height, channels } = info;
if (channels !== 3 && channels !== 4) throw new HdrWebpWorkerError('Expected RGB or RGBA');
const still = await sharp(data, { raw: { width, height, channels }, limitInputPixels: false })
  .webp({ lossless: true, effort: 4 })
  .toBuffer();
const profile = gamma22SrgbProfile();
const bytes = webpStillWithProfile(still, { width, height, alpha: channels === 4 }, profile);
if (bytes.length > job.maxOutputBytes)
  process.stdout.write(JSON.stringify({ limitExceeded: true }));
else {
  // The facts come from the bytes as written, not from what was asked for.
  const written = await sharp(bytes, { limitInputPixels: false }).metadata();
  if (written.format !== 'webp' || !written.icc?.equals(profile) || (written.pages ?? 1) !== 1)
    throw new HdrWebpWorkerError('Written WebP is not the profiled still');
  await writeFile(job.outputPath, bytes, { flag: 'wx' });
  process.stdout.write(
    JSON.stringify({
      width: written.width,
      height: written.height,
      alpha: written.hasAlpha === true,
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    })
  );
}
