import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { checkEncodedPolicy } from './encoded-policy.js';
class SourceInspectionError extends Error {
  readonly _tag = 'SourceInspectionError';
}
const options = z
  .object({
    maxBytes: z.number().int().positive(),
    maxPixels: z.number().int().positive(),
    maxAxis: z.number().int().positive(),
    squareSize: z.number().int().positive().optional(),
  })
  .parse(JSON.parse(process.argv[2] ?? 'null'));
try {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > options.maxBytes) throw new SourceInspectionError('encoded-size-limit');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  checkEncodedPolicy(bytes, options.squareSize !== undefined);
  // Header discovery cannot allocate decoded frames. Bound the full decode below.
  const metadata = await sharp(bytes, {
    limitInputPixels: false,
    animated: true,
    failOn: 'warning',
  }).metadata();
  if (!metadata.width || !metadata.height) throw new SourceInspectionError('invalid-image');
  if (!['jpeg', 'png', 'webp'].includes(metadata.format ?? ''))
    throw new SourceInspectionError('unsupported-source-model');
  const frames = metadata.pages ?? 1;
  const animated = frames > 1;
  if (animated && (!options.squareSize || metadata.format !== 'webp'))
    throw new SourceInspectionError('unsupported-source-model');
  const width = metadata.width;
  const height = metadata.pageHeight ?? metadata.height;
  if (width > options.maxAxis || height > options.maxAxis || width * height > options.maxPixels)
    throw new SourceInspectionError('geometry-limit');
  if (
    options.squareSize &&
    (width !== options.squareSize ||
      height !== options.squareSize ||
      (metadata.orientation && metadata.orientation !== 1) ||
      metadata.exif ||
      metadata.xmp ||
      metadata.iptc ||
      metadata.icc ||
      metadata.space !== 'srgb')
  )
    throw new SourceInspectionError('noncanonical-picture');
  if (animated && (metadata.loop === undefined || metadata.delay?.length !== frames))
    throw new SourceInspectionError('invalid-image');
  // Decode the animation once when it fits within the existing pixel budget.
  // Seeking each frame separately can repeatedly decode its predecessors.
  const pages = frames <= Math.floor(options.maxPixels / (width * height)) ? frames : 1;
  for (let page = 0; page < frames; page += pages)
    await sharp(bytes, {
      page,
      pages,
      limitInputPixels: options.maxPixels,
      failOn: 'warning',
    }).stats();
  const swap =
    metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
  process.stdout.write(
    JSON.stringify({
      model: animated ? 'animated-sdr-webp' : `sdr-${metadata.format}`,
      mimeType: `image/${metadata.format}`,
      width: swap ? height : width,
      height: swap ? width : height,
      hasAlpha: metadata.hasAlpha ?? false,
      orientation: metadata.orientation ?? 1,
      ...(animated ? { animation: { frames, loop: metadata.loop, delaysMs: metadata.delay } } : {}),
      digest: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.length,
    })
  );
} catch (cause) {
  const message = cause instanceof Error ? cause.message : '';
  const safe = [
    'unsupported-source-model',
    'encoded-size-limit',
    'noncanonical-picture',
    'geometry-limit',
  ].includes(message)
    ? message
    : 'invalid-image';
  process.stdout.write(JSON.stringify({ rejected: safe }));
}
