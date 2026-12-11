import type { Sharp } from 'sharp';

/** Encodes a static 8-bit SDR output with the `sdr-hq-1` Materialized profile: JPEG quality 100
 * with 4:4:4 sampling, PNG losslessly at compression level 9 and WebP losslessly. */
export function encodeSdrHq1(image: Sharp, format: 'jpg' | 'png' | 'webp'): Sharp {
  if (format === 'jpg') return image.jpeg({ quality: 100, chromaSubsampling: '4:4:4' });
  if (format === 'png') return image.png({ compressionLevel: 9 });
  return image.webp({ lossless: true });
}
