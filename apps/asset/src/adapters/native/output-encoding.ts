import sharp, { type Sharp } from 'sharp';
import {
  encodeStored,
  type StoredEncodingProfile,
  storedProfileFormats,
} from './materialization-profile.js';

/** Encodes rendition output: with its stored profile when it will be stored, otherwise with the
 * on-request delivery settings. */
export function encodeRendition(
  image: Sharp,
  format: 'jpg' | 'png' | 'webp' | 'avif' | 'gif',
  storedProfile?: StoredEncodingProfile
): Sharp {
  if (storedProfile && storedProfileFormats[storedProfile].has(format)) {
    // A stored profile pins one libvips thread; this runs in a single-job worker process.
    sharp.concurrency(1);
    return encodeStored(image, format, storedProfile);
  }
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
