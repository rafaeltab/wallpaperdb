import type { Sharp } from 'sharp';
import { encodeSdrHq1 } from './materialization-profile.js';

/** Encodes rendition output: with its stored profile when it will be stored, otherwise with the
 * on-request delivery settings. */
export function encodeRendition(
  image: Sharp,
  format: 'jpg' | 'png' | 'webp' | 'avif' | 'gif',
  storedProfile?: 'sdr-hq-1'
): Sharp {
  if (storedProfile === 'sdr-hq-1' && (format === 'jpg' || format === 'png' || format === 'webp'))
    return encodeSdrHq1(image, format);
  switch (format) {
    case 'jpg':
      return image.jpeg({ quality: 90, progressive: true });
    case 'png':
      return image.png({ compressionLevel: 6 });
    case 'webp':
      return image.webp({ quality: 90 });
    case 'avif':
      // Higher efforts took over 20 s for smooth 8K content in the rendition measurement.
      return image.avif({ quality: 60, effort: 1 });
    case 'gif':
      // gifsave makes alpha binary: below 50 percent is transparent, otherwise opaque.
      return image.gif();
  }
}
