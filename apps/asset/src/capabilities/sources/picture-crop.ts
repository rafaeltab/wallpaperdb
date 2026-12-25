import type { SourceFacts } from './contract.js';
import type { PictureCropPixels, PictureCropRegion } from './contract/picture-crop.js';

const fraction = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;

/** Resolves a crop to whole displayed pixels, or nothing when it is not a region of the picture
 * that is square in displayed pixels. Fractional edges snap to the nearest pixel, and a side
 * may differ from the other by at most one pixel before snapping. */
export function resolvePictureCrop(
  picture: Pick<SourceFacts, 'width' | 'height'>,
  region: PictureCropRegion
): PictureCropPixels | undefined {
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(fraction) || x + width > 1 || y + height > 1) return undefined;
  const pixelWidth = width * picture.width;
  const pixelHeight = height * picture.height;
  const size = Math.round(Math.min(pixelWidth, pixelHeight));
  if (size < 1 || Math.abs(pixelWidth - pixelHeight) > 1) return undefined;
  return {
    left: Math.min(Math.round(x * picture.width), picture.width - size),
    top: Math.min(Math.round(y * picture.height), picture.height - size),
    size,
  };
}
