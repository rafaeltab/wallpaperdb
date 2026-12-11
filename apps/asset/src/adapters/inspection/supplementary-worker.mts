import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { alphaCoverage, encodingSignals, iccSignals } from './encoding.js';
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
  const profile = metadata.icc ? iccSignals(metadata.icc) : undefined;
  // PNG cICP primaries take precedence over iCCP; untagged web images default to sRGB.
  const gamut =
    signals.gamut !== undefined
      ? signals.gamut
      : profile
        ? profile.gamut
        : ['srgb', 'rgb16', 'b-w', 'grey16'].includes(metadata.space ?? '')
          ? 'srgb'
          : null;
  const hdr = signals.hdr || profile?.hdr === true;
  let alpha: 'opaque' | 'binary' | 'fractional' = 'opaque';
  if (metadata.hasAlpha) {
    const wide = metadata.depth === 'ushort';
    const coverage = alphaCoverage(wide ? 65535 : 255);
    // Streams every decoded frame's alpha samples without retaining the image.
    // Raw ushort output alone reduces samples to 8 bits first; keep the stored 16-bit space.
    const source = sharp(bytes, options);
    const decoded = (
      wide ? source.toColourspace(String(metadata.space) === 'grey16' ? 'grey16' : 'rgb16') : source
    )
      // biome-ignore lint/plugin/noTypeAssertion: sharp types extractChannel as 0-3 but its runtime validates any band index 0-4; alpha is the last band
      .extractChannel((metadata.channels - 1) as 0 | 1 | 2 | 3)
      .raw(wide ? { depth: 'ushort' } : {});
    for await (const chunk of decoded) coverage.add(chunk);
    alpha = coverage.result();
  }
  process.stdout.write(
    JSON.stringify({
      facts: {
        // HDR and gain-map encodings are not qualified for supplementary facts yet.
        range: hdr || signals.gainMap ? null : 'sdr',
        gamut,
        depth:
          signals.gainMap || signals.bits === null ? null : { kind: 'single', bits: signals.bits },
        alpha,
      },
    })
  );
} catch {
  process.stdout.write(JSON.stringify({ uninspectable: true }));
}
