import type { DeviceSize } from '@/features/device-sizes';
import { fitEnum, type FitMode, type Offer, offeredBits, type TransparencyMode } from './offers';

/** A requested size: fixed width and height, or one axis derived from the original's shape. */
export type SizeSpec =
  | { readonly width: number; readonly height: number }
  | { readonly width: number; readonly height?: undefined }
  | { readonly width?: undefined; readonly height: number };

/** Raw custom width/height strings before parsing. */
export interface CustomSizeInput {
  readonly width: string;
  readonly height: string;
}

export type ParsedCustomSize =
  | { readonly kind: 'valid'; readonly size: SizeSpec }
  | { readonly kind: 'empty' }
  | { readonly kind: 'invalid' };

export interface SizeLimits {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxPixels: number;
}

const positiveWhole = /^[1-9][0-9]*$/;

function parseAxis(raw: string): number | 'empty' | 'invalid' {
  const trimmed = raw.trim();
  if (trimmed === '') return 'empty';
  if (!positiveWhole.test(trimmed)) return 'invalid';
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 'invalid';
}

/** Parses editable width and height inputs without silently clamping or coercing decimals. */
export function parseCustomSize({ width, height }: CustomSizeInput): ParsedCustomSize {
  const w = parseAxis(width);
  const h = parseAxis(height);
  if (w === 'invalid' || h === 'invalid') return { kind: 'invalid' };
  if (w === 'empty')
    return h === 'empty' ? { kind: 'empty' } : { kind: 'valid', size: { height: h } };
  if (h === 'empty') return { kind: 'valid', size: { width: w } };
  return { kind: 'valid', size: { width: w, height: h } };
}

/** Asset rounds halves up with exact integer arithmetic. */
const scaled = (length: number, by: number, of: number) =>
  Number((2n * BigInt(length) * BigInt(by) + BigInt(of)) / (2n * BigInt(of)));

const withinOnePixel = (box: DeviceSize, inside: DeviceSize) =>
  Math.abs(box.width - inside.width) <= 1 && Math.abs(box.height - inside.height) <= 1;

/** The size Asset gives a picture that has to fit inside a box. */
function proportionalInside(native: DeviceSize, box: DeviceSize): DeviceSize {
  const widthLimits =
    BigInt(box.width) * BigInt(native.height) <= BigInt(box.height) * BigInt(native.width);
  return widthLimits
    ? { width: box.width, height: scaled(native.height, box.width, native.width) }
    : { width: scaled(native.width, box.height, native.height), height: box.height };
}

export type FitResult =
  | (DeviceSize & { readonly kind: 'fits'; readonly reshaped: boolean })
  | { readonly kind: 'limit'; readonly limits: SizeLimits }
  | { readonly kind: 'enlarges' | 'fit' | 'unsupported' };

type Coverage = Offer['coverage'][number];

function exceedsLimits(size: DeviceSize, limits: SizeLimits) {
  return (
    size.width > limits.maxWidth ||
    size.height > limits.maxHeight ||
    size.width * size.height > limits.maxPixels
  );
}

function toSizeLimits(limits: NonNullable<Coverage['limits']>): SizeLimits {
  return {
    maxWidth: limits.maxWidth,
    maxHeight: limits.maxHeight,
    maxPixels: limits.maxPixels,
  };
}

function deriveSingleAxis(native: DeviceSize, size: SizeSpec): DeviceSize | undefined {
  if (size.width !== undefined) {
    return {
      width: size.width,
      height:
        size.width === native.width
          ? native.height
          : scaled(native.height, size.width, native.width),
    };
  }
  if (size.height !== undefined) {
    return {
      width:
        size.height === native.height
          ? native.width
          : scaled(native.width, size.height, native.height),
      height: size.height,
    };
  }
  return undefined;
}

function fitSingleAxis(native: Coverage, size: SizeSpec): FitResult {
  const limits = native.limits;
  const derived = limits && deriveSingleAxis(native, size);
  if (!limits || !derived) return { kind: 'unsupported' };
  if (exceedsLimits(derived, limits)) return { kind: 'limit', limits: toSizeLimits(limits) };
  if (derived.width > native.width || derived.height > native.height) return { kind: 'enlarges' };
  if (Math.min(derived.width, derived.height) < 1) return { kind: 'unsupported' };
  return { kind: 'fits', ...derived, reshaped: false };
}

function isProportional(native: DeviceSize, box: DeviceSize, inside: DeviceSize) {
  const exact = box.width === native.width && box.height === native.height;
  const fitsSource = box.width <= native.width && box.height <= native.height;
  return exact || (fitsSource && withinOnePixel(box, inside));
}

function fitBothAxes(native: Coverage, box: DeviceSize, fit: FitMode): FitResult {
  const limits = native.limits;
  if (!limits) return { kind: 'unsupported' };
  const inside = proportionalInside(native, box);
  const proportional = isProportional(native, box, inside);
  const out = fit === 'inside' && !proportional ? inside : box;
  if (exceedsLimits(out, limits)) return { kind: 'limit', limits: toSizeLimits(limits) };
  if (out.width > native.width || out.height > native.height) return { kind: 'enlarges' };
  if (Math.min(out.width, out.height, inside.width, inside.height) < 1)
    return { kind: 'unsupported' };
  if (!limits.fits.includes(fitEnum[fit])) return { kind: 'fit' };
  return { kind: 'fits', ...out, reshaped: !proportional };
}

const area = ({ width, height }: DeviceSize) => width * height;

/** The size an output gets for a requested size and fit. Asset uses the smallest adequate picture. */
export function fitOffer({ coverage }: Offer, size: SizeSpec, fit: FitMode): FitResult {
  const fits = [...coverage]
    .sort((a, b) => area(a) - area(b))
    .map((native) =>
      size.width !== undefined && size.height !== undefined
        ? fitBothAxes(native, { width: size.width, height: size.height }, fit)
        : fitSingleAxis(native, size)
    );
  return (
    fits.find(({ kind }) => kind === 'fits') ??
    fits.find(({ kind }) => kind === 'limit') ??
    fits.find(({ kind }) => kind === 'fit') ??
    fits.find(({ kind }) => kind === 'enlarges') ?? { kind: 'unsupported' }
  );
}

export interface UrlOptions {
  readonly fit: FitMode;
  readonly padding?: string;
  readonly transparency?: TransparencyMode;
  readonly background?: string;
}

function transparencyParam(
  originalAlpha: string | null,
  offerAlpha: string,
  { transparency, background }: UrlOptions
) {
  if (transparency === 'background') return (background ?? '#ffffff').toLowerCase();
  if (transparency === 'preserve' || transparency === 'coerce') return transparency;
  // Preserving an opaque original would rule out larger Sources that have transparency.
  return offerAlpha !== 'opaque' && offerAlpha === originalAlpha ? 'preserve' : 'coerce';
}

export function renditionUrl(
  original: { readonly url: string; readonly alpha: string | null },
  offer: Offer,
  size: SizeSpec,
  urlOptions: UrlOptions
) {
  const selectors = new URLSearchParams();
  if (size.width !== undefined) selectors.set('w', String(size.width));
  if (size.height !== undefined) selectors.set('h', String(size.height));
  if (size.width !== undefined && size.height !== undefined) {
    selectors.set('fit', urlOptions.fit);
    if (urlOptions.fit === 'contain') {
      const padding = urlOptions.padding ?? '#000000';
      selectors.set('padding', padding === 'transparent' ? padding : padding.toLowerCase());
    }
  }
  selectors.set('format', offer.format);
  selectors.set('range', offer.range);
  selectors.set('gamut', offer.gamut);
  selectors.set('motion', offer.motion);
  selectors.set('transparency', transparencyParam(original.alpha, offer.alpha, urlOptions));
  // Asset has no selector for the two depths of a gain map.
  if (offer.depth.kind === 'SINGLE') selectors.set('depth', String(offeredBits(offer.depth)));
  return `${original.url}?${selectors}`;
}
