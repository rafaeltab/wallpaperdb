import type {
  QualifiedOutput,
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  RenditionAlpha,
  RenditionGamut,
  RenditionPotentialInput,
  RenditionProcessingJob,
  RenditionQualification,
  RenditionQualificationInput,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import { animated, effectiveAlpha, requestedFormat } from './proportional-geometry.js';
import { motionOf, requestedMotion } from './rendition-motion.js';
import { defaultRenditionQualification } from './rendition-qualification.js';

type HdrBits = 8 | 10 | 12;
const hdrBits: readonly HdrBits[] = [8, 10, 12];
const hdrGamuts: ReadonlySet<RenditionGamut> = new Set(['p3', 'rec2020']);
/** Geometry the same-transfer path resamples in linear light; contain padding is not drawn. */
const hdrFramings: ReadonlySet<QualifiedRenditionTarget['framing']> = new Set([
  'proportional',
  'cover',
  'fill',
]);

interface HdrAvifSource {
  readonly gamut: RenditionGamut;
  readonly bits: HdrBits;
  readonly alpha: RenditionAlpha;
}

/** The largest Source the HDR tools decode. A decoded 16-bit picture takes eight bytes per
 * pixel of scratch space and more in memory, so this bounds both until they are measured. */
export const maxHdrSourcePixels = 16777216;

/** Container rotation and mirroring are applied once by the decoder, so any orientation runs. */
const staticAvif = (facts: SourceFacts) =>
  facts.mimeType === 'image/avif' &&
  !animated(facts) &&
  facts.width * facts.height <= maxHdrSourcePixels;

/** A static single-layer PQ or HLG AVIF with complete facts. */
function hdrAvifSource(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): HdrAvifSource | undefined {
  if (!staticAvif(facts) || supplementary?.range !== 'hdr') return undefined;
  const { gamut, depth } = supplementary;
  const alpha = effectiveAlpha(facts, supplementary);
  if (!gamut || !hdrGamuts.has(gamut) || depth?.kind !== 'single' || !alpha) return undefined;
  const bits = hdrBits.find((supported) => supported === depth.bits);
  return bits ? { gamut, bits, alpha } : undefined;
}

function keepsDepth(target: QualifiedRenditionTarget, bits: HdrBits) {
  if (target.depth.kind === 'auto') return true;
  const requested = target.depth.depth;
  return requested.kind === 'single' && requested.bits === bits;
}

/** AVIF keeps every alpha coverage, so only an opaque composite changes Source alpha. */
const keepsAlpha = (target: QualifiedRenditionTarget) => target.transparency.kind !== 'background';

function qualifyHdrAvif({
  source,
  supplementary,
  target,
}: RenditionQualificationInput): QualifiedRenditionPath | undefined {
  const src = hdrAvifSource(source.facts, supplementary);
  if (!src || target.exactGeometry || !hdrFramings.has(target.framing)) return undefined;
  if (target.format !== 'avif' || target.motion !== 'static' || target.range !== 'hdr')
    return undefined;
  if (target.gamut !== src.gamut || !keepsDepth(target, src.bits) || !keepsAlpha(target))
    return undefined;
  return {
    path: 'hdr-resize',
    format: 'avif',
    mimeType: 'image/avif',
    motion: 'static',
    range: 'hdr',
    gamut: src.gamut,
    depth: { kind: 'single', bits: src.bits },
    alpha: src.alpha,
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
  };
}

function mayKeepRange(input: RenditionPotentialInput) {
  const { request, sourceSup, refSup } = input;
  if (sourceSup && sourceSup.range !== 'hdr') return false;
  if (request.range === 'sdr') return false;
  return request.range !== 'preserve' || refSup?.range !== 'sdr';
}

function requestedGamut({ request, sourceSup, refSup }: RenditionPotentialInput) {
  if (request.gamut === 'inherit') return sourceSup?.gamut ?? null;
  return request.gamut === 'preserve' ? (refSup?.gamut ?? null) : request.gamut;
}

function mayKeepGamut(input: RenditionPotentialInput) {
  const gamut = requestedGamut(input);
  if (!gamut) return true;
  const sourceGamut = input.sourceSup?.gamut ?? gamut;
  return hdrGamuts.has(gamut) && gamut === sourceGamut;
}

function mayKeepDepth({ request, sourceSup }: RenditionPotentialInput) {
  const sourceDepth = sourceSup?.depth;
  if (typeof request.depth !== 'number' || !sourceDepth) return true;
  return sourceDepth.kind === 'single' && sourceDepth.bits === request.depth;
}

const keptTransparency: ReadonlySet<RenditionPotentialInput['request']['transparency']> = new Set([
  'inherit',
  'coerce',
  'preserve',
]);

function mayKeepEncoding({ request, reference }: RenditionPotentialInput) {
  if (requestedFormat(request, 'avif', reference.facts) !== 'avif') return false;
  if (requestedMotion(request.motion, 'static', motionOf(reference.facts)) !== 'static')
    return false;
  return keptTransparency.has(request.transparency);
}

function mayQualifyHdrAvif(input: RenditionPotentialInput): boolean {
  const { source, sourceSup, target } = input;
  if (!staticAvif(source.facts) || target.exact) return false;
  if (sourceSup && !hdrAvifSource(source.facts, sourceSup)) return false;
  if (target.framing === 'exact' || !hdrFramings.has(target.framing)) return false;
  return (
    mayKeepEncoding(input) && mayKeepRange(input) && mayKeepGamut(input) && mayKeepDepth(input)
  );
}

function hdrAvifOutputs(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): readonly QualifiedOutput[] {
  const src = hdrAvifSource(facts, supplementary);
  if (!src) return [];
  return [
    {
      format: 'avif',
      motion: 'static',
      range: 'hdr',
      gamut: src.gamut,
      depth: { kind: 'single', bits: src.bits },
      alpha: src.alpha,
    },
  ];
}

/** Qualification of the native same-transfer HDR path: a static PQ or HLG AVIF Source resized,
 * cropped or stretched into an AVIF with the same transfer, gamut, coded depth and alpha. */
export const hdrAvifQualification: RenditionQualification = {
  qualify: qualifyHdrAvif,
  mayQualify: mayQualifyHdrAvif,
  outputs: hdrAvifOutputs,
};

/** One processor's qualification from the paths it runs, earlier paths first. */
export function combinedQualification(
  ...paths: readonly RenditionQualification[]
): RenditionQualification {
  return {
    qualify: (input) => {
      for (const path of paths) {
        const qualified = path.qualify(input);
        if (qualified) return qualified;
      }
      return undefined;
    },
    mayQualify: (input) => paths.some((path) => path.mayQualify(input)),
    outputs: (facts, supplementary, limits) =>
      paths.flatMap((path) => path.outputs(facts, supplementary, limits)),
  };
}

/** What a processor can run with or without the native HDR tools. Announced and read capabilities
 * must both come from here. */
export const processorQualification = (hdrTools: boolean): RenditionQualification =>
  hdrTools
    ? combinedQualification(defaultRenditionQualification, hdrAvifQualification)
    : defaultRenditionQualification;

const keepsJobEncoding = (job: RenditionProcessingJob) =>
  job.format === 'avif' &&
  job.motion === 'static' &&
  job.range === 'hdr' &&
  hdrGamuts.has(job.gamut) &&
  job.gamutOperation === 'keep' &&
  job.alphaOperation.kind === 'keep' &&
  !job.storedProfile;

/** Whole-frame output no larger than the Source: nothing is padded or enlarged. */
const keepsJobGeometry = (job: RenditionProcessingJob) =>
  hdrFramings.has(job.framing) &&
  job.padding === undefined &&
  job.contentWidth === job.width &&
  job.contentHeight === job.height &&
  job.width <= job.sourceFacts.width &&
  job.height <= job.sourceFacts.height;

/** The coded depth of a job the same-transfer HDR path runs, or nothing for any other job. */
export function qualifiedHdrJobDepthBits(job: RenditionProcessingJob): HdrBits | undefined {
  if (job.path !== 'hdr-resize' || job.input || !staticAvif(job.sourceFacts)) return undefined;
  if (!keepsJobEncoding(job) || !keepsJobGeometry(job)) return undefined;
  const depth = job.depth;
  return depth.kind === 'single' ? hdrBits.find((bits) => bits === depth.bits) : undefined;
}
