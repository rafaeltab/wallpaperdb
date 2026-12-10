import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import sharp, { type Metadata } from 'sharp';
import { z } from 'zod';
import {
  readEncodingSignalsFile,
  readPngCicpFile,
  stripPngMetadataTransform,
} from '../native/index.js';
import { inspectSharpFacts } from '../native/sharp-facts.js';

const input = z
  .object({
    format: z.enum(['jpg', 'png', 'webp']),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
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

function buildResizePipeline(space: string | undefined) {
  let transformer = sharp(input.inputPath, {
    sequentialRead: true,
    failOn: 'warning',
    limitInputPixels: input.sourcePixels,
  })
    .rotate()
    .resize(input.width, input.height, { fit: 'fill' })
    .keepIccProfile();
  if (input.format === 'png' && input.depthBits === 16)
    transformer = transformer.toColourspace(space === 'grey16' ? 'grey16' : 'rgb16');
  if (input.format === 'jpg') return transformer.jpeg({ quality: 90, progressive: true });
  if (input.format === 'png') return transformer.png({ compressionLevel: 6 });
  return transformer.webp({ quality: 90 });
}

async function encodeBounded(space: string | undefined, preserveCicp: Buffer | undefined) {
  const transformer = buildResizePipeline(space);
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
  const encoded = await encodeBounded(sourceMeta.space, preserveCicp);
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
