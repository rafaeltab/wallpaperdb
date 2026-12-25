import type {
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
import {
  type AnimationLimits,
  animationWithinLimits,
  motionOf,
  requestedMotion,
} from './rendition-motion.js';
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

type SdrFormat = 'avif' | 'webp';
/** The coded depth of each SDR output format. With the sRGB transfer, near-black tones measured
 * outside the tone policy at 8 and 10 bits, so AVIF is written at 12. WebP has 8 bits only and
 * is written with a 2.2 power transfer, which its ICC profile declares. */
const sdrBits = { avif: 12, webp: 8 } as const satisfies Record<SdrFormat, HdrBits>;
const sdrMimeTypes = { avif: 'image/avif', webp: 'image/webp' } as const;

function sdrDepth(target: QualifiedRenditionTarget, format: SdrFormat): HdrBits | undefined {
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

const mayQualifyHdrToSdr = (format: SdrFormat) => (input: RenditionPotentialInput) =>
  mayRunHdrAvif(input, format) &&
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
    if (!src) return [];
    return offeredMotions(facts, src, limits).map((motion) => ({
      ...sdrOutput(format, src.alpha, motion),
      fits: hdrFits,
    }));
  },
});

function hdrAvifOutputs(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null,
  limits: AnimationLimits
): readonly QualifiedOutput[] {
  const src = hdrAvifSource(facts, supplementary);
  if (!src) return [];
  return offeredMotions(facts, src, limits).map((motion) => ({
    format: 'avif',
    motion,
    range: 'hdr',
    gamut: src.gamut,
    depth: { kind: 'single', bits: src.bits },
    alpha: src.alpha,
    fits: hdrFits,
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
    ? combinedQualification(
        defaultRenditionQualification,
        gainMapBaseQualification,
        hdrAvifQualification,
        hdrToSdrAvifQualification,
        hdrToSdrWebpQualification
      )
    : combinedQualification(defaultRenditionQualification, gainMapBaseQualification);

const jobMotionAllowed = (job: RenditionProcessingJob) =>
  job.motion === 'static' || (job.motion === 'animated' && animatedAvif(job.sourceFacts));

const writesHdrOutput = (job: RenditionProcessingJob, format: SdrFormat) =>
  job.format === format &&
  jobMotionAllowed(job) &&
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

/** The format and coded depth of a job the HDR to SDR path runs, or nothing for any other
 * job. */
export function qualifiedHdrToSdrJob(
  job: RenditionProcessingJob
): { readonly format: SdrFormat; readonly bits: HdrBits } | undefined {
  if (job.path !== 'hdr-to-sdr' || job.input || !supportedAvif(job.sourceFacts)) return undefined;
  const format = (['avif', 'webp'] as const).find((candidate) => mapsJobToSdr(job, candidate));
  if (!format || !keepsJobGeometry(job)) return undefined;
  const bits = sdrBits[format];
  return job.depth.kind === 'single' && job.depth.bits === bits ? { format, bits } : undefined;
}
