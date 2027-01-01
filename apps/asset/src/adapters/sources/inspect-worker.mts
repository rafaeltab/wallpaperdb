import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { checkEncodedPolicy } from './encoded-policy.js';
class SourceInspectionError extends Error {
  readonly _tag = 'SourceInspectionError';
}
/** Frames times pixels in one decode: 190 frames of a 512x512 picture. */
const animationDecodePixels = 50000000;
const options = z
  .object({
    maxBytes: z.number().int().positive(),
    maxPixels: z.number().int().positive(),
    maxAxis: z.number().int().positive(),
    squareSize: z.number().int().positive().optional(),
    ignoreAppendedData: z.boolean().optional(),
  })
  .parse(JSON.parse(process.argv[2] ?? 'null'));
/** An ISO BMFF file whose `ftyp` box names an AVIF image or image sequence brand. */
function isAvif(bytes: Buffer) {
  if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') return false;
  const end = Math.min(bytes.readUInt32BE(0), bytes.length);
  const brands = [bytes.toString('latin1', 8, 12)];
  for (let offset = 16; offset + 4 <= end; offset += 4)
    brands.push(bytes.toString('latin1', offset, offset + 4));
  return brands.some((brand) => brand === 'avif' || brand === 'avis');
}
/** A gain map is a complete image of its own: it has to fit the policy and decode cleanly. */
async function decodeGainMap(map: Buffer) {
  const metadata = await sharp(map, { limitInputPixels: false, failOn: 'warning' }).metadata();
  const { width, height } = metadata;
  if (!width || !height || metadata.format !== 'jpeg')
    throw new SourceInspectionError('invalid-image');
  if (width > options.maxAxis || height > options.maxAxis || width * height > options.maxPixels)
    throw new SourceInspectionError('geometry-limit');
  await sharp(map, { limitInputPixels: options.maxPixels, failOn: 'warning' }).stats();
}
try {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > options.maxBytes) throw new SourceInspectionError('encoded-size-limit');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const gainMap = checkEncodedPolicy(
    bytes,
    options.squareSize !== undefined,
    options.ignoreAppendedData
  );
  // An AVIF is inspected by the pinned HDR tools, which this worker cannot reach.
  if (isAvif(bytes)) throw new SourceInspectionError('avif-container');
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
  // Decoding a frame first decodes every frame before it, so read as many as possible at once.
  const decodePixels = animated
    ? Math.max(options.maxPixels, animationDecodePixels)
    : options.maxPixels;
  const pages = Math.max(1, Math.floor(decodePixels / (width * height)));
  for (let page = 0; page < frames; page += pages) {
    const decoded = sharp(bytes, {
      page,
      pages: Math.min(pages, frames - page),
      limitInputPixels: decodePixels,
      failOn: 'warning',
    });
    // Animated WebP uses a sequential 1x1 raw decode so every frame's bitstream is decoded
    // without .stats()'s random-access multi-pass statistics; stills keep .stats() to bound
    // peak RSS on large images.
    if (animated) await decoded.resize(1, 1, { fit: 'fill' }).raw().toBuffer();
    else await decoded.stats();
  }
  if (gainMap) await decodeGainMap(gainMap.map);
  const swap =
    metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
  process.stdout.write(
    JSON.stringify({
      model: gainMap
        ? `gain-map-${gainMap.family}-jpeg`
        : animated
          ? 'animated-sdr-webp'
          : `sdr-${metadata.format}`,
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
  process.stdout.write(
    JSON.stringify(message === 'avif-container' ? { container: 'avif' } : { rejected: safe })
  );
}
