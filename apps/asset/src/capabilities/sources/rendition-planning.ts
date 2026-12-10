import type {
  AcceptedSource,
  QualifiedPathKind,
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  Rendition,
  RenditionAlpha,
  RenditionFormat,
  RenditionGamut,
  RenditionMotion,
  RenditionQualification,
  RenditionRange,
  RenditionRead,
  RenditionRequest,
  SourceDepth,
  SourceFacts,
  SourceInspection,
  SourceState,
  SupplementaryFacts,
} from './contract.js';
import type { RenditionLimits } from './policy.js';
import {
  alphaFormats,
  alphaPreserved,
  animated,
  animatedFormats,
  defaultRenditionQualification,
  effectiveAlpha,
  formatByMimeType,
  intakeRange,
  mimeTypeByFormat,
  qualifiedResizeDepthBits,
  sameDepth,
  resolveProportionalTarget,
  withinLimits,
  type Format,
} from './proportional-geometry.js';

export { alphaPreserved };

const maxRetryAfterSeconds = 30;
const gamutRank: Readonly<Record<RenditionGamut, number>> = { srgb: 0, p3: 1, rec2020: 2 };

interface ExactCandidate {
  readonly source: SourceFacts;
  readonly reference: SourceFacts;
  readonly sourceSup: SupplementaryFacts | null;
  readonly refSup: SupplementaryFacts | null;
  readonly format: Format;
  readonly isDefault: boolean;
}

const resolvedRange = (facts: SourceFacts, sup: SupplementaryFacts | null) =>
  sup ? (sup.range ?? undefined) : intakeRange(facts);

const singleBits = (sup: SupplementaryFacts | null) =>
  sup?.depth?.kind === 'single' ? sup.depth.bits : undefined;

const isGainMap = (sup: SupplementaryFacts | null) => sup?.depth?.kind === 'gain-map';

const isOpaqueColorTransparency = (transparency: RenditionRequest['transparency']) =>
  transparency !== 'inherit' && transparency !== 'coerce' && transparency !== 'preserve';

const sdrRequiredFor = (
  request: RenditionRequest,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null
) =>
  request.range === 'sdr' ||
  (request.range === 'preserve' && resolvedRange(reference.facts, refSup) === 'sdr');

const motionKept = (request: RenditionRequest, { source, reference }: ExactCandidate) =>
  ({
    inherit: true,
    preserve: animated(source) === animated(reference),
    static: !animated(source),
    animated: animated(source),
  })[request.motion];

function rangeKept(
  request: RenditionRequest,
  { source, reference, sourceSup, refSup, isDefault }: ExactCandidate
) {
  const current = resolvedRange(source, sourceSup);
  const ref = resolvedRange(reference, refSup);
  if (request.range === 'inherit') return true;
  if (request.range === 'sdr') return current === 'sdr' && !isGainMap(sourceSup);
  if (request.range === 'hdr') return current === 'hdr';
  if (isDefault) return true;
  if (current === undefined || current !== ref) return false;
  return current !== 'sdr' || !isGainMap(sourceSup);
}

const gamutKept = (request: RenditionRequest, { sourceSup, refSup, isDefault }: ExactCandidate) => {
  if (request.gamut === 'inherit') return true;
  if (request.gamut === 'preserve')
    return isDefault || (sourceSup?.gamut != null && sourceSup.gamut === refSup?.gamut);
  return sourceSup?.gamut === request.gamut;
};

function depthKept(request: RenditionRequest, { sourceSup, refSup, isDefault }: ExactCandidate) {
  if (request.depth === 'auto' || request.depth === 'inherit') return true;
  if (request.depth === 'preserve') {
    if (isDefault) return true;
    if (!sourceSup?.depth || !refSup?.depth) return false;
    if (request.range === 'sdr' && refSup.depth.kind === 'gain-map')
      return singleBits(sourceSup) === refSup.depth.baseBits;
    return sameDepth(sourceSup.depth, refSup.depth);
  }
  return singleBits(sourceSup) === request.depth;
}

function transparencyKept(request: RenditionRequest, candidate: ExactCandidate) {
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

const formatKept = (request: RenditionRequest, { reference, format }: ExactCandidate) =>
  request.format === 'inherit' ||
  format ===
    (request.format === 'preserve' ? formatByMimeType[reference.mimeType] : request.format);

const paddingKept = (request: RenditionRequest, { format }: ExactCandidate) =>
  request.padding !== 'transparent' || alphaFormats.has(format);

const exactCharacteristics = [
  formatKept,
  motionKept,
  rangeKept,
  gamutKept,
  depthKept,
  transparencyKept,
  paddingKept,
];

function exactFaithful(
  request: RenditionRequest,
  selected: AcceptedSource,
  reference: AcceptedSource,
  format: Format,
  inspections: SourceState['inspections']
) {
  const candidate: ExactCandidate = {
    source: selected.facts,
    reference: reference.facts,
    sourceSup: inspections?.[selected.sourceId]?.facts ?? null,
    refSup: inspections?.[reference.sourceId]?.facts ?? null,
    format,
    isDefault: selected.sourceId === reference.sourceId,
  };
  return exactCharacteristics.every((kept) => kept(request, candidate));
}

export interface ProcessingPlan {
  readonly deliveryRevision: string;
  readonly sourceId: string;
  readonly sourceFacts: SourceFacts;
  readonly path: QualifiedPathKind;
  readonly format: RenditionFormat;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
}

interface CompleteSourceFacts {
  readonly format: Format;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
}

function completeSourceFacts(
  source: AcceptedSource,
  sup: SupplementaryFacts | null
): CompleteSourceFacts | undefined {
  const format = formatByMimeType[source.facts.mimeType];
  const alpha = effectiveAlpha(source.facts, sup);
  if (!format || !sup?.range || !sup.gamut || !sup.depth || !alpha) return undefined;
  return {
    format,
    motion: animated(source.facts) ? 'animated' : 'static',
    range: sup.range,
    gamut: sup.gamut,
    depth: sup.depth,
    alpha,
  };
}

function resolveTargetMotion(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  format: Format
): RenditionMotion | undefined {
  const motion: RenditionMotion =
    request.motion === 'inherit'
      ? src.motion
      : request.motion === 'preserve'
        ? animated(reference.facts)
          ? 'animated'
          : 'static'
        : request.motion;
  if (motion === 'animated' && (src.motion !== 'animated' || !animatedFormats.has(format)))
    return undefined;
  return motion;
}

function resolveTargetRange(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null,
  format: Format
): RenditionRange | undefined {
  const range =
    request.range === 'inherit'
      ? src.range
      : request.range === 'preserve'
        ? resolvedRange(reference.facts, refSup)
        : request.range;
  if (!range) return undefined;
  if (range === 'hdr' && (src.range === 'sdr' || format === 'gif')) return undefined;
  return range;
}

function resolveTargetGamut(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  refSup: SupplementaryFacts | null
): RenditionGamut | undefined {
  if (request.gamut === 'inherit') return src.gamut;
  if (request.gamut !== 'preserve') return request.gamut;
  const refGamut = refSup?.gamut ?? null;
  if (!refGamut || gamutRank[src.gamut] < gamutRank[refGamut]) return undefined;
  return refGamut;
}

const sourceBaseBits = (depth: SourceDepth) =>
  depth.kind === 'gain-map' ? depth.baseBits : depth.bits;

function preserveDepthRequirement(
  srcDepth: SourceDepth,
  refDepth: SourceDepth,
  range: RenditionRange
): SourceDepth | undefined {
  if (refDepth.kind === 'gain-map') {
    if (range === 'sdr')
      return sourceBaseBits(srcDepth) < refDepth.baseBits
        ? undefined
        : { kind: 'single', bits: refDepth.baseBits };
    if (srcDepth.kind !== 'gain-map') return undefined;
    return srcDepth.baseBits < refDepth.baseBits || srcDepth.mapBits < refDepth.mapBits
      ? undefined
      : refDepth;
  }
  return sourceBaseBits(srcDepth) < refDepth.bits ? undefined : refDepth;
}

function resolveTargetDepth(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  refSup: SupplementaryFacts | null,
  range: RenditionRange
): QualifiedRenditionTarget['depth'] | undefined {
  if (request.depth === 'auto') return { kind: 'auto' };
  if (request.depth === 'inherit') return { kind: 'exact', depth: src.depth };
  if (typeof request.depth === 'number')
    return { kind: 'exact', depth: { kind: 'single', bits: request.depth } };
  const refDepth = refSup?.depth ?? null;
  if (!refDepth) return undefined;
  const required = preserveDepthRequirement(src.depth, refDepth, range);
  return required ? { kind: 'exact', depth: required } : undefined;
}

function resolveTargetTransparency(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null
): QualifiedRenditionTarget['transparency'] | undefined {
  if (request.transparency === 'inherit') return { kind: 'preserve-alpha', alpha: src.alpha };
  if (request.transparency === 'coerce') return { kind: 'coerce' };
  if (request.transparency === 'preserve') {
    const refAlpha = effectiveAlpha(reference.facts, refSup);
    return refAlpha && alphaPreserved(src.alpha, refAlpha)
      ? { kind: 'preserve-alpha', alpha: refAlpha }
      : undefined;
  }
  return alphaFormats.has(src.format)
    ? { kind: 'background', color: request.transparency }
    : undefined;
}

function resolveTargetFormat(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource
): Format | undefined {
  const format =
    request.format === 'inherit'
      ? src.format
      : request.format === 'preserve'
        ? formatByMimeType[reference.facts.mimeType]
        : request.format;
  if (!format) return undefined;
  return request.padding === 'transparent' && !alphaFormats.has(format) ? undefined : format;
}

function resolveTargetColor(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null,
  range: RenditionRange
) {
  const gamut = resolveTargetGamut(request, src, refSup);
  const depth = gamut ? resolveTargetDepth(request, src, refSup, range) : undefined;
  const transparency = depth
    ? resolveTargetTransparency(request, src, reference, refSup)
    : undefined;
  return gamut && depth && transparency ? { gamut, depth, transparency } : undefined;
}

function resolveTransformationTarget(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null,
  geometry: { readonly width: number; readonly height: number; readonly exact: boolean }
): QualifiedRenditionTarget | undefined {
  const format = resolveTargetFormat(request, src, reference);
  const motion = format ? resolveTargetMotion(request, src, reference, format) : undefined;
  const range =
    format && motion ? resolveTargetRange(request, src, reference, refSup, format) : undefined;
  const color = range ? resolveTargetColor(request, src, reference, refSup, range) : undefined;
  if (!format || !motion || !range || !color) return undefined;
  return {
    width: geometry.width,
    height: geometry.height,
    exactGeometry: geometry.exact,
    format,
    mimeType: mimeTypeByFormat[format],
    motion,
    range,
    ...color,
    ...(request.fit !== undefined ? { fit: request.fit } : {}),
    ...(request.padding !== undefined ? { padding: request.padding } : {}),
  };
}

function coercedAlphaValid(format: Format, alpha: RenditionAlpha) {
  if (format === 'jpg') return alpha === 'opaque';
  if (format === 'gif') return alpha !== 'fractional';
  return true;
}

function pathCoreMatches(path: QualifiedRenditionPath, target: QualifiedRenditionTarget) {
  return (
    path.format === target.format &&
    path.mimeType === target.mimeType &&
    path.motion === target.motion &&
    path.range === target.range &&
    path.gamut === target.gamut
  );
}

function pathAlphaMatches(path: QualifiedRenditionPath, target: QualifiedRenditionTarget) {
  if (target.transparency.kind === 'preserve-alpha')
    return alphaPreserved(path.alpha, target.transparency.alpha);
  if (target.transparency.kind === 'background') return path.alpha === 'opaque';
  return coercedAlphaValid(path.format, path.alpha);
}

function pathMatchesTarget(path: QualifiedRenditionPath, target: QualifiedRenditionTarget) {
  if (!pathCoreMatches(path, target)) return false;
  if (target.depth.kind === 'exact' && !sameDepth(path.depth, target.depth.depth)) return false;
  return pathAlphaMatches(path, target);
}

const rangeStepChanged = (src: CompleteSourceFacts, path: QualifiedRenditionPath) =>
  path.range !== src.range || path.path === 'embedded-sdr-base' || path.path === 'hdr-to-sdr';

function countTransformSteps(
  src: CompleteSourceFacts,
  target: QualifiedRenditionTarget,
  path: QualifiedRenditionPath
) {
  const changed = [
    !target.exactGeometry,
    path.format !== src.format,
    path.motion !== src.motion,
    rangeStepChanged(src, path),
    path.gamut !== src.gamut,
    !sameDepth(path.depth, src.depth),
    path.alpha !== src.alpha || target.transparency.kind === 'background',
  ];
  return Math.max(1, changed.filter(Boolean).length, path.processingCost ?? 1);
}

function sdrPrecedenceRank(
  sdrRequired: boolean,
  src: CompleteSourceFacts,
  path: QualifiedPathKind | 'exact'
): 0 | 1 | 2 {
  if (!sdrRequired) return 0;
  if (src.range === 'sdr' && src.depth.kind !== 'gain-map') return 0;
  if (src.depth.kind === 'gain-map' && path === 'embedded-sdr-base') return 1;
  return 2;
}

type RankedCandidate =
  | {
      readonly kind: 'exact';
      readonly source: AcceptedSource;
      readonly format: Format;
      readonly sdrRank: 0 | 1 | 2;
      readonly area: number;
      readonly exactRank: 0;
      readonly processingCost: 0;
      readonly isDefault: boolean;
    }
  | {
      readonly kind: 'process';
      readonly source: AcceptedSource;
      readonly plan: ProcessingPlan;
      readonly sdrRank: 0 | 1 | 2;
      readonly area: number;
      readonly exactRank: 1;
      readonly processingCost: number;
      readonly isDefault: boolean;
    };

function toProcessingPlan(
  deliveryRevision: string,
  source: AcceptedSource,
  target: QualifiedRenditionTarget,
  qualified: QualifiedRenditionPath
): ProcessingPlan {
  return {
    deliveryRevision,
    sourceId: source.sourceId,
    sourceFacts: source.facts,
    path: qualified.path,
    format: qualified.format,
    mimeType: qualified.mimeType,
    width: target.width,
    height: target.height,
    motion: qualified.motion,
    range: qualified.range,
    gamut: qualified.gamut,
    depth: qualified.depth,
    alpha: qualified.alpha,
  };
}

function qualifyVerifiedSource(
  source: AcceptedSource,
  sourceSup: SupplementaryFacts,
  target: QualifiedRenditionTarget,
  qualification: RenditionQualification
) {
  const qualified = qualification.qualify({ source, supplementary: sourceSup, target });
  return qualified && pathMatchesTarget(qualified, target) ? qualified : undefined;
}

const supplementaryFor = (state: SourceState, sourceId: string) =>
  state.inspections?.[sourceId]?.facts ?? null;

function buildProcessCandidate(
  state: SourceState,
  source: AcceptedSource,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits,
  qualification: RenditionQualification,
  geometry: { readonly width: number; readonly height: number; readonly exact: boolean },
  sdrRequired: boolean
): RankedCandidate | undefined {
  if (!withinLimits(geometry.width, geometry.height, limits)) return undefined;
  const sourceSup = supplementaryFor(state, source.sourceId);
  const src = completeSourceFacts(source, sourceSup);
  if (!src || !sourceSup) return undefined;
  const target = resolveTransformationTarget(
    request,
    src,
    reference,
    supplementaryFor(state, reference.sourceId),
    geometry
  );
  if (!target) return undefined;
  const qualified = qualifyVerifiedSource(source, sourceSup, target, qualification);
  if (!qualified) return undefined;
  return {
    kind: 'process',
    source,
    plan: toProcessingPlan(state.deliveryRevision, source, target, qualified),
    sdrRank: sdrPrecedenceRank(sdrRequired, src, qualified.path),
    area: source.facts.width * source.facts.height,
    exactRank: 1,
    processingCost: countTransformSteps(src, target, qualified),
    isDefault: source.sourceId === reference.sourceId,
  };
}

function evaluateCandidate(
  state: SourceState,
  source: AcceptedSource,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits,
  qualification: RenditionQualification,
  sdrRequired: boolean
): RankedCandidate | undefined {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format) return undefined;
  const geometry = resolveProportionalTarget(request, source.facts, reference.facts);
  if (!geometry) return undefined;
  if (geometry.exact && exactFaithful(request, source, reference, format, state.inspections)) {
    return {
      kind: 'exact',
      source,
      format,
      sdrRank: 0,
      area: source.facts.width * source.facts.height,
      exactRank: 0,
      processingCost: 0,
      isDefault: source.sourceId === reference.sourceId,
    };
  }
  return buildProcessCandidate(
    state,
    source,
    request,
    reference,
    limits,
    qualification,
    geometry,
    sdrRequired
  );
}

function compareTie(a: RankedCandidate, b: RankedCandidate) {
  if (a.exactRank !== b.exactRank) return a.exactRank - b.exactRank;
  if (a.processingCost !== b.processingCost) return a.processingCost - b.processingCost;
  const defaultDiff = Number(b.isDefault) - Number(a.isDefault);
  if (defaultDiff !== 0) return defaultDiff;
  return a.source.sourceId < b.source.sourceId ? -1 : a.source.sourceId > b.source.sourceId ? 1 : 0;
}

function selectWinningCandidate(
  candidates: readonly RankedCandidate[],
  request: RenditionRequest,
  reference: AcceptedSource
): RankedCandidate | undefined {
  if (candidates.length === 0) return undefined;
  const bestRank = Math.min(...candidates.map((item) => item.sdrRank));
  const inClass = candidates.filter((item) => item.sdrRank === bestRank);
  if (request.width === 'inherit' && request.height === 'inherit') {
    const defaultEligible = inClass.some((item) => item.isDefault);
    if (defaultEligible) {
      return inClass
        .filter(
          (item) =>
            item.source.facts.width === reference.facts.width &&
            item.source.facts.height === reference.facts.height
        )
        .sort(compareTie)[0];
    }
    const maxArea = Math.max(...inClass.map((item) => item.area));
    return inClass.filter((item) => item.area === maxArea).sort(compareTie)[0];
  }
  return [...inClass].sort((a, b) => a.area - b.area || compareTie(a, b))[0];
}

function potentiallyMatchesExact(
  request: RenditionRequest,
  source: AcceptedSource,
  reference: AcceptedSource,
  format: Format
) {
  const candidate: ExactCandidate = {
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
  limits: RenditionLimits,
  qualification: RenditionQualification
): { readonly exact: boolean; readonly format: Format } | undefined {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format) return undefined;
  const target = resolveProportionalTarget(request, source.facts, reference.facts);
  if (!target) return undefined;
  if (target.exact && potentiallyMatchesExact(request, source, reference, format))
    return { exact: true, format };
  if (
    withinLimits(target.width, target.height, limits) &&
    qualification.mayQualify({ source, request, reference, target })
  )
    return { exact: false, format };
  return undefined;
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
  (request, _source, sup) => request.depth !== 'preserve' || sup?.depth != null,
  (request, source, sup) =>
    request.range !== 'preserve' || resolvedRange(source.facts, sup) !== undefined,
  (request, source, sup) =>
    request.transparency !== 'preserve' || effectiveAlpha(source.facts, sup) !== null,
];

function inspectedSourceCanMatchWithRef(
  request: RenditionRequest,
  source: AcceptedSource,
  sup: SupplementaryFacts | null,
  exact: boolean,
  qualification: RenditionQualification
) {
  if (request.range === 'hdr' && resolvedRange(source.facts, sup) === 'sdr') return false;
  if (!exact) {
    if (qualification === defaultRenditionQualification)
      return (
        qualifiedResizeDepthBits(source.facts, sup) !== undefined &&
        inspectedChecks.every((check) => check(request, source, sup))
      );
    return completeSourceFacts(source, sup) !== undefined;
  }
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
  readonly qualification: RenditionQualification;
}

type PreserveCompatibilityCheck = (
  ctx: BlockerContext,
  source: AcceptedSource,
  sourceSup: SupplementaryFacts | null,
  potential: { readonly exact: boolean; readonly format: Format }
) => boolean;

const refPreserveKnownChecks: readonly ((ctx: BlockerContext) => boolean)[] = [
  ({ request, refSup }) => request.gamut !== 'preserve' || refSup?.gamut != null,
  ({ request, refSup }) => request.depth !== 'preserve' || refSup?.depth != null,
  ({ request, reference, refSup }) =>
    request.range !== 'preserve' || resolvedRange(reference.facts, refSup) !== undefined,
  ({ request, reference, refSup }) =>
    request.transparency !== 'preserve' || effectiveAlpha(reference.facts, refSup) !== null,
];

function formatAllowsDepth(format: Format, bits: number, exact: boolean, builtIn: boolean) {
  if (format === 'webp') return bits === 8;
  if (format === 'jpg' && bits === 16) return false;
  return exact || !builtIn || bits === 8 || (format === 'png' && bits === 16);
}

function depthPreserveCompatible(
  refDepth: SourceDepth | null,
  srcDepth: SourceDepth | null,
  potential: { readonly exact: boolean; readonly format: Format },
  builtIn: boolean
) {
  if (refDepth === null) return true;
  if (srcDepth !== null && !sameDepth(srcDepth, refDepth)) return false;
  if (refDepth.kind !== 'single') return true;
  return formatAllowsDepth(potential.format, refDepth.bits, potential.exact, builtIn);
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
  ({ request, refSup, qualification }, _source, sourceSup, potential) =>
    request.depth !== 'preserve' ||
    depthPreserveCompatible(
      refSup?.depth ?? null,
      sourceSup?.depth ?? null,
      potential,
      qualification === defaultRenditionQualification
    ),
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
    ctx.limits,
    ctx.qualification
  );
  if (!potential) return undefined;
  const inspection = ctx.inspections[source.sourceId];
  const sourceSup = inspection?.facts ?? null;
  if (source !== ctx.reference && !nonDefaultPreservePossible(ctx, source, sourceSup, potential))
    return undefined;
  if (inspection && isMissingInspection(inspection))
    return missingSourceBlocker(source, inspection, ctx);
  if (source === ctx.reference || !ctx.needsRef || !ctx.refInspection) return undefined;
  return inspectedSourceCanMatchWithRef(
    ctx.request,
    source,
    sourceSup,
    potential.exact,
    ctx.qualification
  )
    ? ctx.refInspection
    : undefined;
}

function collectInspectionBlockers(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits,
  qualification: RenditionQualification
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
    qualification,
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
  qualification: RenditionQualification,
  now: number
): RenditionDecision | undefined {
  const blockers = collectInspectionBlockers(state, request, reference, limits, qualification);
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
  | { readonly kind: 'process'; readonly plan: ProcessingPlan };

function exactDecision(
  deliveryRevision: string,
  chosen: Extract<RankedCandidate, { readonly kind: 'exact' }>,
  knownValidators: RenditionRead['knownValidators']
): RenditionDecision {
  const { source, format: extension } = chosen;
  const validator = [deliveryRevision, source.sourceId, source.facts.digest].join('.');
  const rendition: Rendition = {
    sourceId: source.sourceId,
    validator,
    mimeType: source.facts.mimeType,
    extension,
    byteLength: source.facts.byteLength,
  };
  const known = knownValidators === 'any' || knownValidators?.includes(validator);
  return { kind: known ? 'not-modified' : 'exact', rendition };
}

function collectCandidates(
  state: SourceState,
  request: RenditionRequest,
  reference: AcceptedSource,
  limits: RenditionLimits,
  qualification: RenditionQualification
) {
  const sdrRequired = sdrRequiredFor(
    request,
    reference,
    state.inspections?.[reference.sourceId]?.facts ?? null
  );
  return state.sources.flatMap((source) => {
    const evaluated = evaluateCandidate(
      state,
      source,
      request,
      reference,
      limits,
      qualification,
      sdrRequired
    );
    return evaluated ? [evaluated] : [];
  });
}

/** Lifecycle and membership come from the supplied current state before any validator. */
export function decideRendition(
  state: SourceState | null,
  request: RenditionRequest,
  knownValidators: RenditionRead['knownValidators'],
  limits: RenditionLimits,
  now: number,
  qualification: RenditionQualification = defaultRenditionQualification
): RenditionDecision {
  const reference = state?.sources.find((source) => source.sourceId === state.defaultSourceId);
  if (!state || !reference) return { kind: 'unavailable' };
  const chosen = selectWinningCandidate(
    collectCandidates(state, request, reference, limits, qualification),
    request,
    reference
  );
  if (chosen?.kind === 'exact')
    return exactDecision(state.deliveryRevision, chosen, knownValidators);
  if (chosen?.kind === 'process') return { kind: 'process', plan: chosen.plan };
  return (
    blockingInspectionOutcome(state, request, reference, limits, qualification, now) ?? {
      kind: 'unsupported',
    }
  );
}
