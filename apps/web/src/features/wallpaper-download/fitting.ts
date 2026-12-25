import type { DeviceSize } from '@/features/device-sizes';
import { type Offer, offeredBits } from './offers';

/** Asset rounds halves up. */
const scaled = (length: number, by: number, of: number) =>
  Math.floor((2 * length * by + of) / (2 * of));

/** The size Asset gives a picture that has to fit inside a box. Like Asset, it takes the box itself
 * when that is one pixel away and not larger than the picture. */
function fitInside(native: DeviceSize, box: DeviceSize): DeviceSize {
  const widthLimits = box.width * native.height <= box.height * native.width;
  const fitted = widthLimits
    ? { width: box.width, height: scaled(native.height, box.width, native.width) }
    : { width: scaled(native.width, box.height, native.height), height: box.height };
  const nearly =
    Math.abs(box.width - fitted.width) <= 1 && Math.abs(box.height - fitted.height) <= 1;
  return nearly && box.width <= native.width && box.height <= native.height ? box : fitted;
}

type Fit = (DeviceSize & { readonly kind: 'fits' }) | { readonly kind: 'enlarges' | 'unsupported' };

function fitFrom(native: Offer['coverage'][number], box: DeviceSize): Fit {
  const { width, height } = fitInside(native, box);
  if (width > native.width || height > native.height) return { kind: 'enlarges' };
  const limits = native.limits;
  const possible =
    limits?.fits.includes('INSIDE') &&
    Math.min(width, height) >= 1 &&
    width <= limits.maxWidth &&
    height <= limits.maxHeight &&
    width * height <= limits.maxPixels;
  return possible ? { kind: 'fits', width, height } : { kind: 'unsupported' };
}

const area = ({ width, height }: DeviceSize) => width * height;

/** The size an output gets inside a box. Asset uses the smallest picture that is large enough. */
export function fitOffer({ coverage }: Offer, box: DeviceSize): Fit {
  const fits = [...coverage]
    .sort((a, b) => area(a) - area(b))
    .map((native) => fitFrom(native, box));
  return (
    fits.find(({ kind }) => kind === 'fits') ??
    fits.find(({ kind }) => kind === 'unsupported') ?? { kind: 'enlarges' }
  );
}

export function renditionUrl(
  original: { readonly url: string; readonly alpha: string | null },
  offer: Offer,
  box: DeviceSize
) {
  // Preserving an opaque original would rule out larger Sources that have transparency.
  const keepsTransparency = offer.alpha !== 'opaque' && offer.alpha === original.alpha;
  const selectors = new URLSearchParams({
    w: String(box.width),
    h: String(box.height),
    fit: 'inside',
    format: offer.format,
    range: offer.range,
    gamut: offer.gamut,
    motion: offer.motion,
    transparency: keepsTransparency ? 'preserve' : 'coerce',
  });
  // Asset has no selector for the two depths of a gain map.
  if (offer.depth.kind === 'SINGLE') selectors.set('depth', String(offeredBits(offer.depth)));
  return `${original.url}?${selectors}`;
}
