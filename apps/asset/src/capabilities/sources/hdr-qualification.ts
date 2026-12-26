import type {
  AnimationLimits,
  ConfiguredAnimationLimits,
  QualifiedOutput,
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  RenditionAlpha,
  RenditionGamut,
  RenditionMotion,
  RenditionPotentialInput,
  RenditionProcessingJob,
  RenditionQualification,
  RenditionQualificationInput,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import { gainMapBaseQualification } from './gain-map-qualification.js';
import { animated, effectiveAlpha, requestedFormat } from './proportional-geometry.js';
import { animationWithinLimits, motionOf, requestedMotion } from './rendition-motion.js';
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
const hdrFits = ['inside', 'cover', 'fill'] as const;

interface HdrAvifSource {
  readonly gamut: RenditionGamut;
  readonly bits: HdrBits;
  readonly alpha: RenditionAlpha;
  readonly animated: boolean;
}

/** The largest Source the HDR tools decode. A decoded 16-bit picture takes eight bytes per
 * pixel of scratch space and more in memory, so this bounds both until they are measured. */
export const maxHdrSourcePixels = 16777216;

/** What one animated HDR picture crop may stage at once. */
interface HdrAnimationBudget {
  readonly maxStagedBytes: number;
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly outputSize: number;
  /** The configured limit of every animation. */
  readonly maxAnimationPixels: number;
}

/** The longest animated HDR picture whose crop fits the staged-byte budget. A crop keeps every
 * frame decoded or already resized as a 16-bit RGBA PNG, next to its input, its output and one
 * more frame. The 1% covers small overruns, and whole megapixels keep the advertised limit
 * readable. Time is not part of this: `timeoutMs` stops a crop that is too slow. */
export function hdrAnimationCeiling(budget: HdrAnimationBudget): AnimationLimits {
  const framePixels = budget.outputSize ** 2;
  const frameBytes = framePixels * 8 + 65536;
  const available =
    budget.maxStagedBytes - budget.maxInputBytes - budget.maxOutputBytes - frameBytes;
  const held = Math.floor(available / ((frameBytes / framePixels) * 1.01) / 1e6) * 1e6;
  const pixels = Math.min(held, budget.maxAnimationPixels);
  return {
    maxAnimationFrames: Math.max(1, Math.floor(pixels / framePixels)),
    maxAnimationPixels: Math.max(1, pixels),
  };
}

/** Under the default 256 MiB budget: 95 frames at 512x512, or 25 MP. Measured there, that peaked
 * at 222.3 MiB and took 37.6 s of the 60 s deadline at worst (10 fps, 1% grain). */
const defaultHdrAnimationCeiling = hdrAnimationCeiling({
  maxStagedBytes: 268435456,
  maxInputBytes: 52428800,
  maxOutputBytes: 5242880,
  outputSize: 512,
  maxAnimationPixels: 50000000,
});

export function resolveHdrCropAnimationLimits(limits?: ConfiguredAnimationLimits): AnimationLimits {
  const ceiling = limits?.hdrAnimation ?? defaultHdrAnimationCeiling;
  if (!limits) return ceiling;
  return {
    maxAnimationFrames: Math.min(limits.maxAnimationFrames, ceiling.maxAnimationFrames),
    maxAnimationPixels: Math.min(limits.maxAnimationPixels, ceiling.maxAnimationPixels),
  };
}

const validAvifAnimation = (facts: SourceFacts) =>
  facts.model === 'animated-hdr-pq-avif' &&
  facts.animation !== undefined &&
  facts.animation.frames >= 2 &&
  facts.animation.delaysMs.length === facts.animation.frames;

/** Container rotation and mirroring are applied once by the decoder, so any orientation runs. */
const supportedAvif = (facts: SourceFacts) =>
  facts.mimeType === 'image/avif' &&
  facts.width * facts.height <= maxHdrSourcePixels &&
  (!animated(facts) || validAvifAnimation(facts));

const animatedAvif = (facts: SourceFacts) =>
  facts.mimeType === 'image/avif' &&
  facts.width * facts.height <= maxHdrSourcePixels &&
  validAvifAnimation(facts);

/** A static PQ/HLG AVIF or animated PQ AVIF with complete facts. */
function hdrAvifSource(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): HdrAvifSource | undefined {
  if (!supportedAvif(facts) || supplementary?.range !== 'hdr') return undefined;
  const { gamut, depth } = supplementary;
  const alpha = effectiveAlpha(facts, supplementary);
  if (!gamut || !hdrGamuts.has(gamut) || depth?.kind !== 'single' || !alpha) return undefined;
  const bits = hdrBits.find((supported) => supported === depth.bits);
  return bits ? { gamut, bits, alpha, animated: animated(facts) } : undefined;
}

function keepsDepth(target: QualifiedRenditionTarget, bits: HdrBits) {
  if (target.depth.kind === 'auto') return true;
  const requested = target.depth.depth;
  return requested.kind === 'single' && requested.bits === bits;
}

/** AVIF keeps every alpha coverage, so only an opaque composite changes Source alpha. */
const keepsAlpha = (target: QualifiedRenditionTarget) => target.transparency.kind !== 'background';

const motionAllowed = (src: HdrAvifSource, motion: RenditionMotion) =>
  motion === 'static' || src.animated;

function qualifyHdrAvif({
  source,
  supplementary,
  target,
}: RenditionQualificationInput): QualifiedRenditionPath | undefined {
  const src = hdrAvifSource(source.facts, supplementary);
  if (!src || !hdrFramings.has(target.framing) || !motionAllowed(src, target.motion))
    return undefined;
  // Static extraction from an animated Source changes motion even at the Source's exact size.
  if (target.exactGeometry && !(src.animated && target.motion === 'static')) return undefined;
  if (target.format !== 'avif' || target.range !== 'hdr') return undefined;
  if (target.gamut !== src.gamut || !keepsDepth(target, src.bits) || !keepsAlpha(target))
    return undefined;
  return {
    path: 'hdr-resize',
    format: 'avif',
    mimeType: 'image/avif',
    motion: target.motion,
    range: 'hdr',
    gamut: src.gamut,
    depth: { kind: 'single', bits: src.bits },
    alpha: src.alpha,
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
  };
}

const sdrFormats = ['avif', 'webp', 'jpg', 'png'] as const;
type SdrFormat = (typeof sdrFormats)[number];
type SdrBits = HdrBits | 16;
/** The coded depth of each SDR output format. With the sRGB transfer, near-black tones measured
 * outside the tone policy at 8 and 10 bits, so AVIF is written at 12 and PNG at 16. WebP and
 * JPEG have 8 bits only and are written with a 2.2 power transfer, which their ICC profile
 * declares. */
const sdrBits = { avif: 12, webp: 8, jpg: 8, png: 16 } as const satisfies Record<
  SdrFormat,
  SdrBits
>;
const sdrMimeTypes = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  png: 'image/png',
} as const;
const stillSdrFormats: ReadonlySet<SdrFormat> = new Set(['jpg', 'png']);
const sdrMotionAllowed = (format: SdrFormat, motion: RenditionMotion) =>
  motion === 'static' || !stillSdrFormats.has(format);
const sdrAlphaAllowed = (format: SdrFormat, alpha: RenditionAlpha) =>
  format !== 'jpg' || alpha === 'opaque';

function sdrDepth(target: QualifiedRenditionTarget, format: SdrFormat): SdrBits | undefined {
  const bits = sdrBits[format];
  if (target.depth.kind === 'auto') return bits;
  const requested = target.depth.depth;
  return requested.kind === 'single' && requested.bits === bits ? bits : undefined;
}

const sdrOutput = (format: SdrFormat, alpha: RenditionAlpha, motion: RenditionMotion) =>
  ({
    format,
    motion,
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: sdrBits[format] },
    alpha,
  }) as const;

const qualifyHdrToSdr =
  (format: SdrFormat) =>
  ({
    source,
    supplementary,
    target,
  }: RenditionQualificationInput): QualifiedRenditionPath | undefined => {
    const src = hdrAvifSource(source.facts, supplementary);
    // Tone mapping changes the picture at any size, so the Source's own geometry runs too.
    if (!src || !hdrFramings.has(target.framing) || !motionAllowed(src, target.motion))
      return undefined;
    if (target.format !== format || target.range !== 'sdr') return undefined;
    if (!sdrMotionAllowed(format, target.motion) || !sdrAlphaAllowed(format, src.alpha))
      return undefined;
    if (target.gamut !== 'srgb' || !keepsAlpha(target) || !sdrDepth(target, format))
      return undefined;
    return {
      path: 'hdr-to-sdr',
      mimeType: sdrMimeTypes[format],
      ...sdrOutput(format, src.alpha, target.motion),
      gamutOperation: 'convert',
      alphaOperation: { kind: 'keep' },
    };
  };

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

const pendingMotion = ({ request, source, reference }: RenditionPotentialInput) =>
  requestedMotion(request.motion, motionOf(source.facts), motionOf(reference.facts));

function mayKeepEncoding(input: RenditionPotentialInput, format: SdrFormat) {
  const { request, source, reference } = input;
  if (requestedFormat(request, 'avif', reference.facts) !== format) return false;
  const motion = pendingMotion(input);
  if (motion === 'animated' && !animatedAvif(source.facts)) return false;
  if (!sdrMotionAllowed(format, motion)) return false;
  return keptTransparency.has(request.transparency);
}

/** Whether the Source, geometry and container could suit either HDR path. Exact geometry is
 * resolved as the whole proportional frame. */
function mayRunHdrAvif(input: RenditionPotentialInput, format: SdrFormat = 'avif'): boolean {
  const { source, sourceSup, target } = input;
  if (!supportedAvif(source.facts)) return false;
  if (sourceSup && !hdrAvifSource(source.facts, sourceSup)) return false;
  if (target.framing !== 'exact' && !hdrFramings.has(target.framing)) return false;
  return mayKeepEncoding(input, format);
}

/** Exact geometry with the same encoding is the Source itself, except static extraction of an
 * animated Source. */
const mayQualifyHdrAvif = (input: RenditionPotentialInput) =>
  (!input.target.exact ||
    (animatedAvif(input.source.facts) && pendingMotion(input) === 'static')) &&
  mayRunHdrAvif(input) &&
  mayKeepRange(input) &&
  mayKeepGamut(input) &&
  mayKeepDepth(input);

function mayMapToSdr({ request, refSup }: RenditionPotentialInput) {
  if (request.range === 'sdr') return true;
  return request.range === 'preserve' && refSup?.range !== 'hdr';
}

function mayMapToSrgb(input: RenditionPotentialInput) {
  const gamut = requestedGamut(input);
  return !gamut || gamut === 'srgb';
}

const mayWriteSdrDepth = ({ request }: RenditionPotentialInput, format: SdrFormat) =>
  typeof request.depth !== 'number' || request.depth === sdrBits[format];

/** Alpha that is not known yet may still turn out to suit the format. */
const mayWriteSdrAlpha = ({ source, sourceSup }: RenditionPotentialInput, format: SdrFormat) => {
  const alpha = sourceSup ? effectiveAlpha(source.facts, sourceSup) : undefined;
  return !alpha || sdrAlphaAllowed(format, alpha);
};

const mayQualifyHdrToSdr = (format: SdrFormat) => (input: RenditionPotentialInput) =>
  mayRunHdrAvif(input, format) &&
  mayWriteSdrAlpha(input, format) &&
  mayMapToSdr(input) &&
  mayMapToSrgb(input) &&
  mayWriteSdrDepth(input, format);

const offeredMotions = (
  facts: SourceFacts,
  src: HdrAvifSource,
  limits: AnimationLimits
): readonly RenditionMotion[] =>
  src.animated && animationWithinLimits(facts, limits) ? ['static', 'animated'] : ['static'];

const hdrToSdrQualification = (format: SdrFormat): RenditionQualification => ({
  qualify: qualifyHdrToSdr(format),
  mayQualify: mayQualifyHdrToSdr(format),
  outputs: (facts, supplementary, limits) => {
    const src = hdrAvifSource(facts, supplementary);
    if (!src || !sdrAlphaAllowed(format, src.alpha)) return [];
    const animationLimits = resolveHdrCropAnimationLimits(limits);
    return offeredMotions(facts, src, animationLimits)
      .filter((motion) => sdrMotionAllowed(format, motion))
      .map((motion) => ({
        ...sdrOutput(format, src.alpha, motion),
        fits: hdrFits,
        ...(motion === 'animated' ? { animationLimits } : {}),
      }));
  },
});

function hdrAvifOutputs(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null,
  limits: ConfiguredAnimationLimits
): readonly QualifiedOutput[] {
  const src = hdrAvifSource(facts, supplementary);
  if (!src) return [];
  const animationLimits = resolveHdrCropAnimationLimits(limits);
  return offeredMotions(facts, src, animationLimits).map((motion) => ({
    format: 'avif',
    motion,
    range: 'hdr',
    gamut: src.gamut,
    depth: { kind: 'single', bits: src.bits },
    alpha: src.alpha,
    fits: hdrFits,
    ...(motion === 'animated' ? { animationLimits } : {}),
  }));
}

/** Qualification of the native same-transfer HDR path: a static PQ/HLG or animated PQ AVIF
 * Source resized, cropped, stretched or frame-extracted into an AVIF with the same transfer,
 * gamut, coded depth and alpha. */
export const hdrAvifQualification: RenditionQualification = {
  qualify: qualifyHdrAvif,
  mayQualify: mayQualifyHdrAvif,
  outputs: hdrAvifOutputs,
};

/** Qualification of the native HDR to SDR path: a static PQ/HLG or animated PQ AVIF Source
 * tone mapped into a 12-bit sRGB AVIF with the same alpha, at the same geometry the
 * same-transfer path offers. */
export const hdrToSdrAvifQualification = hdrToSdrQualification('avif');

/** The same grade as an 8-bit lossless WebP whose samples use a 2.2 power transfer. */
export const hdrToSdrWebpQualification = hdrToSdrQualification('webp');

/** The same grade of an opaque Source as an 8-bit JPEG whose samples use a 2.2 power
 * transfer. */
export const hdrToSdrJpegQualification = hdrToSdrQualification('jpg');

/** The same grade as a static 16-bit sRGB PNG with the same alpha. */
export const hdrToSdrPngQualification = hdrToSdrQualification('png');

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

/** Refuses animated output of Sources above the limits; static extraction still runs. */
function withinAnimationLimits(
  { qualify, mayQualify, outputs }: RenditionQualification,
  limits: AnimationLimits
): RenditionQualification {
  const allowed = (motion: RenditionMotion | undefined, facts: SourceFacts) =>
    motion !== 'animated' || animationWithinLimits(facts, limits);
  return {
    qualify: (input) =>
      allowed(input.target.motion, input.source.facts) ? qualify(input) : undefined,
    mayQualify: (input) => allowed(pendingMotion(input), input.source.facts) && mayQualify(input),
    outputs,
  };
}

/** What a processor can run with or without the native HDR tools. Announced and read capabilities
 * must both come from here. */
export const processorQualification = (
  hdrTools: boolean,
  limits?: ConfiguredAnimationLimits
): RenditionQualification =>
  hdrTools
    ? combinedQualification(
        defaultRenditionQualification,
        gainMapBaseQualification,
        withinAnimationLimits(
          combinedQualification(
            hdrAvifQualification,
            hdrToSdrAvifQualification,
            hdrToSdrWebpQualification,
            hdrToSdrJpegQualification,
            hdrToSdrPngQualification
          ),
          resolveHdrCropAnimationLimits(limits)
        )
      )
    : combinedQualification(defaultRenditionQualification, gainMapBaseQualification);

const jobMotionAllowed = (job: RenditionProcessingJob) =>
  job.motion === 'static' || (job.motion === 'animated' && animatedAvif(job.sourceFacts));

const writesHdrOutput = (job: RenditionProcessingJob, format: SdrFormat) =>
  job.format === format &&
  jobMotionAllowed(job) &&
  sdrMotionAllowed(format, job.motion) &&
  sdrAlphaAllowed(format, job.alpha) &&
  job.alphaOperation.kind === 'keep' &&
  !job.storedProfile;

const keepsJobEncoding = (job: RenditionProcessingJob) =>
  writesHdrOutput(job, 'avif') &&
  job.range === 'hdr' &&
  hdrGamuts.has(job.gamut) &&
  job.gamutOperation === 'keep';

const mapsJobToSdr = (job: RenditionProcessingJob, format: SdrFormat) =>
  writesHdrOutput(job, format) &&
  job.range === 'sdr' &&
  job.gamut === 'srgb' &&
  job.gamutOperation === 'convert';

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
  if (job.path !== 'hdr-resize' || job.input || !supportedAvif(job.sourceFacts)) return undefined;
  if (!keepsJobEncoding(job) || !keepsJobGeometry(job)) return undefined;
  const depth = job.depth;
  return depth.kind === 'single' ? hdrBits.find((bits) => bits === depth.bits) : undefined;
}

const sdrJobs = {
  avif: { format: 'avif', bits: sdrBits.avif, mimeType: sdrMimeTypes.avif },
  webp: { format: 'webp', bits: sdrBits.webp, mimeType: sdrMimeTypes.webp },
  jpg: { format: 'jpg', bits: sdrBits.jpg, mimeType: sdrMimeTypes.jpg },
  png: { format: 'png', bits: sdrBits.png, mimeType: sdrMimeTypes.png },
} as const;

/** The format, MIME type and coded depth of a job the HDR to SDR path runs, or nothing for any other
 * job. */
export function qualifiedHdrToSdrJob(
  job: RenditionProcessingJob
): (typeof sdrJobs)[SdrFormat] | undefined {
  if (job.path !== 'hdr-to-sdr' || job.input || !supportedAvif(job.sourceFacts)) return undefined;
  const format = sdrFormats.find((candidate) => mapsJobToSdr(job, candidate));
  if (!format || !keepsJobGeometry(job)) return undefined;
  const qualified = sdrJobs[format];
  return job.depth.kind === 'single' && job.depth.bits === qualified.bits ? qualified : undefined;
}
