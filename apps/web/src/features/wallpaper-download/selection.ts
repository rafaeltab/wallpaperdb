import type { DeviceSize } from '@/features/device-sizes';
import type { DetailedAssetCapability } from '@/lib/graphql/types';
import { type FitResult, fitOffer, renditionUrl, type SizeLimits, type SizeSpec } from './fitting';
import { describeLosses } from './losses';
import {
  alphaPreserved,
  type Choice,
  colorChoices,
  depthChoices,
  depthKey,
  type FitMode,
  fitChoices,
  fitEnum,
  formatChoices,
  gamutChoices,
  isColorEncodableInGamut,
  isHexColor,
  matchingOffers,
  motionChoices,
  type Offer,
  type Original,
  offersFor,
  type TransparencyMode,
  transparencyChoices,
} from './offers';

interface AnnouncedAsset {
  readonly url: string;
  readonly capabilities: readonly DetailedAssetCapability[];
}

/** What the visitor asked for. Anything left out follows the original or automatic defaults. */
export interface EncodingRequest {
  readonly color?: string;
  readonly format?: string;
  readonly fit?: FitMode;
  readonly padding?: string;
  readonly depth?: string;
  readonly motion?: 'animated' | 'static';
  readonly transparency?: TransparencyMode;
  readonly background?: string;
}

export type RefusalReason =
  | 'limits'
  | 'fit'
  | 'depth'
  | 'motion'
  | 'transparency'
  | 'padding'
  | 'background-color'
  | 'background-gamut'
  | 'padding-color'
  | 'padding-gamut'
  | 'capabilities';

export type PresetAvailability = 'available' | 'enlarges' | 'unsupported';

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
      /** Fit applied when both axes were given; undefined for single-axis derivation. */
      readonly fit?: FitMode;
    }
  | { readonly kind: 'enlarges' }
  | {
      readonly kind: 'unsupported';
      readonly reason?: RefusalReason;
      readonly limits?: SizeLimits;
    };

export interface DownloadOptions {
  readonly colors: readonly Choice[];
  readonly gamuts: readonly Choice[];
  readonly formats: readonly Choice[];
  readonly fits: readonly Choice[];
  readonly depths: readonly Choice[];
  readonly motions: readonly Choice[];
  readonly transparencies: readonly Choice[];
  readonly transparentPaddingAvailable: boolean;
  /** The choices in use. Undefined when Asset can't transform the original. */
  readonly color?: Choice;
  readonly gamut?: Choice;
  readonly format?: Choice;
  readonly fit: FitMode;
  readonly depth: string;
  readonly motion?: 'animated' | 'static';
  readonly transparency?: TransparencyMode;
  /** What was asked for, but isn't available together with the choices in use. */
  readonly replaced: readonly Choice[];
  /** The largest picture that this color and format are made from. */
  readonly largest?: DeviceSize;
  /** Whether a preset size fits within the active color, format, and limits. */
  sizeAvailability(size: DeviceSize): PresetAvailability;
  outcome(size: SizeSpec): SizeOutcome;
}

/** Uses the first available choice, the closest to the original, when the asked one isn't. */
function choose(choices: readonly Choice[], asked: string | undefined) {
  const available = choices.filter((choice) => choice.available);
  const wanted = choices.find(({ value }) => value === asked);
  const used = available.find(({ value }) => value === asked) ?? available[0];
  return { used, value: used?.value, replaced: wanted && wanted !== used ? [wanted] : [] };
}

type NarrowedOffers =
  | { readonly kind: 'ok'; readonly offers: readonly Offer[] }
  | { readonly kind: 'refused'; readonly reason: RefusalReason };

const orRefused = (offers: readonly Offer[], reason: RefusalReason): NarrowedOffers =>
  offers.length > 0 ? { kind: 'ok', offers } : { kind: 'refused', reason };

function filterCoerce(offers: readonly Offer[], original: Original): NarrowedOffers {
  if (offers.some(({ alpha }) => alphaPreserved(alpha, original.alpha)))
    return { kind: 'refused', reason: 'transparency' };
  return orRefused(
    offers.filter(({ alpha }) => alpha === 'binary' || alpha === 'opaque'),
    'transparency'
  );
}

function filterBackground(
  offers: readonly Offer[],
  background: string | undefined,
  gamut: string | undefined
): NarrowedOffers {
  const color = background ?? '#ffffff';
  if (!isHexColor(color)) return { kind: 'refused', reason: 'background-color' };
  if (!isColorEncodableInGamut(color, gamut))
    return { kind: 'refused', reason: 'background-gamut' };
  return orRefused(
    offers.filter(({ alpha }) => alpha === 'opaque'),
    'transparency'
  );
}

function narrowByTransparency(
  offers: readonly Offer[],
  original: Original,
  request: EncodingRequest,
  gamut: string | undefined
): NarrowedOffers {
  if (!request.transparency) return { kind: 'ok', offers };
  if (request.transparency === 'background')
    return filterBackground(offers, request.background, gamut);
  if (request.transparency === 'preserve')
    return orRefused(
      offers.filter(({ alpha }) => alphaPreserved(alpha, original.alpha)),
      'transparency'
    );
  return filterCoerce(offers, original);
}

function narrowOffers(
  chosen: readonly Offer[],
  original: Original,
  request: EncodingRequest,
  gamut: string | undefined
): NarrowedOffers {
  if (chosen.length === 0) return { kind: 'refused', reason: 'capabilities' };
  const byDepth =
    request.depth && request.depth !== 'auto'
      ? chosen.filter(({ depth }) => depthKey(depth) === request.depth)
      : chosen;
  if (byDepth.length === 0) return { kind: 'refused', reason: 'depth' };
  const byMotion = request.motion
    ? byDepth.filter(({ motion }) => motion === request.motion)
    : byDepth;
  if (byMotion.length === 0) return { kind: 'refused', reason: 'motion' };
  return narrowByTransparency(byMotion, original, request, gamut);
}

function validatePadding(
  fit: FitMode,
  padding: string | undefined,
  transparentPaddingAvailable: boolean,
  bothAxes: boolean,
  gamut: string | undefined
): RefusalReason | undefined {
  if (!bothAxes || fit !== 'contain') return undefined;
  const value = padding ?? '#000000';
  if (value === 'transparent') return transparentPaddingAvailable ? undefined : 'padding';
  if (!isHexColor(value)) return 'padding-color';
  return isColorEncodableInGamut(value, gamut) ? undefined : 'padding-gamut';
}

const allFits: readonly FitMode[] = ['inside', 'contain', 'cover', 'fill'];

function fallbackFit(offer: Offer, size: DeviceSize): FitResult {
  const announced = new Set(offer.coverage.flatMap(({ limits }) => limits?.fits ?? []));
  const results = allFits
    .filter((candidate) => announced.has(fitEnum[candidate]))
    .map((candidate) => fitOffer(offer, size, candidate));
  return (
    results.find(({ kind }) => kind === 'fits') ??
    results.find(({ kind }) => kind === 'limit') ??
    results.find(({ kind }) => kind === 'enlarges') ?? { kind: 'unsupported' }
  );
}

function presetAvailability(
  offers: readonly Offer[],
  size: DeviceSize,
  fit: FitMode
): PresetAvailability {
  if (offers.length === 0) return 'unsupported';
  const fits = offers.map((offer) => {
    const direct = fitOffer(offer, size, fit);
    return direct.kind === 'fit' ? fallbackFit(offer, size) : direct;
  });
  if (fits.some(({ kind }) => kind === 'fits')) return 'available';
  if (fits.some(({ kind }) => kind === 'limit')) return 'unsupported';
  return fits.some(({ kind }) => kind === 'enlarges') ? 'enlarges' : 'unsupported';
}

function outcomeOf(
  narrowed: NarrowedOffers,
  context: {
    readonly url: string;
    readonly original: Original;
    readonly fit: FitMode;
    readonly request: EncodingRequest;
    readonly transparentPaddingAvailable: boolean;
    readonly gamut: string | undefined;
  },
  size: SizeSpec
): SizeOutcome {
  if (narrowed.kind === 'refused') return { kind: 'unsupported', reason: narrowed.reason };
  const bothAxes = size.width !== undefined && size.height !== undefined;
  const paddingError = validatePadding(
    context.fit,
    context.request.padding,
    context.transparentPaddingAvailable,
    bothAxes,
    context.gamut
  );
  if (paddingError) return { kind: 'unsupported', reason: paddingError };

  const fits = narrowed.offers.map((offer) => ({
    offer,
    fit: fitOffer(offer, size, context.fit),
  }));
  for (const { offer, fit } of fits)
    if (fit.kind === 'fits')
      return {
        kind: 'available',
        width: fit.width,
        height: fit.height,
        url: renditionUrl({ url: context.url, alpha: context.original.alpha }, offer, size, {
          fit: context.fit,
          padding: context.request.padding,
          transparency: context.request.transparency,
          background: context.request.background,
        }),
        losses: describeLosses(context.original, offer),
        reshaped: fit.reshaped,
        ...(bothAxes ? { fit: context.fit } : {}),
      };
  const limit = fits.find(({ fit }) => fit.kind === 'limit');
  if (limit?.fit.kind === 'limit')
    return { kind: 'unsupported', reason: 'limits', limits: limit.fit.limits };
  if (fits.some(({ fit }) => fit.kind === 'fit')) return { kind: 'unsupported', reason: 'fit' };
  if (fits.some(({ fit }) => fit.kind === 'enlarges')) return { kind: 'enlarges' };
  return { kind: 'unsupported', reason: 'capabilities' };
}

function effectiveTransparency(
  transparencies: readonly Choice[],
  chosen: readonly Offer[],
  original: Original,
  asked: TransparencyMode | undefined
): TransparencyMode | undefined {
  if (transparencies.length === 0) return undefined;
  if (asked) return asked;
  return chosen.some(({ alpha }) => alphaPreserved(alpha, original.alpha)) ? 'preserve' : 'coerce';
}

function effectiveMotion(
  motions: readonly Choice[],
  chosen: readonly Offer[],
  asked: EncodingRequest['motion']
): 'animated' | 'static' | undefined {
  if (motions.length === 0) return undefined;
  if (asked) return asked;
  return chosen[0]?.motion === 'animated' ? 'animated' : 'static';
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
  const color = choose(colors, request.color);
  const [activeRange, activeGamut] = color.value?.split(':') ?? [];
  const gamuts = gamutChoices(offers, original, activeRange);
  const formats = formatChoices(offers, color.value);
  const format = choose(formats, request.format);
  const chosen = matchingOffers(offers, color.value, format.value);
  const fit = request.fit ?? 'inside';
  const depths = depthChoices(offers, chosen, original);
  const motions = motionChoices(offers, chosen, original);
  const transparencies = transparencyChoices(offers, chosen, original);
  const transparentPaddingAvailable = chosen.some(({ alpha }) => alpha !== 'opaque');
  const narrowed = narrowOffers(chosen, original, request, activeGamut);
  const activeOffers = narrowed.kind === 'ok' ? narrowed.offers : chosen;
  const [largest] = activeOffers
    .flatMap(({ coverage }) => coverage)
    .sort((a, b) => b.width * b.height - a.width * a.height);

  return {
    colors,
    gamuts,
    formats,
    fits: fitChoices(offers, chosen, fit),
    depths,
    motions,
    transparencies,
    transparentPaddingAvailable,
    color: color.used,
    gamut: gamuts.find(({ value }) => value === activeGamut),
    format: format.used,
    fit,
    depth: request.depth ?? 'auto',
    motion: effectiveMotion(motions, chosen, request.motion),
    transparency: effectiveTransparency(transparencies, chosen, original, request.transparency),
    replaced: [...color.replaced, ...format.replaced],
    largest,
    sizeAvailability: (size) => presetAvailability(activeOffers, size, fit),
    outcome: (size) =>
      outcomeOf(
        narrowed,
        { url: asset.url, original, fit, request, transparentPaddingAvailable, gamut: activeGamut },
        size
      ),
  };
}
