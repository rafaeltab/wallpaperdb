import type {
  ConfiguredAnimationLimits,
  ProcessingSupport,
  QualifiedOutput,
  RenditionPotentialInput,
  RenditionProcessingJob,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import { hdrAvifPaths } from './hdr-processing-paths.js';
import {
  hdrAnimationCeiling,
  hdrCropAnimationLimits,
  keepsAlpha,
  keptTransparency,
  maxHdrSourcePixels,
  mayMapToSdr,
  requestedGamut,
  wholeFrameFits,
  wholeFrameFramings,
  wholeFrameJob,
  writesBits,
} from './processing-rules.js';
import { animated, requestedFormat } from './proportional-geometry.js';
import { motionOf, requestedMotion } from './rendition-motion.js';
import { sdrProcessingPath } from './sdr-processing-path.js';

export { hdrAnimationCeiling, hdrCropAnimationLimits, maxHdrSourcePixels };

// ── Authored SDR base (gain-map JPEG) ────────────────────────────────────────

const staticJpeg = (facts: SourceFacts) => facts.mimeType === 'image/jpeg' && !animated(facts);

function gainMapBaseGamut(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): 'srgb' | 'p3' | undefined {
  if (!staticJpeg(facts) || supplementary?.range !== 'hdr') return undefined;
  const { gamut, depth } = supplementary;
  if (depth?.kind !== 'gain-map' || depth.baseBits !== 8 || depth.mapBits !== 8) return undefined;
  return gamut === 'srgb' || gamut === 'p3' ? gamut : undefined;
}

const gainMapBaseOutput = {
  format: 'webp',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
} as const satisfies QualifiedOutput;

const matchesGainMapPendingSource = ({ source, sourceSup }: RenditionPotentialInput) =>
  staticJpeg(source.facts) &&
  (!sourceSup || gainMapBaseGamut(source.facts, sourceSup) !== undefined);

const matchesGainMapPendingFormat = ({ request, reference, target }: RenditionPotentialInput) =>
  (target.framing === 'exact' || wholeFrameFramings.has(target.framing)) &&
  requestedFormat(request, 'jpg', reference.facts) === gainMapBaseOutput.format &&
  requestedMotion(request.motion, 'static', motionOf(reference.facts)) === 'static';

const matchesGainMapPendingColor = (input: RenditionPotentialInput) => {
  const gamut = requestedGamut(input);
  return (
    keptTransparency.has(input.request.transparency) &&
    mayMapToSdr(input) &&
    (!gamut || gamut === gainMapBaseOutput.gamut) &&
    (typeof input.request.depth !== 'number' || input.request.depth === 8)
  );
};

const validGainMapBaseStorage = (job: RenditionProcessingJob) =>
  job.path === 'embedded-sdr-base' &&
  !job.input &&
  (job.storedProfile === undefined || job.storedProfile === 'sdr-hq-1') &&
  staticJpeg(job.sourceFacts);

const validGainMapBaseOutput = (job: RenditionProcessingJob) =>
  job.format === gainMapBaseOutput.format &&
  job.motion === gainMapBaseOutput.motion &&
  job.range === gainMapBaseOutput.range &&
  job.gamut === gainMapBaseOutput.gamut &&
  job.alpha === gainMapBaseOutput.alpha &&
  job.alphaOperation.kind === 'keep';

const gainMapBasePath: ProcessingSupport = {
  qualify: ({ source, supplementary, target }) => {
    const gamut = gainMapBaseGamut(source.facts, supplementary);
    if (!gamut || !wholeFrameFramings.has(target.framing)) return undefined;
    if (
      target.format !== gainMapBaseOutput.format ||
      target.motion !== gainMapBaseOutput.motion ||
      target.range !== gainMapBaseOutput.range ||
      target.gamut !== gainMapBaseOutput.gamut ||
      !writesBits(target, 8) ||
      !keepsAlpha(target)
    )
      return undefined;
    return {
      path: 'embedded-sdr-base',
      mimeType: 'image/webp',
      ...gainMapBaseOutput,
      gamutOperation: gamut === 'srgb' ? 'keep' : 'convert',
      alphaOperation: { kind: 'keep' },
    };
  },
  mayQualify: (input) =>
    matchesGainMapPendingSource(input) &&
    matchesGainMapPendingFormat(input) &&
    matchesGainMapPendingColor(input),
  outputs: (facts, supplementary) =>
    gainMapBaseGamut(facts, supplementary) ? [{ ...gainMapBaseOutput, fits: wholeFrameFits }] : [],
  classifyJob: (job) =>
    validGainMapBaseStorage(job) &&
    validGainMapBaseOutput(job) &&
    job.depth.kind === 'single' &&
    job.depth.bits === 8 &&
    wholeFrameJob(job)
      ? { kind: 'gain-map-base' }
      : undefined,
};

/** Cohesive processing support for a process's active native tools and animation limits.
 * Drives capability snapshots, rendition planning, and processor job classification together. */
export function processingSupport(
  hdrTools: boolean,
  limits?: ConfiguredAnimationLimits
): ProcessingSupport {
  const paths: readonly ProcessingSupport[] = hdrTools
    ? [sdrProcessingPath, gainMapBasePath, ...hdrAvifPaths(limits)]
    : [sdrProcessingPath, gainMapBasePath];
  return {
    qualify: (input) => {
      for (const path of paths) {
        const qualified = path.qualify(input);
        if (qualified) return qualified;
      }
      return undefined;
    },
    mayQualify: (input) => paths.some((path) => path.mayQualify(input)),
    outputs: (facts, supplementary, callLimits) =>
      paths.flatMap((path) => path.outputs(facts, supplementary, callLimits)),
    classifyJob: (job) => {
      for (const path of paths) {
        const target = path.classifyJob(job);
        if (target) return target;
      }
      return undefined;
    },
  };
}
