import type {
  RenditionAlpha,
  RenditionFormat,
  RenditionRequest,
  SourceDepth,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import type { RenditionLimits } from './policy.js';

export type Format = RenditionFormat;

export const formatByMimeType: Readonly<Record<string, Format>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};
export const mimeTypeByFormat: Readonly<Record<Format, string>> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
};
export const alphaFormats: ReadonlySet<Format> = new Set(['png', 'webp', 'avif', 'gif']);
export const animatedFormats: ReadonlySet<Format> = new Set(['webp', 'avif', 'gif']);
export const resizeFormats: ReadonlySet<Format> = new Set(['jpg', 'png', 'webp']);
export const nonGainMapFormats: ReadonlySet<Format> = new Set(['png', 'webp', 'gif']);

export function exactFormatAllowsDepth(format: Format, depth: SourceDepth) {
  if (depth.kind !== 'single') return !nonGainMapFormats.has(format);
  if (format === 'webp' || format === 'gif') return depth.bits === 8;
  return !((format === 'jpg' || format === 'avif') && depth.bits === 16);
}

export const animated = (facts: SourceFacts) => (facts.animation?.frames ?? 1) > 1;
export const intakeRange = (facts: SourceFacts) =>
  /^(animated-)?sdr-/.test(facts.model) ? ('sdr' as const) : undefined;
export const effectiveAlpha = (facts: SourceFacts, supplementary: SupplementaryFacts | null) =>
  facts.hasAlpha === false ? ('opaque' as const) : (supplementary?.alpha ?? null);
export const withinLimits = (width: number, height: number, limits: RenditionLimits) =>
  width <= limits.maxWidth && height <= limits.maxHeight && width * height <= limits.maxPixels;
export const isOpaqueColorTransparency = (transparency: RenditionRequest['transparency']) =>
  transparency !== 'inherit' && transparency !== 'coerce' && transparency !== 'preserve';

export function formatSupportsAlpha(format: Format, alpha: RenditionAlpha) {
  if (format === 'jpg') return alpha === 'opaque';
  if (format === 'gif') return alpha !== 'fractional';
  return true;
}

export function sameDepth(a: SourceDepth, b: SourceDepth) {
  if (a.kind !== b.kind) return false;
  return a.kind === 'single' && b.kind === 'single'
    ? a.bits === b.bits
    : a.kind === 'gain-map' &&
        b.kind === 'gain-map' &&
        a.baseBits === b.baseBits &&
        a.mapBits === b.mapBits;
}

export function requestedFormat(
  request: RenditionRequest,
  sourceFormat: Format,
  reference: SourceFacts
): Format | undefined {
  if (request.format === 'inherit') return sourceFormat;
  return request.format === 'preserve' ? formatByMimeType[reference.mimeType] : request.format;
}

export function effectivePreserveRefDepth(
  request: RenditionRequest,
  refDepth: SourceDepth
): SourceDepth {
  return request.range === 'sdr' && refDepth.kind === 'gain-map'
    ? { kind: 'single', bits: refDepth.baseBits }
    : refDepth;
}

export function alphaPreserved(actual: RenditionAlpha, expected: RenditionAlpha) {
  if (expected === 'opaque') return actual === 'opaque';
  if (expected === 'binary') return actual === 'binary' || actual === 'fractional';
  return actual === 'fractional';
}

/** Exact rational half-up rounding for positive integer numerator/denominator. */
function roundHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

function proportionalInside(sourceW: number, sourceH: number, reqW: number, reqH: number) {
  const lhs = BigInt(reqW) * BigInt(sourceH);
  const rhs = BigInt(reqH) * BigInt(sourceW);
  const width = lhs <= rhs ? reqW : roundHalfUp(rhs, BigInt(sourceH));
  const height = lhs <= rhs ? roundHalfUp(lhs, BigInt(sourceW)) : reqH;
  return width >= 1 && height >= 1 ? { width, height } : undefined;
}

function resolveSingleAxis(
  fixed: number,
  fixedSource: number,
  otherSource: number,
  fit: RenditionRequest['fit'],
  fixedIsWidth: boolean
) {
  if (fixed > fixedSource) return undefined;
  if (fixed === fixedSource)
    return {
      width: fixedIsWidth ? fixedSource : otherSource,
      height: fixedIsWidth ? otherSource : fixedSource,
      exact: true,
    };
  if (fit !== undefined) return undefined;
  const derived = roundHalfUp(BigInt(fixed) * BigInt(otherSource), BigInt(fixedSource));
  if (derived < 1 || derived > otherSource) return undefined;
  return {
    width: fixedIsWidth ? fixed : derived,
    height: fixedIsWidth ? derived : fixed,
    exact: false,
  };
}

function resolveConcretePair(
  reqW: number,
  reqH: number,
  source: SourceFacts,
  fit: RenditionRequest['fit']
) {
  if (reqW === source.width && reqH === source.height)
    return { width: reqW, height: reqH, exact: true };
  if (fit !== undefined || reqW > source.width || reqH > source.height) return undefined;
  const inside = proportionalInside(source.width, source.height, reqW, reqH);
  if (!inside) return undefined;
  if (Math.abs(reqW - inside.width) > 1 || Math.abs(reqH - inside.height) > 1) return undefined;
  return { width: reqW, height: reqH, exact: false };
}

export function resolveProportionalTarget(
  request: RenditionRequest,
  source: SourceFacts,
  reference: SourceFacts
) {
  const width = request.width === 'preserve' ? reference.width : request.width;
  const height = request.height === 'preserve' ? reference.height : request.height;
  if (width === 'inherit' && height === 'inherit')
    return { width: source.width, height: source.height, exact: true };
  if (typeof width === 'number' && height === 'inherit')
    return resolveSingleAxis(width, source.width, source.height, request.fit, true);
  if (width === 'inherit' && typeof height === 'number')
    return resolveSingleAxis(height, source.height, source.width, request.fit, false);
  return resolveConcretePair(width as number, height as number, source, request.fit);
}
