import type {
  QualifiedOutput,
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  RenditionPotentialInput,
  RenditionProcessingJob,
  RenditionQualification,
  RenditionQualificationInput,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import { animated, requestedFormat } from './proportional-geometry.js';
import { motionOf, requestedMotion } from './rendition-motion.js';

/** Geometry the base is resampled to; contain padding is not drawn. */
const framings: ReadonlySet<QualifiedRenditionTarget['framing']> = new Set([
  'proportional',
  'cover',
  'fill',
]);
const gainMapFits = ['inside', 'cover', 'fill'] as const;

const staticJpeg = (facts: SourceFacts) => facts.mimeType === 'image/jpeg' && !animated(facts);

/** An admitted gain-map JPEG: an 8-bit authored SDR base in sRGB or Display P3 primaries with
 * an 8-bit gain map. The base is opaque. */
function baseGamut(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): 'srgb' | 'p3' | undefined {
  if (!staticJpeg(facts) || supplementary?.range !== 'hdr') return undefined;
  const { gamut, depth } = supplementary;
  if (depth?.kind !== 'gain-map' || depth.baseBits !== 8 || depth.mapBits !== 8) return undefined;
  return gamut === 'srgb' || gamut === 'p3' ? gamut : undefined;
}

const output = {
  format: 'webp',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
} as const satisfies QualifiedOutput;

function writesEightBits(target: QualifiedRenditionTarget) {
  if (target.depth.kind === 'auto') return true;
  const requested = target.depth.depth;
  return requested.kind === 'single' && requested.bits === 8;
}

function qualify({
  source,
  supplementary,
  target,
}: RenditionQualificationInput): QualifiedRenditionPath | undefined {
  const gamut = baseGamut(source.facts, supplementary);
  // Leaving the gain map out changes the picture at any size, so the Source's own geometry
  // runs too.
  if (!gamut || !framings.has(target.framing)) return undefined;
  if (target.format !== 'webp' || target.motion !== 'static') return undefined;
  if (target.range !== 'sdr' || target.gamut !== 'srgb' || !writesEightBits(target))
    return undefined;
  if (target.transparency.kind === 'background') return undefined;
  return {
    path: 'embedded-sdr-base',
    mimeType: 'image/webp',
    ...output,
    gamutOperation: gamut === 'srgb' ? 'keep' : 'convert',
    alphaOperation: { kind: 'keep' },
  };
}

function requestedGamut({ request, sourceSup, refSup }: RenditionPotentialInput) {
  if (request.gamut === 'inherit') return sourceSup?.gamut ?? null;
  if (request.gamut === 'preserve') return refSup?.gamut ?? null;
  return request.gamut;
}

const keptTransparency: ReadonlySet<RenditionPotentialInput['request']['transparency']> = new Set([
  'inherit',
  'coerce',
  'preserve',
]);

const matchesPendingSource = ({ source, sourceSup }: RenditionPotentialInput) =>
  staticJpeg(source.facts) && (!sourceSup || baseGamut(source.facts, sourceSup) !== undefined);

const matchesPendingFormat = ({ request, reference, target }: RenditionPotentialInput) =>
  (target.framing === 'exact' || framings.has(target.framing)) &&
  requestedFormat(request, 'jpg', reference.facts) === 'webp' &&
  requestedMotion(request.motion, 'static', motionOf(reference.facts)) === 'static';

const matchesPendingColor = (input: RenditionPotentialInput) => {
  const { request, refSup } = input;
  const gamut = requestedGamut(input);
  const rangeOk =
    request.range === 'sdr' || (request.range === 'preserve' && refSup?.range !== 'hdr');
  return (
    keptTransparency.has(request.transparency) &&
    rangeOk &&
    (!gamut || gamut === 'srgb') &&
    (typeof request.depth !== 'number' || request.depth === 8)
  );
};

/** Whether a request could still become this path once inspection completes. */
function mayQualify(input: RenditionPotentialInput): boolean {
  return matchesPendingSource(input) && matchesPendingFormat(input) && matchesPendingColor(input);
}

/** Qualification of the authored SDR base of a gain-map JPEG as an 8-bit lossless sRGB WebP:
 * the base's own grade, resized, cropped or stretched, with the gain map left out. */
export const gainMapBaseQualification: RenditionQualification = {
  qualify,
  mayQualify,
  outputs: (facts, supplementary) =>
    baseGamut(facts, supplementary) ? [{ ...output, fits: gainMapFits }] : [],
};

const matchesBaseOutput = (job: RenditionProcessingJob) =>
  job.format === 'webp' &&
  job.motion === 'static' &&
  job.range === 'sdr' &&
  job.gamut === 'srgb' &&
  job.alphaOperation.kind === 'keep';

const matchesBaseDepth = (job: RenditionProcessingJob) =>
  job.depth.kind === 'single' && job.depth.bits === 8;

const matchesBaseGeometry = (job: RenditionProcessingJob) =>
  framings.has(job.framing) &&
  job.padding === undefined &&
  job.contentWidth === job.width &&
  job.contentHeight === job.height &&
  job.width <= job.sourceFacts.width &&
  job.height <= job.sourceFacts.height;

const matchesBaseStorage = (job: RenditionProcessingJob) =>
  !job.input && (job.storedProfile === undefined || job.storedProfile === 'sdr-hq-1');

/** Whether the authored-base path runs a job: whole-frame output no larger than the Source. */
export function qualifiedGainMapBaseJob(job: RenditionProcessingJob): boolean {
  return (
    job.path === 'embedded-sdr-base' &&
    matchesBaseStorage(job) &&
    staticJpeg(job.sourceFacts) &&
    matchesBaseOutput(job) &&
    matchesBaseDepth(job) &&
    matchesBaseGeometry(job)
  );
}
