import { gamutNames, type OriginalCharacteristics } from '@/features/wallpaper-details';
import type { DetailedAssetCapability } from '@/lib/graphql/types';

/** The original that Asset compares every Rendition with. */
export interface Original extends OriginalCharacteristics {
  readonly width: number;
  readonly height: number;
}

/** One output that Asset can transform to, in the words of its selectors. */
export interface Offer {
  readonly format: string;
  readonly motion: string;
  readonly range: string;
  readonly gamut: string;
  readonly depth: NonNullable<DetailedAssetCapability['depth']>;
  readonly alpha: string;
  readonly coverage: DetailedAssetCapability['coverage'];
}

export interface Choice {
  readonly value: string;
  readonly label: string;
  readonly available: boolean;
}

export type FitMode = 'inside' | 'contain' | 'cover' | 'fill';
export type TransparencyMode = 'preserve' | 'background' | 'coerce';

const formatNames: Readonly<Record<string, string>> = { jpg: 'JPEG', webp: 'WebP' };
export const formatName = (format: string) => formatNames[format] ?? format.toUpperCase();

const fitNames: Readonly<Record<FitMode, string>> = {
  inside: 'Fit inside',
  contain: 'Contain (pad)',
  cover: 'Cover (crop)',
  fill: 'Fill (stretch)',
};
export const fitEnum: Readonly<Record<FitMode, 'INSIDE' | 'CONTAIN' | 'COVER' | 'FILL'>> = {
  inside: 'INSIDE',
  contain: 'CONTAIN',
  cover: 'COVER',
  fill: 'FILL',
};
export const fitName = (fit: FitMode) => fitNames[fit];
const fitOrder: readonly FitMode[] = ['inside', 'contain', 'cover', 'fill'];
export const isFitMode = (value: string): value is FitMode => fitOrder.some((fit) => fit === value);
export const isTransparencyMode = (value: string): value is TransparencyMode =>
  value === 'preserve' || value === 'background' || value === 'coerce';

type Color = { readonly range: string | null; readonly gamut: string | null };
export const colorValue = ({ range, gamut }: Color) => `${range}:${gamut}`;
const knownGamuts: Readonly<Record<string, string>> = gamutNames;
export const gamutName = (gamut: string) => knownGamuts[gamut] ?? gamut;
export const colorName = ({ range, gamut }: Color) =>
  `${range?.toUpperCase() ?? 'Unknown range'} · ${gamut === null ? 'Unknown colors' : gamutName(gamut)}`;

export const isHexColor = (value: string) => /^#[0-9a-f]{6}$/i.test(value);

const neutralHex = new Set(['#000000', '#ffffff']);
export const isColorEncodableInGamut = (hex: string, gamut: string | undefined) =>
  neutralHex.has(hex.toLowerCase()) || gamut === 'srgb' || gamut === 'p3';

/** An output with an unknown fact is only delivered unchanged. */
function transformableTo(capability: DetailedAssetCapability): Offer[] {
  const { kind, format, motion, range, gamut, depth, alpha, coverage } = capability;
  if (kind !== 'QUALIFIED' || !motion || !range || !gamut || !depth || !alpha) return [];
  return [
    {
      format: format.toLowerCase(),
      motion: motion.toLowerCase(),
      range: range.toLowerCase(),
      gamut: gamut.toLowerCase(),
      depth,
      alpha: alpha.toLowerCase(),
      coverage,
    },
  ];
}

const alphaLevels = ['opaque', 'binary', 'fractional'];

export const offeredBits = ({ bits, baseBits }: Offer['depth']) => bits ?? baseBits ?? 0;
export const originalBits = ({ depth }: Original) =>
  depth?.kind === 'gain-map' ? depth.baseBits : (depth?.bits ?? 0);

export const depthKey = (depth: Offer['depth']) =>
  depth.kind === 'GAIN_MAP' ? `gain-map:${depth.baseBits}:${depth.mapBits}` : String(depth.bits);

const originalDepthKey = (depth: Original['depth']) =>
  !depth
    ? undefined
    : depth.kind === 'gain-map'
      ? `gain-map:${depth.baseBits}:${depth.mapBits}`
      : String(depth.bits);

export const depthLabel = (depth: Offer['depth']) =>
  depth.kind === 'GAIN_MAP'
    ? `${depth.baseBits}-bit + ${depth.mapBits}-bit gain map`
    : `${depth.bits}-bit`;

export function alphaPreserved(actual: string, expected: string | null) {
  if (expected === 'fractional') return actual === 'fractional';
  return expected === 'binary' ? actual !== 'opaque' : actual === 'opaque';
}

/** How far an output is from the original. The first difference weighs the most. */
function distance(offer: Offer, original: Original): number[] {
  const depth = original.depth ? offeredBits(offer.depth) - originalBits(original) : 0;
  return [
    Number(offer.range !== original.range),
    Number(offer.gamut !== original.gamut),
    Number(offer.motion !== original.motion),
    original.alpha
      ? Math.abs(alphaLevels.indexOf(offer.alpha) - alphaLevels.indexOf(original.alpha))
      : 0,
    Math.max(0, -depth),
    Math.max(0, depth),
    Number(offer.format !== original.format),
  ];
}

function closestFirst(original: Original) {
  return (a: Offer, b: Offer) => {
    const left = distance(a, original);
    const right = distance(b, original);
    const index = left.findIndex((value, position) => value !== right[position]);
    return index < 0 ? 0 : left[index] - right[index];
  };
}

/** Everything Asset can transform to, starting with what keeps most of the original. */
export function offersFor(capabilities: readonly DetailedAssetCapability[], original: Original) {
  return capabilities.flatMap(transformableTo).sort(closestFirst(original));
}

/** Every color, with the original's first even when only the original itself has it. */
export function colorChoices(offers: readonly Offer[], original: Original): Choice[] {
  const own = colorValue(original);
  const offered = new Map(offers.map((offer) => [colorValue(offer), colorName(offer)]));
  return [...new Map([[own, colorName(original)], ...offered])].map(([value, label]) => ({
    value,
    label: value === own ? `${label} (original)` : label,
    available: offered.has(value),
  }));
}

/** Announced gamuts when more than one exists, marked by availability in the active range. */
export function gamutChoices(
  offers: readonly Offer[],
  original: Original,
  activeRange: string | undefined
): Choice[] {
  const ordered = [
    ...(original.gamut ? [original.gamut] : []),
    ...offers.map(({ gamut }) => gamut),
  ];
  const unique = [...new Set(ordered)];
  if (unique.length <= 1) return [];
  const inRange = new Set(
    offers.filter(({ range }) => range === activeRange).map(({ gamut }) => gamut)
  );
  return unique.map((gamut) => ({
    value: gamut,
    label: gamut === original.gamut ? `${gamutName(gamut)} (original)` : gamutName(gamut),
    available: inRange.has(gamut),
  }));
}

/** Every format, marked by whether it can hold this color. */
export function formatChoices(offers: readonly Offer[], color: string | undefined): Choice[] {
  const inColor = new Set(
    offers.filter((offer) => colorValue(offer) === color).map(({ format }) => format)
  );
  return [...new Set(offers.map(({ format }) => format))].map((format) => ({
    value: format,
    label: formatName(format),
    available: inColor.has(format),
  }));
}

export function fitChoices(
  offers: readonly Offer[],
  chosen: readonly Offer[],
  activeFit: FitMode
): Choice[] {
  const announced = new Set(
    offers.flatMap(({ coverage }) => coverage.flatMap(({ limits }) => limits?.fits ?? []))
  );
  const supported = new Set(
    chosen.flatMap(({ coverage }) => coverage.flatMap(({ limits }) => limits?.fits ?? []))
  );
  const list = fitOrder
    .filter((fit) => announced.has(fitEnum[fit]))
    .map((fit) => ({
      value: fit,
      label: fitName(fit),
      available: supported.has(fitEnum[fit]),
    }));
  if (list.length > 0 && !list.some(({ value }) => value === activeFit))
    return [{ value: activeFit, label: fitName(activeFit), available: false }, ...list];
  return list;
}

/** Announced depths when more than one exists, led by Automatic. */
export function depthChoices(
  offers: readonly Offer[],
  chosen: readonly Offer[],
  original: Original
): Choice[] {
  const unique = new Map(offers.map((offer) => [depthKey(offer.depth), offer.depth]));
  if (unique.size <= 1) return [];
  const supported = new Set(chosen.map((offer) => depthKey(offer.depth)));
  const own = originalDepthKey(original.depth);
  const sorted = [...unique.entries()].sort(([, a], [, b]) => offeredBits(a) - offeredBits(b));
  return [
    { value: 'auto', label: 'Automatic', available: true },
    ...sorted.map(([value, depth]) => ({
      value,
      label: value === own ? `${depthLabel(depth)} (original)` : depthLabel(depth),
      available: supported.has(value),
    })),
  ];
}

/** Motion choices when the original is animated or Asset offers multiple motions. */
export function motionChoices(
  offers: readonly Offer[],
  chosen: readonly Offer[],
  original: Original
): Choice[] {
  const motions = new Set(offers.map(({ motion }) => motion));
  if (original.motion !== 'animated' && motions.size <= 1) return [];
  const supported = new Set(chosen.map(({ motion }) => motion));
  return [
    {
      value: 'animated',
      label: original.motion === 'animated' ? 'Animated (original)' : 'Animated',
      available: supported.has('animated'),
    },
    { value: 'static', label: 'Still frame', available: supported.has('static') },
  ];
}

const colorFormatKey = (offer: Offer) => `${colorValue(offer)}|${offer.format}`;

export function transparencyChoices(
  offers: readonly Offer[],
  chosen: readonly Offer[],
  original: Original
): Choice[] {
  const transparent = original.alpha === 'fractional' || original.alpha === 'binary';
  if (!transparent && !offers.some(({ alpha }) => alpha !== 'opaque')) return [];
  const hasPreserve = chosen.some(({ alpha }) => alphaPreserved(alpha, original.alpha));
  const hasOpaque = chosen.some(({ alpha }) => alpha === 'opaque');
  const hasBinary = chosen.some(({ alpha }) => alpha === 'binary');
  const pairsWithPreserve = new Set(
    offers.filter(({ alpha }) => alphaPreserved(alpha, original.alpha)).map(colorFormatKey)
  );
  const anyNeedsCoerce = offers.some((offer) => !pairsWithPreserve.has(colorFormatKey(offer)));
  const list: Choice[] = [
    { value: 'preserve', label: 'Preserve (original)', available: hasPreserve },
    { value: 'background', label: 'Background color', available: hasOpaque },
  ];
  if (anyNeedsCoerce) {
    const label = !hasPreserve && hasBinary ? 'Reduce to binary' : 'Discard';
    list.push({
      value: 'coerce',
      label,
      available: !hasPreserve && (hasBinary || hasOpaque),
    });
  }
  return list;
}

export const matchingOffers = (offers: readonly Offer[], color?: string, format?: string) =>
  offers.filter((offer) => colorValue(offer) === color && offer.format === format);
