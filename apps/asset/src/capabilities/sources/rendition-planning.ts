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
import {
  alphaFormats,
  animated,
  effectiveAlpha,
  formatByMimeType,
  intakeRange,
  qualifiedResizeDepthBits,
  resizeFormats,
  resolveProportionalTarget,
  withinLimits,
  type Format,
  type ResizeFormat,
} from './proportional-geometry.js';

const maxRetryAfterSeconds = 30;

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
  sup ? (sup.range ?? undefined) : intakeRange(facts);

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

function alphaPreserved(
  srcAlpha: 'opaque' | 'binary' | 'fractional',
  refAlpha: 'opaque' | 'binary' | 'fractional'
) {
  if (refAlpha === 'opaque') return srcAlpha === 'opaque';
  if (refAlpha === 'binary') return srcAlpha === 'binary' || srcAlpha === 'fractional';
  return srcAlpha === 'fractional';
}

function transparencyKept(request: RenditionRequest, candidate: Candidate) {
  const { source, reference, sourceSup, refSup, format, isDefault } = candidate;
  if (request.transparency === 'inherit' || request.transparency === 'coerce') return true;
  const srcAlpha = effectiveAlpha(source, sourceSup);
  if (request.transparency === 'preserve') {
    if (isDefault) return true;
    const refAlpha = effectiveAlpha(reference, refSup);
    return srcAlpha !== null && refAlpha !== null && alphaPreserved(srcAlpha, refAlpha);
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
  readonly width: number;
  readonly height: number;
  readonly depthBits: 8 | 16;
  readonly gamut: 'srgb' | 'p3' | 'rec2020';
  readonly alpha: 'opaque' | 'binary' | 'fractional';
}

function qualifiedResizeFacts(source: AcceptedSource, sup: SupplementaryFacts | null) {
  const format = formatByMimeType[source.facts.mimeType];
  const depthBits = qualifiedResizeDepthBits(source.facts, sup);
  const alpha = effectiveAlpha(source.facts, sup);
  if (!format || !resizeFormats.has(format) || !depthBits || !sup?.gamut || !alpha)
    return undefined;
  return { format: format as ResizeFormat, depthBits, gamut: sup.gamut, alpha };
}

function selectResizePlan(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits
): ResizePlan | undefined {
  if (request.fit !== undefined) return undefined;
  const eligible = state.sources.flatMap((source) => {
    const qualified = qualifiedResizeFacts(
      source,
      state.inspections?.[source.sourceId]?.facts ?? null
    );
    if (!qualified) return [];
    const target = resolveProportionalTarget(request, source.facts, reference.facts);
    if (!target || target.exact || !withinLimits(target.width, target.height, limits)) return [];
    if (!faithful(request, source, reference, qualified.format, state.inspections)) return [];
    return [{ source, ...qualified, width: target.width, height: target.height }];
  });
  const chosen = eligible.sort(byAreaThenDefault(reference))[0];
  if (!chosen) return undefined;
  return {
    deliveryRevision: state.deliveryRevision,
    sourceId: chosen.source.sourceId,
    sourceFacts: chosen.source.facts,
    format: chosen.format,
    mimeType: chosen.source.facts.mimeType,
    width: chosen.width,
    height: chosen.height,
    depthBits: chosen.depthBits,
    gamut: chosen.gamut,
    alpha: chosen.alpha,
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

const isOpaqueColorTransparency = (transparency: RenditionRequest['transparency']) =>
  transparency !== 'inherit' && transparency !== 'coerce' && transparency !== 'preserve';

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
  if (request.range === 'hdr' && intakeRange(source.facts) === 'sdr') return false;
  return !isOpaqueColorTransparency(request.transparency) || alphaFormats.has(format);
}

function potentiallySatisfiesWhenInspected(
  request: RenditionRequest,
  source: AcceptedSource,
  reference: AcceptedSource,
  limits: RenditionLimits
): { readonly exact: boolean; readonly format: Format } | undefined {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format) return undefined;
  const target = resolveProportionalTarget(request, source.facts, reference.facts);
  if (!target) return undefined;
  if (!target.exact && !potentiallySupportsResize(request, source, format, target, limits))
    return undefined;
  return potentiallyMatchesSharedSelectors(request, source, reference, format)
    ? { exact: target.exact, format }
    : undefined;
}

type InspectedCheck = (
  request: RenditionRequest,
  source: AcceptedSource,
  sup: SupplementaryFacts | null
) => boolean;

const inspectedChecks: readonly InspectedCheck[] = [
  (request, source, sup) =>
    (request.range !== 'sdr' && request.range !== 'hdr') ||
    resolvedRange(source.facts, sup) === request.range,
  (request, _source, sup) =>
    request.gamut === 'inherit' || request.gamut === 'preserve' || sup?.gamut === request.gamut,
  (request, _source, sup) => typeof request.depth !== 'number' || singleBits(sup) === request.depth,
  (request, source, sup) =>
    !isOpaqueColorTransparency(request.transparency) ||
    effectiveAlpha(source.facts, sup) === 'opaque',
  (request, _source, sup) => request.gamut !== 'preserve' || sup?.gamut != null,
  (request, _source, sup) => request.depth !== 'preserve' || singleBits(sup) !== undefined,
  (request, source, sup) =>
    request.range !== 'preserve' || resolvedRange(source.facts, sup) !== undefined,
  (request, source, sup) =>
    request.transparency !== 'preserve' || effectiveAlpha(source.facts, sup) !== null,
];

function inspectedSourceCanMatchWithRef(
  request: RenditionRequest,
  source: AcceptedSource,
  sup: SupplementaryFacts | null,
  exact: boolean
) {
  if (!exact && qualifiedResizeDepthBits(source.facts, sup) === undefined) return false;
  return inspectedChecks.every((check) => check(request, source, sup));
}

function usesDefaultSupplementaryPreserve(request: RenditionRequest, reference: AcceptedSource) {
  return (
    request.gamut === 'preserve' ||
    request.depth === 'preserve' ||
    (request.range === 'preserve' && intakeRange(reference.facts) === undefined) ||
    (request.transparency === 'preserve' && reference.facts.hasAlpha !== false)
  );
}

const isMissingInspection = (inspection: SourceInspection | undefined): boolean =>
  inspection !== undefined && inspection.facts === null && inspection.status !== 'inspected';

interface BlockerContext {
  readonly inspections: Readonly<Record<string, SourceInspection>>;
  readonly request: RenditionRequest;
  readonly reference: AcceptedSource;
  readonly refInspection: SourceInspection | undefined;
  readonly refSup: SupplementaryFacts | null;
  readonly needsRef: boolean;
  readonly limits: RenditionLimits;
}

type PreserveCompatibilityCheck = (
  ctx: BlockerContext,
  source: AcceptedSource,
  sourceSup: SupplementaryFacts | null,
  potential: { readonly exact: boolean; readonly format: Format }
) => boolean;

const refPreserveKnownChecks: readonly ((ctx: BlockerContext) => boolean)[] = [
  ({ request, refSup }) => request.gamut !== 'preserve' || refSup?.gamut != null,
  ({ request, refSup }) => request.depth !== 'preserve' || singleBits(refSup) !== undefined,
  ({ request, reference, refSup }) =>
    request.range !== 'preserve' || resolvedRange(reference.facts, refSup) !== undefined,
  ({ request, reference, refSup }) =>
    request.transparency !== 'preserve' || effectiveAlpha(reference.facts, refSup) !== null,
];

function formatAllowsDepth(format: Format, bits: number, exact: boolean) {
  if (format === 'webp') return bits === 8;
  if (format === 'jpg' && bits === 16) return false;
  return exact || bits === 8 || (format === 'png' && bits === 16);
}

function depthPreserveCompatible(
  refBits: number | undefined,
  srcBits: number | undefined,
  potential: { readonly exact: boolean; readonly format: Format }
) {
  if (refBits === undefined) return true;
  if (srcBits !== undefined && srcBits !== refBits) return false;
  return formatAllowsDepth(potential.format, refBits, potential.exact);
}

const knownPreserveChecks: readonly PreserveCompatibilityCheck[] = [
  ({ request, reference, refSup }, source, sourceSup) => {
    if (request.transparency !== 'preserve') return true;
    const srcAlpha = effectiveAlpha(source.facts, sourceSup);
    const refAlpha = effectiveAlpha(reference.facts, refSup);
    return srcAlpha === null || refAlpha === null || alphaPreserved(srcAlpha, refAlpha);
  },
  ({ request, reference, refSup }, source, sourceSup) => {
    if (request.range !== 'preserve') return true;
    const srcRange = resolvedRange(source.facts, sourceSup);
    const refRange = resolvedRange(reference.facts, refSup);
    return srcRange === undefined || refRange === undefined || srcRange === refRange;
  },
  ({ request, refSup }, _source, sourceSup) =>
    request.gamut !== 'preserve' ||
    sourceSup?.gamut == null ||
    refSup?.gamut == null ||
    sourceSup.gamut === refSup.gamut,
  ({ request, refSup }, _source, sourceSup, potential) =>
    request.depth !== 'preserve' ||
    depthPreserveCompatible(singleBits(refSup), singleBits(sourceSup), potential),
];

function nonDefaultPreservePossible(
  ctx: BlockerContext,
  source: AcceptedSource,
  sourceSup: SupplementaryFacts | null,
  potential: { readonly exact: boolean; readonly format: Format }
) {
  if (
    ctx.refInspection?.status === 'inspected' &&
    !refPreserveKnownChecks.every((check) => check(ctx))
  )
    return false;
  return knownPreserveChecks.every((check) => check(ctx, source, sourceSup, potential));
}

function missingSourceBlocker(
  source: AcceptedSource,
  inspection: SourceInspection,
  ctx: BlockerContext
) {
  const terminalRef =
    source !== ctx.reference && ctx.needsRef && ctx.refInspection?.status !== 'pending';
  return terminalRef ? ctx.refInspection : inspection;
}

function blockerForSource(
  source: AcceptedSource,
  ctx: BlockerContext
): SourceInspection | undefined {
  const potential = potentiallySatisfiesWhenInspected(
    ctx.request,
    source,
    ctx.reference,
    ctx.limits
  );
  if (!potential) return undefined;
  const inspection = ctx.inspections[source.sourceId];
  const sourceSup = inspection?.facts ?? null;
  if (source !== ctx.reference && !nonDefaultPreservePossible(ctx, source, sourceSup, potential))
    return undefined;
  if (inspection && isMissingInspection(inspection))
    return missingSourceBlocker(source, inspection, ctx);
  if (source === ctx.reference || !ctx.needsRef || !ctx.refInspection) return undefined;
  return inspectedSourceCanMatchWithRef(ctx.request, source, sourceSup, potential.exact)
    ? ctx.refInspection
    : undefined;
}

function collectInspectionBlockers(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits
): SourceInspection[] {
  const inspections = state.inspections;
  if (!inspections) return [];
  const refInspection = inspections[reference.sourceId];
  const ctx: BlockerContext = {
    inspections,
    request,
    reference,
    refInspection,
    refSup: refInspection?.facts ?? null,
    needsRef:
      refInspection !== undefined &&
      isMissingInspection(refInspection) &&
      usesDefaultSupplementaryPreserve(request, reference),
    limits,
  };
  const blockers: SourceInspection[] = [];
  for (const source of state.sources) {
    const blocker = blockerForSource(source, ctx);
    if (blocker) blockers.push(blocker);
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
