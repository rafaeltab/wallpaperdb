import type {
  AcceptedSource,
  Rendition,
  RenditionRead,
  RenditionRequest,
  SourceFacts,
  SourceInspection,
  SourceState,
  SupplementaryFacts,
} from './contract.js';
import type { RenditionLimits } from './policy.js';

type Format = Exclude<RenditionRequest['format'], 'preserve' | 'inherit'>;
type ResizeFormat = 'jpg' | 'png' | 'webp';
const formatByMimeType: Readonly<Record<string, Format>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};
const alphaFormats: ReadonlySet<Format> = new Set(['png', 'webp', 'avif', 'gif']);
const resizeFormats: ReadonlySet<Format> = new Set(['jpg', 'png', 'webp']);
const maxRetryAfterSeconds = 30;
const animated = (facts: SourceFacts) => (facts.animation?.frames ?? 1) > 1;
const intakeRange = (facts: SourceFacts) =>
  /^(animated-)?sdr-/.test(facts.model) ? ('sdr' as const) : undefined;
const effectiveAlpha = (facts: SourceFacts, supplementary: SupplementaryFacts | null) =>
  facts.hasAlpha === false ? ('opaque' as const) : (supplementary?.alpha ?? null);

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

function resolveProportionalTarget(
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

function hasCompleteSdrFacts(facts: SourceFacts, supplementary: SupplementaryFacts | null) {
  return (
    supplementary?.range === 'sdr' &&
    supplementary.gamut !== null &&
    effectiveAlpha(facts, supplementary) !== null
  );
}

function qualifiedDepthForFormat(
  format: Format,
  depth: SupplementaryFacts['depth']
): 8 | 16 | undefined {
  if (depth?.kind !== 'single') return undefined;
  if (depth.bits === 8) return 8;
  return format === 'png' && depth.bits === 16 ? 16 : undefined;
}

/** Single owner of static same-format SDR resize qualification shared with capabilities. */
export function qualifiedResizeDepthBits(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): 8 | 16 | undefined {
  const format = formatByMimeType[facts.mimeType];
  if (!format || !resizeFormats.has(format) || animated(facts)) return undefined;
  if (!hasCompleteSdrFacts(facts, supplementary)) return undefined;
  return qualifiedDepthForFormat(format, supplementary?.depth ?? null);
}

interface Candidate {
  readonly source: SourceFacts;
  readonly reference: SourceFacts;
  readonly sourceSup: SupplementaryFacts | null;
  readonly refSup: SupplementaryFacts | null;
  readonly format: Format;
  readonly isDefault: boolean;
}
const motionKept = (request: RenditionRequest, { source, reference }: Candidate) =>
  ({
    inherit: true,
    preserve: animated(source) === animated(reference),
    static: !animated(source),
    animated: animated(source),
  })[request.motion];
const resolvedRange = (facts: SourceFacts, sup: SupplementaryFacts | null) =>
  sup?.range ?? intakeRange(facts);
const rangeKept = (
  request: RenditionRequest,
  { source, reference, sourceSup, refSup, isDefault }: Candidate
) => {
  const current = resolvedRange(source, sourceSup);
  const ref = resolvedRange(reference, refSup);
  return {
    inherit: true,
    preserve: isDefault || (current !== undefined && current === ref),
    sdr: current === 'sdr',
    hdr: current === 'hdr',
  }[request.range];
};
const gamutKept = (request: RenditionRequest, { sourceSup, refSup, isDefault }: Candidate) => {
  if (request.gamut === 'inherit') return true;
  if (request.gamut === 'preserve')
    return isDefault || (sourceSup?.gamut != null && sourceSup.gamut === refSup?.gamut);
  return sourceSup?.gamut === request.gamut;
};
const singleBits = (sup: SupplementaryFacts | null) =>
  sup?.depth?.kind === 'single' ? sup.depth.bits : undefined;
const depthKept = (request: RenditionRequest, { sourceSup, refSup, isDefault }: Candidate) => {
  if (request.depth === 'auto' || request.depth === 'inherit') return true;
  if (request.depth === 'preserve')
    return (
      isDefault ||
      (singleBits(sourceSup) !== undefined && singleBits(sourceSup) === singleBits(refSup))
    );
  return singleBits(sourceSup) === request.depth;
};
function transparencyKept(request: RenditionRequest, candidate: Candidate) {
  const { source, reference, sourceSup, refSup, format, isDefault } = candidate;
  if (request.transparency === 'inherit' || request.transparency === 'coerce') return true;
  const srcAlpha = effectiveAlpha(source, sourceSup);
  if (request.transparency === 'preserve') {
    if (isDefault) return true;
    const refAlpha = effectiveAlpha(reference, refSup);
    if (srcAlpha !== null && refAlpha !== null)
      return (srcAlpha === 'opaque') === (refAlpha === 'opaque');
    return source.hasAlpha !== undefined && source.hasAlpha === reference.hasAlpha;
  }
  return srcAlpha === 'opaque' && alphaFormats.has(format);
}
const formatKept = (request: RenditionRequest, { reference, format }: Candidate) =>
  request.format === 'inherit' ||
  format ===
    (request.format === 'preserve' ? formatByMimeType[reference.mimeType] : request.format);
const paddingKept = (request: RenditionRequest, { format }: Candidate) =>
  request.padding !== 'transparent' || alphaFormats.has(format);
const characteristics = [
  formatKept,
  motionKept,
  rangeKept,
  gamutKept,
  depthKept,
  transparencyKept,
  paddingKept,
];

function faithful(
  request: RenditionRequest,
  selected: AcceptedSource,
  reference: AcceptedSource,
  format: Format,
  inspections: SourceState['inspections']
) {
  const candidate: Candidate = {
    source: selected.facts,
    reference: reference.facts,
    sourceSup: inspections?.[selected.sourceId]?.facts ?? null,
    refSup: inspections?.[reference.sourceId]?.facts ?? null,
    format,
    isDefault: selected.sourceId === reference.sourceId,
  };
  return characteristics.every((kept) => kept(request, candidate));
}

function withinLimits(width: number, height: number, limits: RenditionLimits) {
  return (
    width <= limits.maxWidth && height <= limits.maxHeight && width * height <= limits.maxPixels
  );
}

const byAreaThenDefault =
  (reference: AcceptedSource) =>
  (a: { readonly source: AcceptedSource }, b: { readonly source: AcceptedSource }) => {
    const areaDiff =
      a.source.facts.width * a.source.facts.height - b.source.facts.width * b.source.facts.height;
    if (areaDiff !== 0) return areaDiff;
    const defaultDiff = Number(b.source === reference) - Number(a.source === reference);
    if (defaultDiff !== 0) return defaultDiff;
    return a.source.sourceId < b.source.sourceId
      ? -1
      : a.source.sourceId > b.source.sourceId
        ? 1
        : 0;
  };

function selectExactSource(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource
) {
  const eligible = state.sources.flatMap((source) => {
    const format = formatByMimeType[source.facts.mimeType];
    const target = format
      ? resolveProportionalTarget(request, source.facts, reference.facts)
      : undefined;
    return format &&
      target?.exact &&
      faithful(request, source, reference, format, state.inspections)
      ? [{ source, format }]
      : [];
  });
  if (request.width === 'inherit' && request.height === 'inherit')
    return (
      eligible.find((item) => item.source === reference) ??
      eligible.sort(
        (a, b) =>
          b.source.facts.width * b.source.facts.height -
            a.source.facts.width * a.source.facts.height ||
          (a.source.sourceId < b.source.sourceId
            ? -1
            : a.source.sourceId > b.source.sourceId
              ? 1
              : 0)
      )[0]
    );
  return eligible.sort(byAreaThenDefault(reference))[0];
}

export interface ResizePlan {
  readonly deliveryRevision: string;
  readonly sourceId: string;
  readonly sourceFacts: SourceFacts;
  readonly format: ResizeFormat;
  readonly mimeType: string;
  readonly extension: ResizeFormat;
  readonly width: number;
  readonly height: number;
  readonly depthBits: 8 | 16;
}

function selectResizePlan(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits
): ResizePlan | undefined {
  if (request.fit !== undefined) return undefined;
  const eligible = state.sources.flatMap((source) => {
    const format = formatByMimeType[source.facts.mimeType];
    const sourceSup = state.inspections?.[source.sourceId]?.facts ?? null;
    const depthBits = qualifiedResizeDepthBits(source.facts, sourceSup);
    if (!format || !resizeFormats.has(format) || !depthBits) return [];
    const target = resolveProportionalTarget(request, source.facts, reference.facts);
    if (!target || target.exact || !withinLimits(target.width, target.height, limits)) return [];
    if (!faithful(request, source, reference, format, state.inspections)) return [];
    return [
      {
        source,
        format: format as ResizeFormat,
        width: target.width,
        height: target.height,
        depthBits,
      },
    ];
  });
  const chosen = eligible.sort(byAreaThenDefault(reference))[0];
  if (!chosen) return undefined;
  return {
    deliveryRevision: state.deliveryRevision,
    sourceId: chosen.source.sourceId,
    sourceFacts: chosen.source.facts,
    format: chosen.format,
    mimeType: chosen.source.facts.mimeType,
    extension: chosen.format,
    width: chosen.width,
    height: chosen.height,
    depthBits: chosen.depthBits,
  };
}

function potentiallySupportsResize(
  request: RenditionRequest,
  source: AcceptedSource,
  format: Format,
  target: { readonly width: number; readonly height: number },
  limits: RenditionLimits
) {
  if (
    !resizeFormats.has(format) ||
    animated(source.facts) ||
    !withinLimits(target.width, target.height, limits)
  )
    return false;
  if (request.range === 'hdr' || request.motion === 'animated') return false;
  if (typeof request.depth !== 'number') return true;
  return request.depth === 8 || (format === 'png' && request.depth === 16);
}

function potentiallyMatchesSharedSelectors(
  request: RenditionRequest,
  source: AcceptedSource,
  reference: AcceptedSource,
  format: Format
) {
  const candidate: Candidate = {
    source: source.facts,
    reference: reference.facts,
    sourceSup: null,
    refSup: null,
    format,
    isDefault: source === reference,
  };
  if (
    !formatKept(request, candidate) ||
    !motionKept(request, candidate) ||
    !paddingKept(request, candidate)
  )
    return false;
  const opaqueBg =
    request.transparency !== 'inherit' &&
    request.transparency !== 'coerce' &&
    request.transparency !== 'preserve';
  return !opaqueBg || alphaFormats.has(format);
}

function potentiallySatisfiesWhenInspected(
  request: RenditionRequest,
  source: AcceptedSource,
  reference: AcceptedSource,
  limits: RenditionLimits
) {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format) return false;
  const target = resolveProportionalTarget(request, source.facts, reference.facts);
  if (!target) return false;
  if (!target.exact && !potentiallySupportsResize(request, source, format, target, limits))
    return false;
  return potentiallyMatchesSharedSelectors(request, source, reference, format);
}

function usesDefaultSupplementaryPreserve(request: RenditionRequest, reference: AcceptedSource) {
  return (
    request.gamut === 'preserve' ||
    request.depth === 'preserve' ||
    (request.range === 'preserve' && intakeRange(reference.facts) === undefined) ||
    (request.transparency === 'preserve' && reference.facts.hasAlpha !== false)
  );
}

const isMissingInspection = (
  inspection: SourceInspection | undefined
): inspection is SourceInspection =>
  inspection !== undefined && inspection.facts === null && inspection.status !== 'inspected';

function collectInspectionBlockers(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits
): SourceInspection[] {
  const inspections = state.inspections;
  if (!inspections) return [];
  const blockers: SourceInspection[] = [];
  const refInspection = inspections[reference.sourceId];
  const needsRef =
    isMissingInspection(refInspection) && usesDefaultSupplementaryPreserve(request, reference);
  for (const source of state.sources) {
    if (!potentiallySatisfiesWhenInspected(request, source, reference, limits)) continue;
    const inspection = inspections[source.sourceId];
    if (isMissingInspection(inspection)) blockers.push(inspection);
    else if (source !== reference && needsRef) blockers.push(refInspection);
  }
  return blockers;
}

function pendingRetryAfterSeconds(pending: readonly SourceInspection[], now: number) {
  const earliest = pending.reduce(
    (min, item) => (item.retryAt === undefined ? min : Math.min(min, item.retryAt)),
    Number.POSITIVE_INFINITY
  );
  const remaining = Number.isFinite(earliest) ? earliest - now : 0;
  return Math.min(maxRetryAfterSeconds, Math.max(1, Math.ceil(remaining / 1000)));
}

function blockingInspectionOutcome(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits,
  now: number
): RenditionDecision | undefined {
  const blockers = collectInspectionBlockers(state, request, reference, limits);
  const pending = blockers.filter((item) => item.status === 'pending');
  if (pending.length > 0)
    return { kind: 'metadata-pending', retryAfterSeconds: pendingRetryAfterSeconds(pending, now) };
  if (blockers.some((item) => item.status === 'failed')) return { kind: 'inspection-failed' };
  if (blockers.some((item) => item.status === 'uninspectable'))
    return { kind: 'source-uninspectable' };
  return undefined;
}

export type RenditionDecision =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'metadata-pending'; readonly retryAfterSeconds: number }
  | { readonly kind: 'source-uninspectable' }
  | { readonly kind: 'inspection-failed' }
  | { readonly kind: 'not-modified'; readonly rendition: Rendition }
  | { readonly kind: 'exact'; readonly rendition: Rendition }
  | { readonly kind: 'resize'; readonly plan: ResizePlan };

/** Lifecycle and membership come from the supplied current state before any validator. */
export function decideRendition(
  state: SourceState | null,
  request: RenditionRequest,
  knownValidators: RenditionRead['knownValidators'],
  limits: RenditionLimits,
  now: number
): RenditionDecision {
  if (!state || state.sources.length === 0) return { kind: 'unavailable' };
  const reference = state.sources.find((source) => source.sourceId === state.defaultSourceId);
  if (!reference) return { kind: 'unavailable' };
  const exact = selectExactSource(state, request, reference);
  if (exact) {
    const { source, format: extension } = exact;
    const rendition: Rendition = {
      sourceId: source.sourceId,
      validator: [state.deliveryRevision, source.sourceId, source.facts.digest].join('.'),
      mimeType: source.facts.mimeType,
      extension,
      byteLength: source.facts.byteLength,
    };
    const known = knownValidators === 'any' || knownValidators?.includes(rendition.validator ?? '');
    return { kind: known ? 'not-modified' : 'exact', rendition };
  }
  const plan = selectResizePlan(state, request, reference, limits);
  if (plan) return { kind: 'resize', plan };
  return (
    blockingInspectionOutcome(state, request, reference, limits, now) ?? { kind: 'unsupported' }
  );
}
