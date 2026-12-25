import sharp, { type Metadata, type SharpOptions } from 'sharp';
import { alphaCoverage, iccSignals, type EncodingSignals } from './encoding.js';

const srgbSpaces = new Set(['srgb', 'rgb16', 'b-w', 'grey16']);

function detectGamut(
  signals: EncodingSignals,
  profile: ReturnType<typeof iccSignals> | undefined,
  space: string | undefined
) {
  if (signals.gamut !== undefined) return signals.gamut;
  if (profile) return profile.gamut;
  return srgbSpaces.has(space ?? '') ? ('srgb' as const) : null;
}

async function scanAlpha(input: Buffer | string, metadata: Metadata, options: SharpOptions) {
  if (!metadata.hasAlpha || !metadata.channels) return 'opaque' as const;
  const wide = metadata.depth === 'ushort';
  const coverage = alphaCoverage(wide ? 65535 : 255);
  const reader = sharp(input, options);
  const prepared = wide
    ? reader.toColourspace(String(metadata.space) === 'grey16' ? 'grey16' : 'rgb16')
    : reader;
  const decoded = prepared
    // biome-ignore lint/plugin/noTypeAssertion: sharp types extractChannel as 0-3 but its runtime validates any band index 0-4; alpha is the last band
    .extractChannel((metadata.channels - 1) as 0 | 1 | 2 | 3)
    .raw(wide ? { depth: 'ushort' } : {});
  for await (const chunk of decoded) coverage.add(chunk);
  return coverage.result();
}

/** Classifies range, gamut, coded depth and pixel alpha coverage shared by inspection
 * and rendition workers without retaining full decoded frame buffers. */
export async function inspectSharpFacts(
  input: Buffer | string,
  metadata: Metadata,
  signals: EncodingSignals,
  options: SharpOptions
) {
  const profile = metadata.icc ? iccSignals(metadata.icc) : undefined;
  const hdr = signals.hdr || profile?.hdr === true;
  const alpha = await scanAlpha(input, metadata, options);
  return {
    range: hdr || signals.gainMap ? null : ('sdr' as const),
    gamut: detectGamut(signals, profile, metadata.space),
    depth:
      signals.gainMap || signals.bits === null
        ? null
        : { kind: 'single' as const, bits: signals.bits },
    alpha,
  };
}
