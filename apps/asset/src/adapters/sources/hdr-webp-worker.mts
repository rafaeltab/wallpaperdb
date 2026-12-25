import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import { gamma22SrgbProfile, webpStillWithProfile } from '../native/index.js';

class HdrWebpWorkerError extends Error {
  readonly _tag = 'HdrWebpWorkerError';
}

const staticJob = z.object({
  mode: z.literal('static').optional(),
  /** An 8-bit RGB or RGBA PNG whose samples already use the 2.2 power transfer. */
  inputPath: z.string().min(1),
  outputPath: z.string().min(1),
  maxOutputBytes: z.number().int().positive(),
});

const rawStillJob = z.object({
  mode: z.literal('raw-still'),
  inputPath: z.string().min(1),
  outputPath: z.string().min(1),
  maxOutputBytes: z.number().int().positive(),
});

const verifyAnimationJob = z.object({
  mode: z.literal('verify-animation'),
  outputPath: z.string().min(1),
  maxOutputBytes: z.number().int().positive(),
});

const job = z
  .union([staticJob, rawStillJob, verifyAnimationJob])
  .parse(JSON.parse(process.argv[2] ?? 'null'));

sharp.cache(false);
sharp.concurrency(1);

async function encodeRawLosslessStill(inputPath: string) {
  // Raw samples cross to the encoder, so no color management can touch the codes.
  const { data, info } = await sharp(inputPath, { limitInputPixels: false, failOn: 'warning' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  if (channels !== 3 && channels !== 4) throw new HdrWebpWorkerError('Expected RGB or RGBA');
  const still = await sharp(data, { raw: { width, height, channels }, limitInputPixels: false })
    .webp({ lossless: true, effort: 4 })
    .toBuffer();
  return { still, width, height, alpha: channels === 4 };
}

async function digestFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function runStatic(inputPath: string, outputPath: string, maxOutputBytes: number) {
  const { still, width, height, alpha } = await encodeRawLosslessStill(inputPath);
  const profile = gamma22SrgbProfile();
  const bytes = webpStillWithProfile(still, { width, height, alpha }, profile);
  if (bytes.length > maxOutputBytes) return { limitExceeded: true as const };
  // The facts come from the bytes as written, not from what was asked for.
  const written = await sharp(bytes, { limitInputPixels: false }).metadata();
  if (written.format !== 'webp' || !written.icc?.equals(profile) || (written.pages ?? 1) !== 1)
    throw new HdrWebpWorkerError('Written WebP is not the profiled still');
  await writeFile(outputPath, bytes, { flag: 'wx' });
  return {
    width: written.width,
    height: written.height,
    alpha: written.hasAlpha === true,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function runRawStill(inputPath: string, outputPath: string, maxOutputBytes: number) {
  const { still, width, height, alpha } = await encodeRawLosslessStill(inputPath);
  if (still.length > maxOutputBytes) return { limitExceeded: true as const };
  await writeFile(outputPath, still, { flag: 'wx' });
  return { width, height, alpha, byteLength: still.length };
}

function hasProfiledWebpHeader(written: sharp.Metadata, profile: Buffer) {
  return written.format === 'webp' && Boolean(written.icc?.equals(profile));
}

function checkedWebpTiming(written: sharp.Metadata) {
  const frames = written.pages ?? 1;
  const { loop, delay } = written;
  if (frames < 2 || loop === undefined || delay?.length !== frames)
    throw new HdrWebpWorkerError('Written WebP animation timing is incomplete');
  return { frames, loop, delaysMs: delay };
}

function checkedAnimatedWebp(written: sharp.Metadata, profile: Buffer) {
  const height = written.pageHeight ?? written.height;
  if (!hasProfiledWebpHeader(written, profile) || !written.width || !height)
    throw new HdrWebpWorkerError('Written WebP is not the profiled animation');
  return {
    width: written.width,
    height,
    alpha: written.hasAlpha === true,
    animation: checkedWebpTiming(written),
  };
}

async function runVerifyAnimation(outputPath: string, maxOutputBytes: number) {
  const size = (await stat(outputPath)).size;
  if (size > maxOutputBytes) return { limitExceeded: true as const };
  const profile = gamma22SrgbProfile();
  const written = await sharp(outputPath, {
    limitInputPixels: false,
    animated: true,
    failOn: 'warning',
  }).metadata();
  const verified = checkedAnimatedWebp(written, profile);
  return {
    ...verified,
    byteLength: size,
    digest: await digestFile(outputPath),
  };
}

const outcome =
  job.mode === 'raw-still'
    ? await runRawStill(job.inputPath, job.outputPath, job.maxOutputBytes)
    : job.mode === 'verify-animation'
      ? await runVerifyAnimation(job.outputPath, job.maxOutputBytes)
      : await runStatic(job.inputPath, job.outputPath, job.maxOutputBytes);
process.stdout.write(JSON.stringify(outcome));
