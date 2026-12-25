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

const formatNames: Readonly<Record<string, string>> = { jpg: 'JPEG', webp: 'WebP' };
export const formatName = (format: string) => formatNames[format] ?? format.toUpperCase();

type Color = { readonly range: string | null; readonly gamut: string | null };
const colorValue = ({ range, gamut }: Color) => `${range}:${gamut}`;
const knownGamuts: Readonly<Record<string, string>> = gamutNames;
export const gamutName = (gamut: string) => knownGamuts[gamut] ?? gamut;
export const colorName = ({ range, gamut }: Color) =>
  `${range?.toUpperCase() ?? 'Unknown range'} · ${gamut === null ? 'Unknown colors' : gamutName(gamut)}`;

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

export const matchingOffers = (offers: readonly Offer[], color?: string, format?: string) =>
  offers.filter((offer) => colorValue(offer) === color && offer.format === format);
