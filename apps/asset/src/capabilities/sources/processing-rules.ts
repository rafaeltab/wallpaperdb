import type {
  AnimationLimits,
  ConfiguredAnimationLimits,
  QualifiedRenditionTarget,
  RenditionPotentialInput,
  RenditionProcessingJob,
} from './contract.js';
import { motionOf, requestedMotion } from './rendition-motion.js';

/** Geometry resampled in linear light or from the authored base; contain padding is not drawn. */
export const wholeFrameFramings: ReadonlySet<QualifiedRenditionTarget['framing']> = new Set([
  'proportional',
  'cover',
  'fill',
]);
export const wholeFrameFits = ['inside', 'cover', 'fill'] as const;
export const keptTransparency: ReadonlySet<RenditionPotentialInput['request']['transparency']> =
  new Set(['inherit', 'coerce', 'preserve']);

/** The largest Source the HDR tools decode. A decoded 16-bit picture takes eight bytes per
 * pixel of scratch space and more in memory, so this bounds both until they are measured. */
export const maxHdrSourcePixels = 16777216;

/** The largest gain-map JPEG that is cropped, which admits the 24 and 48 megapixel photos that
 * phones store. Its samples stay at 8 bits and are resampled row by row, without the HDR tools. */
export const maxGainMapJpegPixels = 50000000;
export const isGainMapJpeg = ({ model }: { readonly model: string }) =>
  /^gain-map-.+-jpeg$/.test(model);

export const exceedsCropPixels = (facts: {
  readonly model: string;
  readonly width: number;
  readonly height: number;
}) =>
  facts.width * facts.height > (isGainMapJpeg(facts) ? maxGainMapJpegPixels : maxHdrSourcePixels);

interface HdrAnimationBudget {
  readonly maxStagedBytes: number;
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly outputSize: number;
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

export function hdrCropAnimationLimits(limits?: ConfiguredAnimationLimits): AnimationLimits {
  const ceiling = limits?.hdrAnimation ?? defaultHdrAnimationCeiling;
  if (!limits) return ceiling;
  return {
    maxAnimationFrames: Math.min(limits.maxAnimationFrames, ceiling.maxAnimationFrames),
    maxAnimationPixels: Math.min(limits.maxAnimationPixels, ceiling.maxAnimationPixels),
  };
}

export function effectiveHdrLimits(
  configured: ConfiguredAnimationLimits | undefined,
  requested: ConfiguredAnimationLimits
): AnimationLimits {
  const bound = hdrCropAnimationLimits(configured);
  const call = hdrCropAnimationLimits(requested);
  return {
    maxAnimationFrames: Math.min(bound.maxAnimationFrames, call.maxAnimationFrames),
    maxAnimationPixels: Math.min(bound.maxAnimationPixels, call.maxAnimationPixels),
  };
}

export const requestedGamut = ({ request, sourceSup, refSup }: RenditionPotentialInput) =>
  request.gamut === 'inherit'
    ? (sourceSup?.gamut ?? null)
    : request.gamut === 'preserve'
      ? (refSup?.gamut ?? null)
      : request.gamut;

export const pendingMotion = ({ request, source, reference }: RenditionPotentialInput) =>
  requestedMotion(request.motion, motionOf(source.facts), motionOf(reference.facts));

export const writesBits = (target: QualifiedRenditionTarget, bits: number) =>
  target.depth.kind === 'auto' ||
  (target.depth.depth.kind === 'single' && target.depth.depth.bits === bits);

export const keepsAlpha = (target: QualifiedRenditionTarget) =>
  target.transparency.kind !== 'background';

export const wholeFrameJob = (job: RenditionProcessingJob) =>
  wholeFrameFramings.has(job.framing) &&
  job.padding === undefined &&
  job.contentWidth === job.width &&
  job.contentHeight === job.height &&
  job.width <= job.sourceFacts.width &&
  job.height <= job.sourceFacts.height;

export const mayMapToSdr = ({ request, refSup }: RenditionPotentialInput) =>
  request.range === 'sdr' || (request.range === 'preserve' && refSup?.range !== 'hdr');
