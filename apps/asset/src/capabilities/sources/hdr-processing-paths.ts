import type {
  AnimationLimits,
  ConfiguredAnimationLimits,
  HdrJobOutput,
  ProcessingSupport,
  QualifiedJobTarget,
  QualifiedOutput,
  QualifiedRenditionPath,
  RenditionAlpha,
  RenditionGamut,
  RenditionMotion,
  RenditionPotentialInput,
  RenditionProcessingJob,
  RenditionQualificationInput,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import {
  effectiveHdrLimits,
  hdrCropAnimationLimits,
  keepsAlpha,
  keptTransparency,
  maxHdrSourcePixels,
  mayMapToSdr,
  pendingMotion,
  requestedGamut,
  wholeFrameFits,
  wholeFrameFramings,
  wholeFrameJob,
  writesBits,
} from './processing-rules.js';
import { animated, effectiveAlpha, requestedFormat } from './proportional-geometry.js';
import { animationWithinLimits } from './rendition-motion.js';

type HdrBits = 8 | 10 | 12;
const hdrBits: readonly HdrBits[] = [8, 10, 12];
const hdrGamuts: ReadonlySet<RenditionGamut> = new Set(['p3', 'rec2020']);

interface HdrAvifSource {
  readonly gamut: RenditionGamut;
  readonly bits: HdrBits;
  readonly alpha: RenditionAlpha;
  readonly animated: boolean;
}

interface HdrToSdrSpec {
  readonly format: 'avif' | 'webp' | 'jpg' | 'png';
  readonly mimeType: 'image/avif' | 'image/webp' | 'image/jpeg' | 'image/png';
  readonly bits: 8 | 12 | 16;
  readonly animated: boolean;
  readonly alpha: boolean;
  readonly jobOutput: HdrJobOutput;
}

/** Coded depth of each HDR-to-SDR output format: sRGB transfer needs 12-bit AVIF or 16-bit PNG
 * to hold near-black tones within policy; 8-bit WebP and JPEG use a 2.2 power transfer ICC. */
const hdrToSdrSpecs: readonly HdrToSdrSpec[] = [
  {
    format: 'avif',
    mimeType: 'image/avif',
    bits: 12,
    animated: true,
    alpha: true,
    jobOutput: { format: 'avif', bits: 12, toSdr: true },
  },
  {
    format: 'webp',
    mimeType: 'image/webp',
    bits: 8,
    animated: true,
    alpha: true,
    jobOutput: { format: 'webp', bits: 8, mimeType: 'image/webp' },
  },
  {
    format: 'jpg',
    mimeType: 'image/jpeg',
    bits: 8,
    animated: false,
    alpha: false,
    jobOutput: { format: 'jpg', bits: 8, mimeType: 'image/jpeg' },
  },
  {
    format: 'png',
    mimeType: 'image/png',
    bits: 16,
    animated: false,
    alpha: true,
    jobOutput: { format: 'png', bits: 16, mimeType: 'image/png' },
  },
];
const hdrToSdrByFormat: Readonly<Record<string, HdrToSdrSpec | undefined>> = Object.fromEntries(
  hdrToSdrSpecs.map((spec) => [spec.format, spec])
);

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

const offeredMotions = (
  facts: SourceFacts,
  src: HdrAvifSource,
  limits: AnimationLimits
): readonly RenditionMotion[] =>
  src.animated && animationWithinLimits(facts, limits) ? ['static', 'animated'] : ['static'];

const hdrMotionAllowed = (
  facts: SourceFacts,
  allowsAnimation: boolean,
  motion: RenditionMotion,
  limits: AnimationLimits
) =>
  motion === 'static' ||
  (allowsAnimation && animatedAvif(facts) && animationWithinLimits(facts, limits));

function mayRunHdrAvif(
  input: RenditionPotentialInput,
  expectedFormat: HdrToSdrSpec['format'],
  allowsAnimation: boolean,
  limits: AnimationLimits
) {
  const { source, sourceSup, request, reference, target } = input;
  if (!supportedAvif(source.facts)) return false;
  if (sourceSup && !hdrAvifSource(source.facts, sourceSup)) return false;
  if (target.framing !== 'exact' && !wholeFrameFramings.has(target.framing)) return false;
  if (requestedFormat(request, 'avif', reference.facts) !== expectedFormat) return false;
  if (!hdrMotionAllowed(source.facts, allowsAnimation, pendingMotion(input), limits)) return false;
  return keptTransparency.has(request.transparency);
}

const mayKeepHdrRange = ({ request, sourceSup, refSup }: RenditionPotentialInput) =>
  (!sourceSup || sourceSup.range === 'hdr') &&
  request.range !== 'sdr' &&
  (request.range !== 'preserve' || refSup?.range !== 'sdr');

const mayKeepHdrGamut = (input: RenditionPotentialInput) => {
  const gamut = requestedGamut(input);
  if (!gamut) return true;
  const sourceGamut = input.sourceSup?.gamut ?? gamut;
  return hdrGamuts.has(gamut) && gamut === sourceGamut;
};

const mayKeepHdrDepth = ({ request, sourceSup }: RenditionPotentialInput) => {
  const sourceDepth = sourceSup?.depth;
  if (typeof request.depth !== 'number' || !sourceDepth) return true;
  return sourceDepth.kind === 'single' && sourceDepth.bits === request.depth;
};

const mayMapHdrToSdrColor = (input: RenditionPotentialInput, spec: HdrToSdrSpec) => {
  // Alpha that is not known yet may still turn out to suit the format.
  const alpha = input.sourceSup ? effectiveAlpha(input.source.facts, input.sourceSup) : null;
  if (alpha && !spec.alpha && alpha !== 'opaque') return false;
  const gamut = requestedGamut(input);
  return (
    mayMapToSdr(input) &&
    (!gamut || gamut === 'srgb') &&
    (typeof input.request.depth !== 'number' || input.request.depth === spec.bits)
  );
};

const validHdrJobBase = (job: RenditionProcessingJob, path: 'hdr-resize' | 'hdr-to-sdr') =>
  job.path === path &&
  !job.input &&
  !job.storedProfile &&
  supportedAvif(job.sourceFacts) &&
  wholeFrameJob(job) &&
  job.alphaOperation.kind === 'keep';

const validHdrResizeEncoding = (job: RenditionProcessingJob, hdrLimits: AnimationLimits) =>
  job.format === 'avif' &&
  job.range === 'hdr' &&
  hdrGamuts.has(job.gamut) &&
  job.gamutOperation === 'keep' &&
  hdrMotionAllowed(job.sourceFacts, true, job.motion, hdrLimits);

const validHdrToSdrSpecJob = (
  job: RenditionProcessingJob,
  spec: HdrToSdrSpec,
  hdrLimits: AnimationLimits
) =>
  (spec.alpha || job.alpha === 'opaque') &&
  hdrMotionAllowed(job.sourceFacts, spec.animated, job.motion, hdrLimits) &&
  job.depth.kind === 'single' &&
  job.depth.bits === spec.bits;

export function hdrAvifPaths(
  configuredLimits?: ConfiguredAnimationLimits
): readonly ProcessingSupport[] {
  const hdrLimits = hdrCropAnimationLimits(configuredLimits);

  const hdrResizePath: ProcessingSupport = {
    qualify: ({ source, supplementary, target }: RenditionQualificationInput) => {
      const src = hdrAvifSource(source.facts, supplementary);
      if (
        !src ||
        !wholeFrameFramings.has(target.framing) ||
        !hdrMotionAllowed(source.facts, true, target.motion, hdrLimits)
      )
        return undefined;
      // Static extraction from an animated Source changes motion even at the Source's exact size.
      if (target.exactGeometry && !(src.animated && target.motion === 'static')) return undefined;
      if (
        target.format !== 'avif' ||
        target.range !== 'hdr' ||
        target.gamut !== src.gamut ||
        !writesBits(target, src.bits) ||
        !keepsAlpha(target)
      )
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
    },
    mayQualify: (input) =>
      (!input.target.exact ||
        (animatedAvif(input.source.facts) && pendingMotion(input) === 'static')) &&
      mayRunHdrAvif(input, 'avif', true, hdrLimits) &&
      mayKeepHdrRange(input) &&
      mayKeepHdrGamut(input) &&
      mayKeepHdrDepth(input),
    outputs: (facts, supplementary, callLimits) => {
      const src = hdrAvifSource(facts, supplementary);
      if (!src) return [];
      const animationLimits = effectiveHdrLimits(configuredLimits, callLimits);
      return offeredMotions(facts, src, animationLimits).map((motion) => ({
        format: 'avif',
        motion,
        range: 'hdr',
        gamut: src.gamut,
        depth: { kind: 'single', bits: src.bits },
        alpha: src.alpha,
        fits: wholeFrameFits,
        ...(motion === 'animated' ? { animationLimits } : {}),
      }));
    },
    classifyJob: (job): QualifiedJobTarget | undefined => {
      if (!validHdrJobBase(job, 'hdr-resize') || !validHdrResizeEncoding(job, hdrLimits))
        return undefined;
      const { depth } = job;
      const bits =
        depth.kind === 'single' ? hdrBits.find((supported) => supported === depth.bits) : undefined;
      return bits
        ? { kind: 'hdr-avif', output: { format: 'avif', bits, toSdr: false } }
        : undefined;
    },
  };

  const hdrToSdrPath: ProcessingSupport = {
    qualify: ({ source, supplementary, target }): QualifiedRenditionPath | undefined => {
      const spec = hdrToSdrByFormat[target.format];
      const src = hdrAvifSource(source.facts, supplementary);
      // Tone mapping changes the picture at any size, so the Source's own geometry runs too.
      if (
        !spec ||
        !src ||
        !wholeFrameFramings.has(target.framing) ||
        !hdrMotionAllowed(source.facts, spec.animated, target.motion, hdrLimits) ||
        target.range !== 'sdr' ||
        target.gamut !== 'srgb' ||
        (!spec.alpha && src.alpha !== 'opaque') ||
        !keepsAlpha(target) ||
        !writesBits(target, spec.bits)
      )
        return undefined;
      return {
        path: 'hdr-to-sdr',
        format: spec.format,
        mimeType: spec.mimeType,
        motion: target.motion,
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: spec.bits },
        alpha: src.alpha,
        gamutOperation: 'convert',
        alphaOperation: { kind: 'keep' },
      };
    },
    mayQualify: (input) => {
      const format = requestedFormat(input.request, 'avif', input.reference.facts);
      const spec = format ? hdrToSdrByFormat[format] : undefined;
      return (
        spec !== undefined &&
        mayRunHdrAvif(input, spec.format, spec.animated, hdrLimits) &&
        mayMapHdrToSdrColor(input, spec)
      );
    },
    outputs: (facts, supplementary, callLimits) => {
      const src = hdrAvifSource(facts, supplementary);
      if (!src) return [];
      const animationLimits = effectiveHdrLimits(configuredLimits, callLimits);
      const motions = offeredMotions(facts, src, animationLimits);
      const declared: QualifiedOutput[] = [];
      for (const spec of hdrToSdrSpecs) {
        if (!spec.alpha && src.alpha !== 'opaque') continue;
        for (const motion of motions) {
          if (motion === 'animated' && !spec.animated) continue;
          declared.push({
            format: spec.format,
            motion,
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: spec.bits },
            alpha: src.alpha,
            fits: wholeFrameFits,
            ...(motion === 'animated' ? { animationLimits } : {}),
          });
        }
      }
      return declared;
    },
    classifyJob: (job): QualifiedJobTarget | undefined => {
      if (
        !validHdrJobBase(job, 'hdr-to-sdr') ||
        job.range !== 'sdr' ||
        job.gamut !== 'srgb' ||
        job.gamutOperation !== 'convert'
      )
        return undefined;
      const spec = hdrToSdrByFormat[job.format];
      return spec && validHdrToSdrSpecJob(job, spec, hdrLimits)
        ? { kind: 'hdr-avif', output: spec.jobOutput }
        : undefined;
    },
  };

  return [hdrResizePath, hdrToSdrPath];
}
