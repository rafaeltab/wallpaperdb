import type {
  AcceptedSource,
  MaterializedProvenance,
  SupplementaryFacts,
  RenditionLimits,
  RenditionQualification,
  RenditionRequest,
  SourceState,
  StoredProfile,
} from './contract.js';
import { generatedOutputPrivacy } from './contract.js';
import { canonicalJson } from './materialization.js';
import { resolveReuseQualityGate } from './policy.js';
import type { ProcessingPlan } from './processing-plan.js';
import {
  animated,
  formatByMimeType,
  intakeRange,
  requestedFormat,
  resolveMaterializationGeometry,
  withinLimits,
} from './proportional-geometry.js';
import { decideRendition } from './rendition-planning.js';
import { storedProfileFor } from './rendition-reuse.js';
import { sdrPrecedenceOf } from './sdr-precedence.js';

/** How one configured request resolves for an Asset's current Sources. */
export type MaterializationDecision =
  /** Some Source still awaits the facts selection depends on. */
  | { readonly kind: 'pending'; readonly retryAt: number }
  | {
      readonly kind: 'inapplicable';
      readonly reason:
        | 'no-full-frame-source'
        | 'no-qualified-path'
        | 'source-uninspectable'
        | 'inspection-failed'
        | GifIneligibility;
    }
  | { readonly kind: 'unqualified'; readonly reason: 'hdr' | 'motion' | 'depth' }
  /** The selected Source's bytes are the target; nothing is generated or identified. */
  | { readonly kind: 'source'; readonly sourceId: string }
  | {
      readonly kind: 'generate';
      /** Canonical JSON of the resolved plan; its SHA-256 is the generated identity. */
      readonly resolvedPlan: string;
      readonly plan: ProcessingPlan;
      readonly profile: StoredProfile;
      readonly provenance: MaterializedProvenance;
    };

type GifIneligibility = 'gif-fractional-alpha' | 'gif-precision';

/** Why a GIF of these Source pixels would lose fidelity the Source has: alpha that only a
 * threshold could keep, or samples wider than 8 bits. An SDR plan of a gain-map Source reads
 * only its SDR base. */
function gifIneligibility(
  inspected: SupplementaryFacts | null | undefined,
  thresholdsAlpha: boolean
): GifIneligibility | undefined {
  if (thresholdsAlpha && inspected?.alpha === 'fractional') return 'gif-fractional-alpha';
  const depth = inspected?.depth;
  const bits = depth?.kind === 'gain-map' ? depth.baseBits : depth?.bits;
  if (bits !== undefined && bits > 8) return 'gif-precision';
  return undefined;
}

/** The resolved plan whose canonical SHA-256 is the generated identity: the Source and its
 * oriented facts, exact geometry, color operation, frame and alpha policy, the actual encoding
 * and depth, and the encoding profile. Proportional plans carry no padding. */
function resolvedPlan(plan: ProcessingPlan, inspected: SupplementaryFacts, profile: StoredProfile) {
  const { sourceFacts } = plan;
  return {
    source: { id: plan.sourceId, digest: sourceFacts.digest },
    input: {
      width: sourceFacts.width,
      height: sourceFacts.height,
      mimeType: sourceFacts.mimeType,
      orientation: sourceFacts.orientation ?? 1,
      frames: sourceFacts.animation?.frames ?? 1,
      range: inspected.range,
      gamut: inspected.gamut,
      depth: inspected.depth,
      alpha: inspected.alpha,
    },
    geometry: {
      width: plan.width,
      height: plan.height,
      framing: plan.framing,
      contentWidth: plan.contentWidth,
      contentHeight: plan.contentHeight,
    },
    color: {
      path: plan.path,
      range: plan.range,
      gamut: plan.gamut,
      gamutOperation: plan.gamutOperation,
    },
    frames: { motion: plan.motion },
    alpha: { alpha: plan.alpha, operation: plan.alphaOperation },
    encoding: { format: plan.format, mimeType: plan.mimeType, depth: plan.depth },
    profile,
  };
}

const fullFrame = (request: RenditionRequest, state: SourceState, plan: ProcessingPlan) => {
  const reference = state.sources.find((source) => source.sourceId === state.defaultSourceId);
  const geometry =
    reference && resolveMaterializationGeometry(request, plan.sourceFacts, reference.facts);
  return (
    plan.framing === 'proportional' &&
    geometry?.width === plan.width &&
    geometry.height === plan.height
  );
};

function unqualified(plan: ProcessingPlan) {
  if (plan.range !== 'sdr') return 'hdr' as const;
  if (plan.motion !== 'static') return 'motion' as const;
  if (plan.depth.kind !== 'single' || plan.depth.bits !== 8) return 'depth' as const;
  return undefined;
}

function generation(
  request: RenditionRequest,
  state: SourceState,
  plan: ProcessingPlan
): MaterializationDecision {
  if (!fullFrame(request, state, plan))
    return { kind: 'inapplicable', reason: 'no-full-frame-source' };
  const reason = unqualified(plan);
  if (reason) return { kind: 'unqualified', reason };
  const inspected = state.inspections?.[plan.sourceId]?.facts;
  if (!inspected?.range || !inspected.depth)
    return { kind: 'inapplicable', reason: 'no-qualified-path' };
  const gif =
    plan.format === 'gif'
      ? gifIneligibility(inspected, plan.alphaOperation.kind === 'threshold')
      : undefined;
  if (gif) return { kind: 'inapplicable', reason: gif };
  const sdrPrecedence = sdrPrecedenceOf(
    { range: inspected.range, depth: inspected.depth },
    plan.path
  );
  const profile = storedProfileFor(plan.format);
  return {
    kind: 'generate',
    resolvedPlan: canonicalJson(resolvedPlan(plan, inspected, profile)),
    plan,
    profile,
    provenance: { path: plan.path, sdrPrecedence, privacy: generatedOutputPrivacy },
  };
}

/** The earliest retry of a pending inspection: selection compares every Source, so it waits
 * for each of them. */
function pendingInspection(state: SourceState, now: number) {
  const waiting = state.sources.flatMap((source) => {
    const inspection = state.inspections?.[source.sourceId];
    return inspection?.status === 'pending' ? [inspection.retryAt ?? now] : [];
  });
  return waiting.length > 0 ? Math.max(now, Math.min(...waiting)) : undefined;
}

interface CoveringSource {
  readonly source: AcceptedSource;
  readonly geometry: { readonly width: number; readonly height: number; readonly exact: boolean };
}

function coveringSources(state: SourceState, request: RenditionRequest): CoveringSource[] {
  const reference = state.sources.find((source) => source.sourceId === state.defaultSourceId);
  if (!reference) return [];
  return state.sources.flatMap((source) => {
    const geometry = resolveMaterializationGeometry(request, source.facts, reference.facts);
    return geometry ? [{ source, geometry }] : [];
  });
}

function targetFormatFor(
  request: RenditionRequest,
  source: AcceptedSource,
  reference: AcceptedSource
) {
  const sourceFormat = formatByMimeType[source.facts.mimeType];
  return sourceFormat && requestedFormat(request, sourceFormat, reference.facts);
}

function sourceSuppliesHdr(
  { source, geometry }: CoveringSource,
  reference: AcceptedSource,
  request: RenditionRequest,
  state: SourceState,
  limits: RenditionLimits
) {
  if (state.inspections?.[source.sourceId]?.facts?.range !== 'hdr') return false;
  if (!withinLimits(geometry.width, geometry.height, limits)) return false;
  const format = targetFormatFor(request, source, reference);
  if (!format || format === 'gif') return false;
  return request.motion !== 'animated' || animated(source.facts);
}

function hdrEligible(
  request: RenditionRequest,
  state: SourceState,
  covering: readonly CoveringSource[],
  limits: RenditionLimits
) {
  const reference = state.sources.find((source) => source.sourceId === state.defaultSourceId);
  return (
    reference !== undefined &&
    covering.some((item) => sourceSuppliesHdr(item, reference, request, state, limits))
  );
}

const hasHdrInspectionStatus = (
  state: SourceState,
  covering: readonly CoveringSource[],
  status: 'failed' | 'uninspectable'
) =>
  covering.some(
    ({ source }) =>
      intakeRange(source.facts) !== 'sdr' && state.inspections?.[source.sourceId]?.status === status
  );

function hdrInspectionInapplicable(state: SourceState, covering: readonly CoveringSource[]) {
  if (hasHdrInspectionStatus(state, covering, 'failed')) return 'inspection-failed' as const;
  if (hasHdrInspectionStatus(state, covering, 'uninspectable'))
    return 'source-uninspectable' as const;
  return undefined;
}

/** Selects the supplying Source with delivery's own rules, from the Sources alone, and admits
 * only full-frame matching-aspect static 8-bit SDR output, and GIF only where it keeps the
 * Source's alpha and precision. HDR generation is not qualified for storage yet, and nothing is
 * cropped, padded, stretched or enlarged. */
export function decideMaterialization(
  state: SourceState,
  request: RenditionRequest,
  limits: RenditionLimits,
  qualification: RenditionQualification,
  now: number
): MaterializationDecision {
  const retryAt = pendingInspection(state, now);
  if (retryAt !== undefined) return { kind: 'pending', retryAt };
  const covering = coveringSources(state, request);
  if (covering.length === 0) return { kind: 'inapplicable', reason: 'no-full-frame-source' };
  const decide = (candidate: RenditionRequest) =>
    decideRendition(
      { ...state, materialized: [] },
      candidate,
      undefined,
      limits,
      now,
      qualification,
      { gate: resolveReuseQualityGate(), excluded: new Set() }
    );
  return fromRendition(decide(request), request, state, covering, limits, now, decide);
}

/** A GIF that keeps Source alpha has no path when the selected Source has fractional alpha;
 * coercing its alpha would select that Source and threshold it, which names the reason. */
function unservedReason(
  request: RenditionRequest,
  state: SourceState,
  decide: (candidate: RenditionRequest) => ReturnType<typeof decideRendition>
) {
  if (request.format !== 'gif' || request.transparency === 'coerce') return 'no-qualified-path';
  const coerced = decide({ ...request, transparency: 'coerce' });
  if (coerced.kind !== 'process' || coerced.plan.alphaOperation.kind !== 'threshold')
    return 'no-qualified-path';
  const inspected = state.inspections?.[coerced.plan.sourceId]?.facts;
  return gifIneligibility(inspected, true) ?? 'no-qualified-path';
}

function fromRendition(
  decision: ReturnType<typeof decideRendition>,
  request: RenditionRequest,
  state: SourceState,
  covering: readonly CoveringSource[],
  limits: RenditionLimits,
  now: number,
  decide: (candidate: RenditionRequest) => ReturnType<typeof decideRendition>
): MaterializationDecision {
  switch (decision.kind) {
    case 'exact':
    case 'not-modified':
      return { kind: 'source', sourceId: decision.rendition.sourceId };
    case 'process':
      return generation(request, state, decision.plan);
    case 'metadata-pending':
      return { kind: 'pending', retryAt: now + decision.retryAfterSeconds * 1000 };
    case 'source-uninspectable':
    case 'inspection-failed':
      return { kind: 'inapplicable', reason: decision.kind };
    default:
      if (request.range === 'hdr') {
        if (hdrEligible(request, state, covering, limits))
          return { kind: 'unqualified', reason: 'hdr' };
        const inspection = hdrInspectionInapplicable(state, covering);
        if (inspection) return { kind: 'inapplicable', reason: inspection };
      }
      return { kind: 'inapplicable', reason: unservedReason(request, state, decide) };
  }
}
