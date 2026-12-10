import type {
  RenditionAlpha,
  RenditionFormat,
  RenditionRequest,
  ResolvedRenditionGeometry,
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

function exactGeometry(
  width: number,
  height: number,
  fullFrameProportional: boolean
): ResolvedRenditionGeometry {
  return {
    width,
    height,
    exact: true,
    fullFrameProportional,
    framing: 'exact',
    contentWidth: width,
    contentHeight: height,
    padded: false,
  };
}

function proportionalGeometry(
  width: number,
  height: number,
  fullFrameProportional: boolean
): ResolvedRenditionGeometry {
  return {
    width,
    height,
    exact: false,
    fullFrameProportional,
    framing: 'proportional',
    contentWidth: width,
    contentHeight: height,
    padded: false,
  };
}

function withinOnePixel(
  reqW: number,
  reqH: number,
  inside: { readonly width: number; readonly height: number }
) {
  return Math.abs(reqW - inside.width) <= 1 && Math.abs(reqH - inside.height) <= 1;
}

function resolveSingleAxisGeometry(
  fixed: number,
  fixedSource: number,
  otherSource: number,
  fixedIsWidth: boolean
): ResolvedRenditionGeometry | undefined {
  if (fixed > fixedSource) return undefined;
  if (fixed === fixedSource)
    return exactGeometry(
      fixedIsWidth ? fixedSource : otherSource,
      fixedIsWidth ? otherSource : fixedSource,
      true
    );
  const derived = roundHalfUp(BigInt(fixed) * BigInt(otherSource), BigInt(fixedSource));
  if (derived < 1 || derived > otherSource) return undefined;
  return proportionalGeometry(fixedIsWidth ? fixed : derived, fixedIsWidth ? derived : fixed, true);
}

function resolveInsideFit(
  source: SourceFacts,
  inside: { readonly width: number; readonly height: number } | undefined
): ResolvedRenditionGeometry | undefined {
  if (!inside || inside.width > source.width || inside.height > source.height) return undefined;
  if (inside.width === source.width && inside.height === source.height)
    return exactGeometry(source.width, source.height, false);
  return proportionalGeometry(inside.width, inside.height, false);
}

function resolveCanvasFit(
  reqW: number,
  reqH: number,
  fit: 'contain' | 'cover' | 'fill',
  inside: { readonly width: number; readonly height: number } | undefined
): ResolvedRenditionGeometry | undefined {
  if (fit === 'contain') {
    if (!inside) return undefined;
    return {
      width: reqW,
      height: reqH,
      exact: false,
      fullFrameProportional: false,
      framing: 'contain',
      contentWidth: inside.width,
      contentHeight: inside.height,
      padded: true,
    };
  }
  return {
    width: reqW,
    height: reqH,
    exact: false,
    fullFrameProportional: false,
    framing: fit,
    contentWidth: reqW,
    contentHeight: reqH,
    padded: false,
  };
}

function resolveConcretePairGeometry(
  reqW: number,
  reqH: number,
  source: SourceFacts,
  fit: RenditionRequest['fit']
): ResolvedRenditionGeometry | undefined {
  if (reqW === source.width && reqH === source.height) return exactGeometry(reqW, reqH, true);
  const inside = proportionalInside(source.width, source.height, reqW, reqH);
  const fitsSource = reqW <= source.width && reqH <= source.height;
  if (fitsSource && inside && withinOnePixel(reqW, reqH, inside))
    return proportionalGeometry(reqW, reqH, true);
  if (fit === 'inside') return resolveInsideFit(source, inside);
  if (!fit || !fitsSource) return undefined;
  return resolveCanvasFit(reqW, reqH, fit, inside);
}

export function resolveRenditionGeometry(
  request: RenditionRequest,
  source: SourceFacts,
  reference: SourceFacts
): ResolvedRenditionGeometry | undefined {
  const width = request.width === 'preserve' ? reference.width : request.width;
  const height = request.height === 'preserve' ? reference.height : request.height;
  if (width === 'inherit' && height === 'inherit')
    return exactGeometry(source.width, source.height, true);
  if (typeof width === 'number' && height === 'inherit')
    return resolveSingleAxisGeometry(width, source.width, source.height, true);
  if (width === 'inherit' && typeof height === 'number')
    return resolveSingleAxisGeometry(height, source.height, source.width, false);
  return resolveConcretePairGeometry(width as number, height as number, source, request.fit);
}

/** Ahead-of-time materialization only admits full-frame matching-ratio targets (including the
 * allowed one-pixel correction); explicit fit modes cannot rescue a different-ratio target. */
export function resolveMaterializationGeometry(
  request: RenditionRequest,
  source: SourceFacts,
  reference: SourceFacts
): { readonly width: number; readonly height: number; readonly exact: boolean } | undefined {
  const geometry = resolveRenditionGeometry(request, source, reference);
  return geometry?.fullFrameProportional
    ? { width: geometry.width, height: geometry.height, exact: geometry.exact }
    : undefined;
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
