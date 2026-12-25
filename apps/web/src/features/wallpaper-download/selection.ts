import type { DeviceSize } from '@/features/device-sizes';
import type { DetailedAssetCapability } from '@/lib/graphql/types';
import { fitOffer, renditionUrl } from './fitting';
import { describeLosses } from './losses';
import {
  type Choice,
  colorChoices,
  formatChoices,
  matchingOffers,
  type Offer,
  type Original,
  offersFor,
} from './offers';

interface AnnouncedAsset {
  readonly url: string;
  readonly capabilities: readonly DetailedAssetCapability[];
}

/** What the visitor asked for. Anything left out follows the original. */
export interface EncodingRequest {
  readonly color?: string;
  readonly format?: string;
}

/** What a download of one size becomes. */
export type SizeOutcome =
  | {
      readonly kind: 'available';
      readonly width: number;
      readonly height: number;
      readonly url: string;
      readonly losses: readonly string[];
      /** The original has another shape than the chosen size. */
      readonly reshaped: boolean;
    }
  | { readonly kind: 'enlarges' | 'unsupported' };

export interface DownloadOptions {
  readonly colors: readonly Choice[];
  readonly formats: readonly Choice[];
  /** The choices in use. Undefined when Asset can't transform the original. */
  readonly color?: Choice;
  readonly format?: Choice;
  /** What was asked for, but isn't available together with the choices in use. */
  readonly replaced: readonly Choice[];
  /** The largest picture that this color and format are made from. */
  readonly largest?: DeviceSize;
  outcome(size: DeviceSize): SizeOutcome;
}

function choose(choices: readonly Choice[], asked: string | undefined, closest?: string) {
  const available = choices.filter((choice) => choice.available);
  const wanted = choices.find(({ value }) => value === asked);
  const used =
    available.find(({ value }) => value === asked) ??
    available.find(({ value }) => value === closest);
  return { used, replaced: wanted && wanted !== used ? [wanted] : [] };
}

function outcomeOf(
  offers: readonly Offer[],
  { url, original }: { readonly url: string; readonly original: Original },
  size: DeviceSize
): SizeOutcome {
  const fits = offers.map((offer) => ({ offer, fit: fitOffer(offer, size) }));
  for (const { offer, fit } of fits)
    if (fit.kind === 'fits')
      return {
        kind: 'available',
        width: fit.width,
        height: fit.height,
        url: renditionUrl({ url, alpha: original.alpha }, offer, size),
        losses: describeLosses(original, offer),
        reshaped: fit.width !== size.width || fit.height !== size.height,
      };
  return { kind: fits.some(({ fit }) => fit.kind === 'enlarges') ? 'enlarges' : 'unsupported' };
}

/** Everything a visitor can choose, from what Asset announces. The format follows the color, and
 * never the other way around: an incompatible format must not turn HDR into SDR. */
export function downloadOptions(
  asset: AnnouncedAsset,
  original: Original,
  request: EncodingRequest
): DownloadOptions {
  const offers = offersFor(asset.capabilities, original);
  const colors = colorChoices(offers, original);
  const closest = colors.find(({ available }) => available);
  const color = choose(colors, request.color, closest?.value);
  const formats = formatChoices(offers, color.used?.value);
  const format = choose(formats, request.format, formats.find(({ available }) => available)?.value);
  const chosen = matchingOffers(offers, color.used?.value, format.used?.value);
  const [largest] = chosen
    .flatMap(({ coverage }) => coverage)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  return {
    colors,
    formats,
    color: color.used,
    format: format.used,
    replaced: [...color.replaced, ...format.replaced],
    largest,
    outcome: (size) => outcomeOf(chosen, { url: asset.url, original }, size),
  };
}
