import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import sharp, { type Metadata } from 'sharp';
import { z } from 'zod';
import {
  centeredPadding,
  convertSrgbPadding,
  pad16BitCanvas,
  type Padding16,
  readEncodingSignalsFile,
  readPngCicpFile,
  stripPngMetadataTransform,
  wrapTiff16,
} from '../native/index.js';
import { inspectSharpFacts } from '../native/sharp-facts.js';

const input = z
  .object({
    format: z.enum(['jpg', 'png', 'webp']),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    framing: z.enum(['proportional', 'contain', 'cover', 'fill']),
    contentWidth: z.number().int().positive(),
    contentHeight: z.number().int().positive(),
    padding: z.union([z.literal('transparent'), z.string().regex(/^#[0-9a-f]{6}$/)]).optional(),
    gamut: z.enum(['srgb', 'p3', 'rec2020']),
    depthBits: z.union([z.literal(8), z.literal(16)]),
    sourceByteLength: z.number().int().positive(),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    sourcePixels: z.number().int().positive(),
    maxOutputBytes: z.number().int().positive(),
    inputPath: z.string().min(1),
    outputPath: z.string().min(1),
  })
  .strict()
  .parse(JSON.parse(process.argv[2] ?? 'null'));

const sharpFormats = { jpg: 'jpeg', png: 'png', webp: 'webp' } as const;
const mimeByFormat = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;

async function streamSourceToFile(): Promise<boolean> {
  const hash = createHash('sha256');
  const writer = createWriteStream(input.inputPath, { flags: 'wx' });
  let length = 0;
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += buf.length;
      if (length > input.sourceByteLength) {
        writer.destroy();
        return false;
      }
      hash.update(buf);
      if (!writer.write(buf)) await once(writer, 'drain');
    }
    writer.end();
    await finished(writer);
    return length === input.sourceByteLength && hash.digest('hex') === input.sourceDigest;
  } catch {
    writer.destroy();
    return false;
  }
}

function encodeFormat(transformer: sharp.Sharp) {
  if (input.format === 'jpg') return transformer.jpeg({ quality: 90, progressive: true });
  if (input.format === 'png') return transformer.png({ compressionLevel: 6 });
  return transformer.webp({ quality: 90 });
}

function sourceBase() {
  return sharp(input.inputPath, {
    sequentialRead: true,
    failOn: 'warning',
    limitInputPixels: input.sourcePixels,
  }).rotate();
}

function displayedSize(sourceMeta: Metadata) {
  const w = Number(sourceMeta.width);
  const h = Number(sourceMeta.height);
  return Number(sourceMeta.orientation) >= 5 ? { width: h, height: w } : { width: w, height: h };
}

function resizedContent(sourceMeta: Metadata) {
  const displayed = displayedSize(sourceMeta);
  const base = sourceBase();
  return input.contentWidth === displayed.width && input.contentHeight === displayed.height
    ? base
    : base.resize(input.contentWidth, input.contentHeight, { fit: 'fill' });
}

type Padding = NonNullable<typeof input.padding>;

function padding16(padding: Padding, grey: boolean): Padding16 {
  if (padding === 'transparent') return { color: grey ? [0] : [0, 0, 0], alpha: 0 };
  const [r, g, b] = convertSrgbPadding(padding, input.gamut, 65535);
  return { color: grey ? [r] : [r, g, b], alpha: 65535 };
}

function neutralPadding(padding: Padding) {
  if (padding === 'transparent') return true;
  const [r, g, b] = convertSrgbPadding(padding, input.gamut, 65535);
  return r === g && g === b;
}

async function buildContain16Pipeline(sourceMeta: Metadata, padding: Padding) {
  const grey = String(sourceMeta.space) === 'grey16' && neutralPadding(padding);
  const space = grey ? 'grey16' : 'rgb16';
  const raw = await resizedContent(sourceMeta)
    .toColourspace(space)
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  const padded = pad16BitCanvas({
    src: new Uint16Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength / 2),
    srcChannels: raw.info.channels,
    contentWidth: input.contentWidth,
    contentHeight: input.contentHeight,
    width: input.width,
    height: input.height,
    padding: padding16(padding, grey),
  });
  const tiff = wrapTiff16(
    input.width,
    input.height,
    padded.channels,
    padded.pixels,
    sourceMeta.icc
  );
  return sharp(tiff, { failOn: 'warning', limitInputPixels: input.width * input.height })
    .keepIccProfile()
    .toColourspace(space)
    .png({ compressionLevel: 6 });
}

async function buildContain8Pipeline(sourceMeta: Metadata, padding: Padding) {
  const pad = centeredPadding(input.width, input.height, input.contentWidth, input.contentHeight);
  const transparent = padding === 'transparent';
  const [r, g, b] = transparent ? [0, 0, 0] : convertSrgbPadding(padding, input.gamut, 255);
  const background = { r, g, b, alpha: transparent ? 0 : 1 };
  const chromaticOnGray = sourceMeta.space === 'b-w' && (r !== g || g !== b);
  let base = resizedContent(sourceMeta);
  if (chromaticOnGray) {
    const promoted = await base
      .toColourspace('srgb')
      .keepIccProfile()
      .png({ compressionLevel: 0 })
      .toBuffer();
    base = sharp(promoted, { failOn: 'warning', limitInputPixels: input.width * input.height });
  }
  if (transparent) base = base.ensureAlpha(1);
  return encodeFormat(base.extend({ ...pad, background }).keepIccProfile());
}

async function buildResizePipeline(sourceMeta: Metadata) {
  if (input.framing === 'contain') {
    if (input.padding === undefined) throw new Error('Contain framing requires padding');
    return input.format === 'png' && input.depthBits === 16
      ? buildContain16Pipeline(sourceMeta, input.padding)
      : buildContain8Pipeline(sourceMeta, input.padding);
  }
  let transformer = sourceBase()
    .resize(
      input.width,
      input.height,
      input.framing === 'cover' ? { fit: 'cover', position: 'centre' } : { fit: 'fill' }
    )
    .keepIccProfile();
  if (input.format === 'png' && input.depthBits === 16)
    transformer = transformer.toColourspace(
      String(sourceMeta.space) === 'grey16' ? 'grey16' : 'rgb16'
    );
  return encodeFormat(transformer);
}

async function encodeBounded(sourceMeta: Metadata, preserveCicp: Buffer | undefined) {
  const transformer = await buildResizePipeline(sourceMeta);
  const source =
    input.format === 'png'
      ? transformer.pipe(stripPngMetadataTransform(preserveCicp))
      : transformer;
  const writer = createWriteStream(input.outputPath, { flags: 'wx' });
  const hash = createHash('sha256');
  let byteLength = 0;
  try {
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += buf.length;
      if (byteLength > input.maxOutputBytes) {
        transformer.destroy();
        source.destroy();
        writer.destroy();
        return { limitExceeded: true as const };
      }
      hash.update(buf);
      if (!writer.write(buf)) await once(writer, 'drain');
    }
    writer.end();
    await finished(writer);
    return { limitExceeded: false as const, byteLength, digest: hash.digest('hex') };
  } catch (error) {
    transformer.destroy();
    source.destroy();
    writer.destroy();
    throw error;
  }
}

function assertValidOutputMetadata(outMeta: Metadata) {
  const upright = outMeta.orientation === undefined || outMeta.orientation === 1;
  const clean = !outMeta.exif && !outMeta.xmp && !outMeta.iptc;
  const matched =
    outMeta.format === sharpFormats[input.format] &&
    Boolean(outMeta.channels) &&
    outMeta.width === input.width &&
    outMeta.height === input.height;
  if (!upright || !clean || !matched) throw new Error('Output verification failed');
}

async function inspectOutput(byteLength: number, digest: string) {
  const options = { failOn: 'warning', limitInputPixels: input.width * input.height } as const;
  const outMeta = await sharp(input.outputPath, options).metadata();
  assertValidOutputMetadata(outMeta);
  const signals = await readEncodingSignalsFile(input.format, input.outputPath, byteLength);
  const classified = await inspectSharpFacts(input.outputPath, outMeta, signals, options);
  return {
    width: input.width,
    height: input.height,
    format: input.format,
    mimeType: mimeByFormat[input.format],
    byteLength,
    digest,
    motion: 'static' as const,
    ...classified,
    orientation: outMeta.orientation ?? 1,
  };
}

try {
  const valid = await streamSourceToFile();
  if (!valid) {
    await unlink(input.inputPath).catch(() => undefined);
    process.exit(2);
  }
  const sourceMeta = await sharp(input.inputPath, {
    failOn: 'warning',
    limitInputPixels: input.sourcePixels,
  }).metadata();
  if (sourceMeta.format !== sharpFormats[input.format] || (sourceMeta.pages ?? 1) !== 1) {
    await unlink(input.inputPath).catch(() => undefined);
    process.exit(3);
  }
  const preserveCicp =
    input.format === 'png'
      ? await readPngCicpFile(input.inputPath, input.sourceByteLength)
      : undefined;
  const encoded = await encodeBounded(sourceMeta, preserveCicp);
  await unlink(input.inputPath).catch(() => undefined);
  if (encoded.limitExceeded) {
    await unlink(input.outputPath).catch(() => undefined);
    process.stdout.write(JSON.stringify({ limitExceeded: true }));
  } else {
    const facts = await inspectOutput(encoded.byteLength, encoded.digest);
    process.stdout.write(JSON.stringify({ facts }));
  }
} catch {
  await unlink(input.inputPath).catch(() => undefined);
  await unlink(input.outputPath).catch(() => undefined);
  process.exit(1);
}
