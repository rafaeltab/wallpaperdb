import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import sharp from 'sharp';
import { z } from 'zod';
import {
  alphaCoverage,
  encodingSignals,
  iccSignals,
  stripPngMetadataTransform,
} from '../native/index.js';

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

async function encodeBounded(space: string | undefined) {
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
  if (input.format === 'jpg') transformer = transformer.jpeg({ quality: 90, progressive: true });
  else if (input.format === 'png') transformer = transformer.png({ compressionLevel: 6 });
  else transformer = transformer.webp({ quality: 90 });

  const source =
    input.format === 'png' ? transformer.pipe(stripPngMetadataTransform()) : transformer;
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

async function readHeaderPrefix(path: string, byteLength: number) {
  const handle = await open(path, 'r');
  try {
    const size = Math.min(byteLength, 262144);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function inspectOutput(byteLength: number, digest: string) {
  const options = { failOn: 'warning', limitInputPixels: input.width * input.height } as const;
  const outMeta = await sharp(input.outputPath, options).metadata();
  if (
    outMeta.format !== sharpFormats[input.format] ||
    !outMeta.channels ||
    (outMeta.orientation !== undefined && outMeta.orientation !== 1) ||
    outMeta.width !== input.width ||
    outMeta.height !== input.height ||
    outMeta.exif ||
    outMeta.xmp ||
    outMeta.iptc
  )
    throw new Error('Output verification failed');

  const header = await readHeaderPrefix(input.outputPath, byteLength);
  const signals = encodingSignals(input.format, header);
  const profile = outMeta.icc ? iccSignals(outMeta.icc) : undefined;
  const gamut =
    signals.gamut !== undefined
      ? signals.gamut
      : profile
        ? profile.gamut
        : ['srgb', 'rgb16', 'b-w', 'grey16'].includes(outMeta.space ?? '')
          ? 'srgb'
          : null;
  const hdr = signals.hdr || profile?.hdr === true;
  const bits =
    signals.bits ?? (outMeta.depth === 'ushort' ? 16 : outMeta.depth === 'uchar' ? 8 : null);
  let alpha: 'opaque' | 'binary' | 'fractional' = 'opaque';
  if (outMeta.hasAlpha) {
    const wide = outMeta.depth === 'ushort';
    const coverage = alphaCoverage(wide ? 65535 : 255);
    const reader = sharp(input.outputPath, options);
    const decoded = (
      wide ? reader.toColourspace(String(outMeta.space) === 'grey16' ? 'grey16' : 'rgb16') : reader
    )
      .extractChannel((outMeta.channels - 1) as 0 | 1 | 2 | 3)
      .raw(wide ? { depth: 'ushort' } : {});
    for await (const chunk of decoded) coverage.add(chunk);
    alpha = coverage.result();
  }
  return {
    width: outMeta.width,
    height: outMeta.height,
    format: input.format,
    mimeType: mimeByFormat[input.format],
    byteLength,
    digest,
    motion: 'static' as const,
    range: hdr || signals.gainMap ? null : ('sdr' as const),
    gamut,
    depth: bits === null ? null : { kind: 'single' as const, bits },
    alpha,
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
  const encoded = await encodeBounded(sourceMeta.space);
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
