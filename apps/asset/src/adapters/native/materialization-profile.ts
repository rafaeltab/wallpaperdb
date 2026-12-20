import type { Sharp } from 'sharp';

class StoredEncodingError extends Error {
  readonly _tag = 'StoredEncodingError';
}

type StoredFormat = 'jpg' | 'png' | 'webp' | 'avif' | 'gif';
/** Materialized encoding profiles, pinned to sharp 0.33.5 / libvips 8.15.3 (aom 3.9.1, libheif
 * 1.18.2, cgif 0.4.1, libimagequant 2.4.1) at libvips concurrency 1. */
export type StoredEncodingProfile = 'sdr-hq-1' | 'sdr-hq-2';

/** The formats each profile encodes. */
export const storedProfileFormats: Readonly<
  Record<StoredEncodingProfile, ReadonlySet<StoredFormat>>
> = {
  'sdr-hq-1': new Set(['jpg', 'png', 'webp']),
  'sdr-hq-2': new Set(['jpg', 'png', 'webp', 'avif', 'gif']),
};

/** Encodes a static 8-bit SDR output with a Materialized profile. `sdr-hq-1`: JPEG quality 100
 * with 4:4:4 sampling, PNG losslessly at compression level 9 and WebP losslessly. `sdr-hq-2`
 * adds AVIF at quality 100 with 4:4:4 8-bit samples and GIF with the full 256-color palette.
 * Efforts come from `scripts/measure-reuse.ts efforts` at the largest 7680x4320 output: AVIF
 * effort 6 took 25 s and GIF effort 10 took 21 s against the 30 s deadline, while the chosen
 * AVIF 4 and GIF 7 took at most 6.9 s and 12.6 s. */
export function encodeStored(
  image: Sharp,
  format: StoredFormat,
  profile: StoredEncodingProfile
): Sharp {
  if (!storedProfileFormats[profile].has(format))
    throw new StoredEncodingError(`The ${profile} profile does not encode ${format}`);
  switch (format) {
    case 'jpg':
      return image.jpeg({ quality: 100, chromaSubsampling: '4:4:4' });
    case 'png':
      return image.png({ compressionLevel: 9 });
    case 'webp':
      return image.webp({ lossless: true });
    case 'avif':
      return image.avif({ quality: 100, chromaSubsampling: '4:4:4', bitdepth: 8, effort: 4 });
    case 'gif':
      return image.gif({ colours: 256, effort: 7, dither: 1 });
  }
}
