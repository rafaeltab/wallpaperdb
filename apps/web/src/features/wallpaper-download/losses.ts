import { gamutName, type Offer, type Original, offeredBits, originalBits } from './offers';

function alphaLoss(original: Original, offer: Offer) {
  if (original.alpha === null || original.alpha === 'opaque') return undefined;
  if (offer.alpha === 'opaque') return 'Transparency removed';
  return original.alpha === 'fractional' && offer.alpha === 'binary'
    ? 'Partial transparency removed'
    : undefined;
}

/** What a download gives up compared with the original, as far as the original is known. */
export function describeLosses(original: Original, offer: Offer): string[] {
  const bits = offeredBits(offer.depth);
  return [
    original.range === 'hdr' && offer.range === 'sdr' && 'Converted to SDR',
    original.gamut &&
      offer.gamut !== original.gamut &&
      `Converted to ${gamutName(offer.gamut)} colors`,
    original.motion === 'animated' && offer.motion === 'static' && 'Still frame',
    bits < originalBits(original) && `Reduced to ${bits}-bit color`,
    alphaLoss(original, offer),
  ].filter((loss) => typeof loss === 'string');
}
