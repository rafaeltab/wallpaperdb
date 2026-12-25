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
import { gainMapBaseQualification } from './gain-map-qualification.js';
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

const sdrOutput = (format: SdrFormat, alpha: RenditionAlpha) =>
  ({
    format,
    motion: 'static',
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
    if (!src || !hdrFramings.has(target.framing)) return undefined;
    if (target.format !== format || target.motion !== 'static') return undefined;
    if (target.range !== 'sdr' || target.gamut !== 'srgb' || !keepsAlpha(target)) return undefined;
    if (!sdrDepth(target, format)) return undefined;
    return {
      path: 'hdr-to-sdr',
      mimeType: sdrMimeTypes[format],
      ...sdrOutput(format, src.alpha),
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

function mayKeepEncoding({ request, reference }: RenditionPotentialInput, format: SdrFormat) {
  if (requestedFormat(request, 'avif', reference.facts) !== format) return false;
  if (requestedMotion(request.motion, 'static', motionOf(reference.facts)) !== 'static')
    return false;
  return keptTransparency.has(request.transparency);
}

/** Whether the Source, geometry and container could suit either HDR path. Exact geometry is
 * resolved as the whole proportional frame. */
function mayRunHdrAvif(input: RenditionPotentialInput, format: SdrFormat = 'avif'): boolean {
  const { source, sourceSup, target } = input;
  if (!staticAvif(source.facts)) return false;
  if (sourceSup && !hdrAvifSource(source.facts, sourceSup)) return false;
  if (target.framing !== 'exact' && !hdrFramings.has(target.framing)) return false;
  return mayKeepEncoding(input, format);
}

/** Exact geometry with the same encoding is the Source itself. */
const mayQualifyHdrAvif = (input: RenditionPotentialInput) =>
  !input.target.exact &&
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

const hdrToSdrQualification = (format: SdrFormat): RenditionQualification => ({
  qualify: qualifyHdrToSdr(format),
  mayQualify: mayQualifyHdrToSdr(format),
  outputs: (facts, supplementary) => {
    const src = hdrAvifSource(facts, supplementary);
    return src ? [sdrOutput(format, src.alpha)] : [];
  },
});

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

/** Qualification of the native HDR to SDR path: a static PQ or HLG AVIF Source tone mapped into
 * a 12-bit sRGB AVIF with the same alpha, at the same geometry the same-transfer path offers. */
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

const writesStatic = (job: RenditionProcessingJob, format: SdrFormat) =>
  job.format === format &&
  job.motion === 'static' &&
  job.alphaOperation.kind === 'keep' &&
  !job.storedProfile;

const keepsJobEncoding = (job: RenditionProcessingJob) =>
  writesStatic(job, 'avif') &&
  job.range === 'hdr' &&
  hdrGamuts.has(job.gamut) &&
  job.gamutOperation === 'keep';

const mapsJobToSdr = (job: RenditionProcessingJob, format: SdrFormat) =>
  writesStatic(job, format) &&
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
  if (job.path !== 'hdr-resize' || job.input || !staticAvif(job.sourceFacts)) return undefined;
  if (!keepsJobEncoding(job) || !keepsJobGeometry(job)) return undefined;
  const depth = job.depth;
  return depth.kind === 'single' ? hdrBits.find((bits) => bits === depth.bits) : undefined;
}

/** The format and coded depth of a job the HDR to SDR path runs, or nothing for any other
 * job. */
export function qualifiedHdrToSdrJob(
  job: RenditionProcessingJob
): { readonly format: SdrFormat; readonly bits: HdrBits } | undefined {
  if (job.path !== 'hdr-to-sdr' || job.input || !staticAvif(job.sourceFacts)) return undefined;
  const format = (['avif', 'webp'] as const).find((candidate) => mapsJobToSdr(job, candidate));
  if (!format || !keepsJobGeometry(job)) return undefined;
  const bits = sdrBits[format];
  return job.depth.kind === 'single' && job.depth.bits === bits ? { format, bits } : undefined;
}
