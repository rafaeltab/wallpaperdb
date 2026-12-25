import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import {
  encodingSignals,
  iccSignals,
  inspectSharpFacts,
  readGainMapJpeg,
} from '../native/index.js';

class SupplementaryWorkerError extends Error {
  readonly _tag = 'SupplementaryWorkerError';
}
const input = z
  .object({
    format: z.enum(['jpg', 'png', 'webp']),
    byteLength: z.number().int().positive(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    pixels: z.number().int().positive(),
  })
  .strict()
  .parse(JSON.parse(process.argv[2] ?? 'null'));
const sharpFormats = { jpg: 'jpeg', png: 'png', webp: 'webp' } as const;
const chunks: Buffer[] = [];
let length = 0;
for await (const chunk of process.stdin) {
  length += chunk.length;
  // Immutable Source bytes must match their verified intake facts exactly.
  if (length > input.byteLength) process.exit(2);
  chunks.push(chunk);
}
const bytes = Buffer.concat(chunks);
if (
  length !== input.byteLength ||
  createHash('sha256').update(bytes).digest('hex') !== input.digest
)
  process.exit(2);
try {
  const options = { animated: true, failOn: 'warning', limitInputPixels: input.pixels } as const;
  const metadata = await sharp(bytes, options).metadata();
  if (metadata.format !== sharpFormats[input.format] || !metadata.channels)
    throw new SupplementaryWorkerError('Source format changed');
  const signals = encodingSignals(input.format, bytes);
  const facts = await inspectSharpFacts(bytes, metadata, signals, options);
  process.stdout.write(JSON.stringify({ facts: gainMapFacts() ?? facts }));
  /** An admitted gain-map JPEG is an HDR picture in its base's primaries, with 8-bit samples
   * in both images. Any other gain-map declaration keeps its range and depth unknown. */
  function gainMapFacts() {
    if (!signals.gainMap) return undefined;
    if (metadata.icc && iccSignals(metadata.icc).hdr) return undefined;
    try {
      if (!readGainMapJpeg(bytes)) return undefined;
    } catch {
      return undefined;
    }
    const depth = { kind: 'gain-map' as const, baseBits: 8, mapBits: 8 };
    return { ...facts, range: 'hdr' as const, depth };
  }
} catch {
  process.stdout.write(JSON.stringify({ uninspectable: true }));
}
