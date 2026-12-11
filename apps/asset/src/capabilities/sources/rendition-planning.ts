import type {
  AcceptedSource,
  MaterializedRendition,
  QualifiedPathKind,
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  Rendition,
  RenditionAlpha,
  RenditionAlphaOperation,
  RenditionFormat,
  RenditionFraming,
  RenditionGamut,
  RenditionGamutOperation,
  RenditionMotion,
  RenditionQualification,
  RenditionRange,
  RenditionRead,
  RenditionRequest,
  ResolvedRenditionGeometry,
  SourceDepth,
  SourceFacts,
  SourceInspection,
  SourceState,
  SupplementaryFacts,
} from './contract.js';
import { initialReuseQualityGate, type RenditionLimits, type ReuseQualityGate } from './policy.js';
import { processingFactsMatch } from './processing-facts.js';
import { materializationProfiles, storedInputPlan } from './rendition-reuse.js';
import {
  alphaFormats,
  alphaPreserved,
  animated,
  animatedFormats,
  effectiveAlpha,
  effectivePreserveRefDepth,
  exactFormatAllowsDepth,
  formatByMimeType,
  formatSupportsAlpha,
  intakeRange,
  isOpaqueColorTransparency,
  mimeTypeByFormat,
  nonGainMapFormats,
  requestedFormat,
  resolveRenditionGeometry,
  sameDepth,
  withinLimits,
  type Format,
} from './proportional-geometry.js';
import { animationWithinLimits, motionOf, requestedMotion } from './rendition-motion.js';
import { defaultRenditionQualification } from './rendition-qualification.js';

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

const supplementaryFor = (state: SourceState, sourceId: string) =>
  state.inspections?.[sourceId]?.facts ?? null;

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
    return sameDepth(sourceSup.depth, effectivePreserveRefDepth(request, refSup.depth));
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
  format === requestedFormat(request, format, reference);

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
  readonly framing: RenditionFraming;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly padding?: RenditionRequest['padding'];
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
  readonly gamutOperation: RenditionGamutOperation;
  readonly alphaOperation: RenditionAlphaOperation;
  /** A stored input processed in place of the Source bytes. */
  readonly input?: MaterializedRendition;
}

interface CompleteSourceFacts {
  readonly format: Format;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
}

interface PlanningContext {
  readonly state: SourceState;
  readonly request: RenditionRequest;
  readonly reference: AcceptedSource;
  readonly limits: RenditionLimits;
  readonly qualification: RenditionQualification;
  readonly sdrRequired: boolean;
  readonly reuse: RenditionReuse;
}

/** Stored-input reuse settings and the stored inputs a delivery already found unsuitable. */
export interface RenditionReuse {
  readonly gate: ReuseQualityGate;
  readonly excluded: ReadonlySet<string>;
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
    motion: motionOf(source.facts),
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
  const motion = requestedMotion(request.motion, src.motion, motionOf(reference.facts));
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

function preserveGainMapDepth(
  requestRange: RenditionRequest['range'],
  srcDepth: SourceDepth,
  refDepth: Extract<SourceDepth, { readonly kind: 'gain-map' }>,
  range: RenditionRange
): SourceDepth | undefined {
  if (requestRange === 'sdr')
    return sourceBaseBits(srcDepth) < refDepth.baseBits
      ? undefined
      : { kind: 'single', bits: refDepth.baseBits };
  if (range !== 'hdr' || srcDepth.kind !== 'gain-map') return undefined;
  return srcDepth.baseBits < refDepth.baseBits || srcDepth.mapBits < refDepth.mapBits
    ? undefined
    : refDepth;
}

function preserveDepthRequirement(
  requestRange: RenditionRequest['range'],
  srcDepth: SourceDepth,
  refDepth: SourceDepth,
  range: RenditionRange
): SourceDepth | undefined {
  if (refDepth.kind === 'gain-map')
    return preserveGainMapDepth(requestRange, srcDepth, refDepth, range);
  if (range === 'hdr' && srcDepth.kind !== 'single') return undefined;
  return sourceBaseBits(srcDepth) < refDepth.bits ? undefined : refDepth;
}

function inheritedDepthFor(srcDepth: SourceDepth, range: RenditionRange): SourceDepth {
  return range === 'sdr' && srcDepth.kind === 'gain-map'
    ? { kind: 'single', bits: srcDepth.baseBits }
    : srcDepth;
}

function resolveTargetDepth(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  refSup: SupplementaryFacts | null,
  range: RenditionRange
): QualifiedRenditionTarget['depth'] | undefined {
  if (request.depth === 'auto') return { kind: 'auto' };
  if (request.depth === 'inherit')
    return { kind: 'exact', depth: inheritedDepthFor(src.depth, range) };
  if (typeof request.depth === 'number')
    return { kind: 'exact', depth: { kind: 'single', bits: request.depth } };
  const refDepth = refSup?.depth ?? null;
  if (!refDepth) return undefined;
  const required = preserveDepthRequirement(request.range, src.depth, refDepth, range);
  return required ? { kind: 'exact', depth: required } : undefined;
}

function resolveTargetTransparency(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null,
  format: Format
): QualifiedRenditionTarget['transparency'] | undefined {
  if (request.transparency === 'inherit')
    return formatSupportsAlpha(format, src.alpha)
      ? { kind: 'preserve-alpha', alpha: src.alpha }
      : undefined;
  if (request.transparency === 'coerce') return { kind: 'coerce' };
  if (request.transparency === 'preserve') {
    const refAlpha = effectiveAlpha(reference.facts, refSup);
    return refAlpha && alphaPreserved(src.alpha, refAlpha) && formatSupportsAlpha(format, refAlpha)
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
  const format = requestedFormat(request, src.format, reference.facts);
  if (!format) return undefined;
  return request.padding === 'transparent' && !alphaFormats.has(format) ? undefined : format;
}

function resolveTargetColor(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null,
  format: Format,
  range: RenditionRange
) {
  const gamut = resolveTargetGamut(request, src, refSup);
  const depth = gamut ? resolveTargetDepth(request, src, refSup, range) : undefined;
  const transparency = depth
    ? resolveTargetTransparency(request, src, reference, refSup, format)
    : undefined;
  return gamut && depth && transparency ? { gamut, depth, transparency } : undefined;
}

function resolvedFraming(request: RenditionRequest, geometry: ResolvedRenditionGeometry) {
  const framing: RenditionFraming =
    geometry.framing === 'exact' ? 'proportional' : geometry.framing;
  return {
    ...(request.fit !== undefined ? { fit: request.fit } : {}),
    ...(request.padding !== undefined ? { padding: request.padding } : {}),
    framing,
    contentWidth: geometry.contentWidth,
    contentHeight: geometry.contentHeight,
  };
}

function resolveTransformationTarget(
  request: RenditionRequest,
  src: CompleteSourceFacts,
  reference: AcceptedSource,
  refSup: SupplementaryFacts | null,
  geometry: ResolvedRenditionGeometry
): QualifiedRenditionTarget | undefined {
  const format = resolveTargetFormat(request, src, reference);
  if (!format) return undefined;
  const motion = resolveTargetMotion(request, src, reference, format);
  if (!motion) return undefined;
  const range = resolveTargetRange(request, src, reference, refSup, format);
  if (!range) return undefined;
  const color = resolveTargetColor(request, src, reference, refSup, format, range);
  if (!color) return undefined;
  return {
    width: geometry.width,
    height: geometry.height,
    exactGeometry: geometry.exact,
    format,
    mimeType: mimeTypeByFormat[format],
    motion,
    range,
    ...color,
    ...resolvedFraming(request, geometry),
  };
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
  if (!formatSupportsAlpha(path.format, path.alpha)) return false;
  const transparentPadding = target.framing === 'contain' && target.padding === 'transparent';
  if (transparentPadding && path.alpha === 'opaque') return false;
  if (target.transparency.kind === 'preserve-alpha') {
    const required =
      transparentPadding && target.transparency.alpha === 'opaque'
        ? 'binary'
        : target.transparency.alpha;
    return alphaPreserved(path.alpha, required);
  }
  if (target.transparency.kind === 'background')
    return transparentPadding ? path.alpha === 'binary' : path.alpha === 'opaque';
  return true;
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
    path.alpha !== src.alpha,
  ];
  return Math.max(1, changed.filter(Boolean).length);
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

interface RankedBase {
  readonly source: AcceptedSource;
  readonly sdrRank: 0 | 1 | 2;
  /** Actual displayed area of the input: the Source or the stored rendition. */
  readonly area: number;
  readonly processingCost: number;
  readonly isDefault: boolean;
  readonly materializedId: string;
}

type RankedCandidate =
  | (RankedBase & { readonly kind: 'exact'; readonly format: Format; readonly exactRank: 0 })
  | (RankedBase & {
      readonly kind: 'stored';
      readonly materialized: MaterializedRendition;
      readonly exactRank: 1;
    })
  | (RankedBase & {
      readonly kind: 'process';
      readonly plan: ProcessingPlan;
      readonly exactRank: 2;
    });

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
    framing: target.framing,
    contentWidth: target.contentWidth,
    contentHeight: target.contentHeight,
    ...(target.framing === 'contain' && target.padding !== undefined
      ? { padding: target.padding }
      : {}),
    motion: qualified.motion,
    range: qualified.range,
    gamut: qualified.gamut,
    depth: qualified.depth,
    alpha: qualified.alpha,
    gamutOperation: qualified.gamutOperation,
    alphaOperation: qualified.alphaOperation,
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

function buildProcessCandidate(
  source: AcceptedSource,
  geometry: ResolvedRenditionGeometry,
  ctx: PlanningContext
): RankedCandidate | undefined {
  if (!withinLimits(geometry.width, geometry.height, ctx.limits)) return undefined;
  const sourceSup = supplementaryFor(ctx.state, source.sourceId);
  const src = completeSourceFacts(source, sourceSup);
  if (!src || !sourceSup) return undefined;
  const target = resolveTransformationTarget(
    ctx.request,
    src,
    ctx.reference,
    supplementaryFor(ctx.state, ctx.reference.sourceId),
    geometry
  );
  if (!target) return undefined;
  if (target.motion === 'animated' && !animationWithinLimits(source.facts, ctx.limits))
    return undefined;
  const qualified = qualifyVerifiedSource(source, sourceSup, target, ctx.qualification);
  if (!qualified) return undefined;
  return {
    kind: 'process',
    source,
    plan: toProcessingPlan(ctx.state.deliveryRevision, source, target, qualified),
    sdrRank: sdrPrecedenceRank(ctx.sdrRequired, src, qualified.path),
    area: source.facts.width * source.facts.height,
    exactRank: 2,
    processingCost: countTransformSteps(src, target, qualified),
    isDefault: source.sourceId === ctx.reference.sourceId,
    materializedId: '',
  };
}

const storedArea = (stored: MaterializedRendition) => stored.facts.width * stored.facts.height;

function usableStored(stored: MaterializedRendition, source: AcceptedSource, ctx: PlanningContext) {
  return (
    stored.sourceId === source.sourceId &&
    stored.sourceDigest === source.facts.digest &&
    materializationProfiles.has(stored.profileRevision) &&
    !ctx.reuse.excluded.has(stored.materializedId)
  );
}

/** Stored renditions of the Source that deliver its direct processing plan unchanged, or
 * replace its bytes as a qualified processing input. */
function storedCandidates(
  direct: Extract<RankedCandidate, { readonly kind: 'process' }>,
  ctx: PlanningContext
): RankedCandidate[] {
  return (ctx.state.materialized ?? []).flatMap((stored): RankedCandidate[] => {
    if (!usableStored(stored, direct.source, ctx)) return [];
    const base = {
      ...direct,
      area: storedArea(stored),
      materializedId: stored.materializedId,
    };
    if (
      direct.plan.framing === 'proportional' &&
      processingFactsMatch(stored.facts, direct.plan, ctx.limits.maxOutputBytes)
    )
      return [{ ...base, kind: 'stored', materialized: stored, exactRank: 1, processingCost: 0 }];
    const plan = storedInputPlan(stored, direct.plan, ctx.reuse.gate);
    if (!plan) return [];
    const resized = stored.facts.width !== plan.width || stored.facts.height !== plan.height;
    const reencoded = stored.facts.format !== plan.format;
    return [{ ...base, plan, processingCost: Number(resized) + Number(reencoded) }];
  });
}

function evaluateCandidates(source: AcceptedSource, ctx: PlanningContext): RankedCandidate[] {
  const evaluated = evaluateCandidate(source, ctx);
  if (evaluated?.kind !== 'process') return evaluated ? [evaluated] : [];
  return [evaluated, ...storedCandidates(evaluated, ctx)];
}

function evaluateCandidate(
  source: AcceptedSource,
  ctx: PlanningContext
): RankedCandidate | undefined {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format) return undefined;
  const geometry = resolveRenditionGeometry(ctx.request, source.facts, ctx.reference.facts);
  if (!geometry) return undefined;
  if (
    geometry.exact &&
    exactFaithful(ctx.request, source, ctx.reference, format, ctx.state.inspections)
  ) {
    return {
      kind: 'exact',
      source,
      format,
      sdrRank: 0,
      area: source.facts.width * source.facts.height,
      exactRank: 0,
      processingCost: 0,
      isDefault: source.sourceId === ctx.reference.sourceId,
      materializedId: '',
    };
  }
  return buildProcessCandidate(source, geometry, ctx);
}

function compareTie(a: RankedCandidate, b: RankedCandidate) {
  if (a.exactRank !== b.exactRank) return a.exactRank - b.exactRank;
  if (a.processingCost !== b.processingCost) return a.processingCost - b.processingCost;
  const defaultDiff = Number(b.isDefault) - Number(a.isDefault);
  if (defaultDiff !== 0) return defaultDiff;
  return (
    compareIdentity(a.source.sourceId, b.source.sourceId) ||
    compareIdentity(a.materializedId, b.materializedId)
  );
}

const compareIdentity = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function selectWinningCandidate(
  candidates: readonly RankedCandidate[],
  request: RenditionRequest
): RankedCandidate | undefined {
  if (candidates.length === 0) return undefined;
  const bestRank = Math.min(...candidates.map((item) => item.sdrRank));
  const inClass = candidates.filter((item) => item.sdrRank === bestRank);
  if (request.width === 'inherit' && request.height === 'inherit') {
    const defaults = inClass.filter((item) => item.isDefault);
    if (defaults.length > 0) return [...defaults].sort(compareTie)[0];
    const sourceArea = (item: RankedCandidate) =>
      item.source.facts.width * item.source.facts.height;
    const maxArea = Math.max(...inClass.map(sourceArea));
    return inClass.filter((item) => sourceArea(item) === maxArea).sort(compareTie)[0];
  }
  return [...inClass].sort((a, b) => a.area - b.area || compareTie(a, b))[0];
}

const exactFormatCarriesRequestedDepth = (request: RenditionRequest, format: Format) =>
  typeof request.depth !== 'number' ||
  exactFormatAllowsDepth(format, { kind: 'single', bits: request.depth });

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
  if (!exactFormatCarriesRequestedDepth(request, format)) return false;
  return !isOpaqueColorTransparency(request.transparency) || alphaFormats.has(format);
}

interface PotentialMatch {
  readonly exact: boolean;
  readonly transform: boolean;
  readonly format: Format;
  readonly targetFormat: Format | undefined;
}

function motionTransformPossible(
  source: AcceptedSource,
  targetFormat: Format,
  ctx: BlockerContext
) {
  return (
    requestedMotion(ctx.request.motion, motionOf(source.facts), motionOf(ctx.reference.facts)) ===
      'static' ||
    (animated(source.facts) &&
      animatedFormats.has(targetFormat) &&
      animationWithinLimits(source.facts, ctx.limits))
  );
}

function rangeTransformPossible(source: AcceptedSource, targetFormat: Format, ctx: BlockerContext) {
  if (ctx.request.range === 'hdr' && intakeRange(source.facts) === 'sdr') return false;
  const needHdr =
    ctx.request.range === 'hdr' ||
    (ctx.request.range === 'preserve' && resolvedRange(ctx.reference.facts, ctx.refSup) === 'hdr');
  return !(needHdr && targetFormat === 'gif');
}

function unconditionalTransformPossible(
  source: AcceptedSource,
  sourceFormat: Format,
  targetFormat: Format | undefined,
  ctx: BlockerContext
) {
  if (!targetFormat) return false;
  if (ctx.request.padding === 'transparent' && !alphaFormats.has(targetFormat)) return false;
  if (isOpaqueColorTransparency(ctx.request.transparency) && !alphaFormats.has(sourceFormat))
    return false;
  return (
    motionTransformPossible(source, targetFormat, ctx) &&
    rangeTransformPossible(source, targetFormat, ctx)
  );
}

function potentiallySatisfiesWhenInspected(
  source: AcceptedSource,
  sourceSup: SupplementaryFacts | null,
  ctx: BlockerContext
): PotentialMatch | undefined {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format) return undefined;
  const target = resolveRenditionGeometry(ctx.request, source.facts, ctx.reference.facts);
  if (!target) return undefined;
  const targetFormat = requestedFormat(ctx.request, format, ctx.reference.facts);
  const exact = target.exact && potentiallyMatchesExact(ctx.request, source, ctx.reference, format);
  const transform =
    unconditionalTransformPossible(source, format, targetFormat, ctx) &&
    withinLimits(target.width, target.height, ctx.limits) &&
    ctx.qualification.mayQualify({
      source,
      request: ctx.request,
      reference: ctx.reference,
      target,
      sourceSup,
      refSup: ctx.refSup,
    });
  return exact || transform ? { exact, transform, format, targetFormat } : undefined;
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

function inspectedTransformCanMatchWithRef(
  request: RenditionRequest,
  source: AcceptedSource,
  sup: SupplementaryFacts | null,
  potential: PotentialMatch
) {
  const src = completeSourceFacts(source, sup);
  if (!src || !potential.targetFormat) return false;
  if (request.range === 'hdr' && src.range === 'sdr') return false;
  if (request.range === 'inherit' && src.range === 'hdr' && potential.targetFormat === 'gif')
    return false;
  return (
    request.transparency !== 'inherit' || formatSupportsAlpha(potential.targetFormat, src.alpha)
  );
}

function inspectedSourceCanMatchWithRef(
  request: RenditionRequest,
  source: AcceptedSource,
  sup: SupplementaryFacts | null,
  potential: PotentialMatch
) {
  if (potential.exact && inspectedChecks.every((check) => check(request, source, sup))) return true;
  return potential.transform && inspectedTransformCanMatchWithRef(request, source, sup, potential);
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
  potential: PotentialMatch
) => boolean;

const refPreserveKnownChecks: readonly ((ctx: BlockerContext) => boolean)[] = [
  ({ request, refSup }) => request.gamut !== 'preserve' || refSup?.gamut != null,
  ({ request, refSup }) => request.depth !== 'preserve' || refSup?.depth != null,
  ({ request, reference, refSup }) =>
    request.range !== 'preserve' || resolvedRange(reference.facts, refSup) !== undefined,
  ({ request, reference, refSup }) =>
    request.transparency !== 'preserve' || effectiveAlpha(reference.facts, refSup) !== null,
];

const cannotHoldGainMap = (source: AcceptedSource, format: Format | undefined) =>
  intakeRange(source.facts) === 'sdr' || (format !== undefined && nonGainMapFormats.has(format));

function rangePreserveCompatible(
  srcRange: RenditionRange | undefined,
  refRange: RenditionRange | undefined,
  potential: PotentialMatch
) {
  if (srcRange === undefined || refRange === undefined || srcRange === refRange) return true;
  return potential.transform && srcRange === 'hdr' && refRange === 'sdr';
}

function gamutPreserveCompatible(
  srcGamut: RenditionGamut | null | undefined,
  refGamut: RenditionGamut | null | undefined,
  potential: PotentialMatch
) {
  if (srcGamut == null || refGamut == null) return true;
  return potential.transform ? gamutRank[srcGamut] >= gamutRank[refGamut] : srcGamut === refGamut;
}

function pendingRefDepthCompatible(
  ctx: BlockerContext,
  srcDepth: SourceDepth,
  potential: PotentialMatch
) {
  const refFormat = formatByMimeType[ctx.reference.facts.mimeType];
  if (srcDepth.kind === 'gain-map') {
    if (!cannotHoldGainMap(ctx.reference, refFormat)) return true;
    return potential.transform && ctx.request.range !== 'hdr' && ctx.request.range !== 'inherit';
  }
  return !refFormat || potential.transform || exactFormatAllowsDepth(refFormat, srcDepth);
}

function depthPreserveCompatible(
  ctx: BlockerContext,
  source: AcceptedSource,
  srcDepth: SourceDepth | null,
  potential: PotentialMatch
) {
  const refDepth = ctx.refSup?.depth ?? null;
  if (refDepth === null)
    return srcDepth === null || pendingRefDepthCompatible(ctx, srcDepth, potential);
  const effectiveRef = effectivePreserveRefDepth(ctx.request, refDepth);
  if (effectiveRef.kind === 'gain-map' && cannotHoldGainMap(source, potential.format)) return false;
  return exactFormatAllowsDepth(potential.format, effectiveRef);
}

function transparencyPreserveCompatible(
  srcAlpha: RenditionAlpha | null,
  refAlpha: RenditionAlpha | null,
  potential: PotentialMatch
) {
  if (
    refAlpha !== null &&
    potential.targetFormat &&
    !formatSupportsAlpha(potential.targetFormat, refAlpha)
  )
    return false;
  return srcAlpha === null || refAlpha === null || alphaPreserved(srcAlpha, refAlpha);
}

const knownPreserveChecks: readonly PreserveCompatibilityCheck[] = [
  ({ request, reference, refSup }, source, sourceSup, potential) =>
    request.transparency !== 'preserve' ||
    transparencyPreserveCompatible(
      effectiveAlpha(source.facts, sourceSup),
      effectiveAlpha(reference.facts, refSup),
      potential
    ),
  ({ request, reference, refSup }, source, sourceSup, potential) =>
    request.range !== 'preserve' ||
    rangePreserveCompatible(
      resolvedRange(source.facts, sourceSup),
      resolvedRange(reference.facts, refSup),
      potential
    ),
  ({ request, refSup }, _source, sourceSup, potential) =>
    request.gamut !== 'preserve' ||
    gamutPreserveCompatible(sourceSup?.gamut, refSup?.gamut, potential),
  (ctx, source, sourceSup, potential) =>
    ctx.request.depth !== 'preserve' ||
    depthPreserveCompatible(ctx, source, sourceSup?.depth ?? null, potential),
];

function nonDefaultPreservePossible(
  ctx: BlockerContext,
  source: AcceptedSource,
  sourceSup: SupplementaryFacts | null,
  potential: PotentialMatch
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

function refBlockerForInspected(
  source: AcceptedSource,
  sourceSup: SupplementaryFacts | null,
  potential: PotentialMatch,
  ctx: BlockerContext
) {
  if (source === ctx.reference || !ctx.needsRef || !ctx.refInspection) return undefined;
  return inspectedSourceCanMatchWithRef(ctx.request, source, sourceSup, potential)
    ? ctx.refInspection
    : undefined;
}

function blockerForSource(
  source: AcceptedSource,
  ctx: BlockerContext
): SourceInspection | undefined {
  const inspection = ctx.inspections[source.sourceId];
  const missingSource = isMissingInspection(inspection);
  if (!missingSource && (source === ctx.reference || !ctx.needsRef)) return undefined;
  const sourceSup = inspection?.facts ?? null;
  const potential = potentiallySatisfiesWhenInspected(source, sourceSup, ctx);
  if (!potential) return undefined;
  if (source !== ctx.reference && !nonDefaultPreservePossible(ctx, source, sourceSup, potential))
    return undefined;
  return missingSource
    ? missingSourceBlocker(source, inspection, ctx)
    : refBlockerForInspected(source, sourceSup, potential, ctx);
}

function collectInspectionBlockers(planning: PlanningContext): SourceInspection[] {
  const inspections = planning.state.inspections;
  if (!inspections) return [];
  const refInspection = inspections[planning.reference.sourceId];
  const ctx: BlockerContext = {
    inspections,
    request: planning.request,
    reference: planning.reference,
    refInspection,
    refSup: refInspection?.facts ?? null,
    needsRef:
      refInspection !== undefined &&
      isMissingInspection(refInspection) &&
      usesDefaultSupplementaryPreserve(planning.request, planning.reference),
    limits: planning.limits,
    qualification: planning.qualification,
  };
  const blockers: SourceInspection[] = [];
  for (const source of planning.state.sources) {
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
  planning: PlanningContext,
  now: number
): RenditionDecision | undefined {
  const blockers = collectInspectionBlockers(planning);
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
  | {
      readonly kind: 'stored';
      readonly rendition: Rendition;
      readonly materialized: MaterializedRendition;
    }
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

/** Stored validators name the immutable stored rendition as well as its bytes. */
function storedDecision(
  deliveryRevision: string,
  chosen: Extract<RankedCandidate, { readonly kind: 'stored' }>,
  knownValidators: RenditionRead['knownValidators']
): RenditionDecision {
  const { materialized } = chosen;
  const validator = [
    deliveryRevision,
    materialized.sourceId,
    materialized.materializedId,
    materialized.facts.digest,
  ].join('.');
  const rendition: Rendition = {
    sourceId: materialized.sourceId,
    materializedId: materialized.materializedId,
    validator,
    mimeType: materialized.facts.mimeType,
    extension: materialized.facts.format,
    byteLength: materialized.facts.byteLength,
    facts: materialized.facts,
  };
  const known = knownValidators === 'any' || knownValidators?.includes(validator);
  return known ? { kind: 'not-modified', rendition } : { kind: 'stored', rendition, materialized };
}

function collectCandidates(ctx: PlanningContext) {
  return ctx.state.sources.flatMap((source) => evaluateCandidates(source, ctx));
}

/** Lifecycle and membership come from the supplied current state before any validator. */
export function decideRendition(
  state: SourceState | null,
  request: RenditionRequest,
  knownValidators: RenditionRead['knownValidators'],
  limits: RenditionLimits,
  now: number,
  qualification: RenditionQualification = defaultRenditionQualification,
  reuse: RenditionReuse = { gate: initialReuseQualityGate, excluded: new Set() }
): RenditionDecision {
  const reference = state?.sources.find((source) => source.sourceId === state.defaultSourceId);
  if (!state || !reference) return { kind: 'unavailable' };
  const ctx: PlanningContext = {
    state,
    request,
    reference,
    limits,
    qualification,
    sdrRequired: sdrRequiredFor(request, reference, supplementaryFor(state, reference.sourceId)),
    reuse,
  };
  const chosen = selectWinningCandidate(collectCandidates(ctx), request);
  if (chosen?.kind === 'exact')
    return exactDecision(state.deliveryRevision, chosen, knownValidators);
  if (chosen?.kind === 'stored')
    return storedDecision(state.deliveryRevision, chosen, knownValidators);
  if (chosen?.kind === 'process') return { kind: 'process', plan: chosen.plan };
  return blockingInspectionOutcome(ctx, now) ?? { kind: 'unsupported' };
}
