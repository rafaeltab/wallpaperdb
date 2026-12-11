import type {
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  RenditionAlpha,
  RenditionAlphaOperation,
  RenditionColor,
  RenditionGamut,
  RenditionGamutOperation,
  RenditionMotion,
  RenditionPotentialInput,
  RenditionProcessingJob,
  RenditionQualification,
  RenditionQualificationInput,
  RenditionRequest,
  ResolvedRenditionGeometry,
  SourceDepth,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import {
  alphaFormats,
  alphaPreserved,
  animated,
  effectiveAlpha,
  effectivePreserveRefDepth,
  formatByMimeType,
  formatSupportsAlpha,
  isOpaqueColorTransparency,
  mimeTypeByFormat,
  requestedFormat,
  resizeFormats,
  type Format,
} from './proportional-geometry.js';
import {
  animationEncodable,
  animationWithinLimits,
  sourceAnimation,
  type Animation,
  type AnimationLimits,
} from './rendition-motion.js';

type OutputBits = 8 | 16;

/** Coded sample depths each output encoder writes on the qualified native path. */
const outputDepths: Readonly<Record<Format, readonly OutputBits[]>> = {
  jpg: [8],
  png: [8, 16],
  webp: [8],
  avif: [8],
  gif: [8],
};
const renditionFormats = Object.keys(outputDepths) as Format[];
const renditionGamuts: readonly RenditionGamut[] = ['srgb', 'p3', 'rec2020'];

interface ConversionSource {
  readonly format: Format;
  readonly gamut: RenditionGamut;
  readonly bits: OutputBits;
  readonly alpha: RenditionAlpha;
  readonly animation?: Animation;
}

function conversionBits(format: Format, depth: SourceDepth | null): OutputBits | undefined {
  if (depth?.kind !== 'single') return undefined;
  if (depth.bits === 8) return 8;
  return format === 'png' && depth.bits === 16 ? 16 : undefined;
}

/** Whether the native path decodes the Source: a static JPEG, PNG or WebP or an animated WebP
 * with complete timing. */
function decodableSource(facts: SourceFacts): Format | undefined {
  const format = formatByMimeType[facts.mimeType];
  if (!format || !resizeFormats.has(format)) return undefined;
  return !animated(facts) || sourceAnimation(facts) ? format : undefined;
}

/** A decodable SDR Source with complete facts. Alpha facts of an animation cover all frames. */
function conversionSource(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): ConversionSource | undefined {
  const format = decodableSource(facts);
  if (!format || supplementary?.range !== 'sdr' || !supplementary.gamut) return undefined;
  const bits = conversionBits(format, supplementary.depth);
  const alpha = effectiveAlpha(facts, supplementary);
  if (!bits || !alpha) return undefined;
  const animation = sourceAnimation(facts);
  return { format, gamut: supplementary.gamut, bits, alpha, ...(animation ? { animation } : {}) };
}

/** Animated output keeps every frame and its timing, so it needs an animated Source and an
 * encoder that writes its delays unchanged. Static output is the first fully composed frame. */
function motionEncodable(
  src: Pick<ConversionSource, 'animation'>,
  motion: RenditionMotion,
  format: Format
) {
  if (motion === 'static') return true;
  return src.animation !== undefined && animationEncodable(format, src.animation);
}

const srgbP3Conversion = (source: RenditionGamut, target: RenditionGamut) =>
  (source === 'srgb' && target === 'p3') || (source === 'p3' && target === 'srgb');

/** Same primaries keep the Source encoding. Conversion goes through an 8-bit sRGB working
 * space and is verified natively only between 8-bit sRGB and Display-P3. GIF carries no
 * profile. */
function gamutOperation(
  source: RenditionGamut,
  target: RenditionGamut,
  format: Format,
  bits: { readonly source: OutputBits; readonly output: OutputBits }
): RenditionGamutOperation | undefined {
  if (format === 'gif' && target !== 'srgb') return undefined;
  if (source === target) return 'keep';
  if (bits.source !== 8 || bits.output !== 8) return undefined;
  return srgbP3Conversion(source, target) ? 'convert' : undefined;
}

/** Omitted depth keeps 16-bit PNG precision and otherwise encodes 8 bits; explicit depth must be
 * one the output encoder writes, which may add precision without inventing detail. */
function outputBits(
  format: Format,
  sourceBits: OutputBits,
  depth: QualifiedRenditionTarget['depth']
): OutputBits | undefined {
  if (depth.kind === 'auto') return format === 'png' && sourceBits === 16 ? 16 : 8;
  const requested = depth.depth;
  if (requested.kind !== 'single') return undefined;
  return outputDepths[format].find((bits) => bits === requested.bits);
}

interface AlphaHandling {
  readonly operation: RenditionAlphaOperation;
  readonly alpha: RenditionAlpha;
}

const keep: RenditionAlphaOperation = { kind: 'keep' };

function coerceAlpha(format: Format, alpha: RenditionAlpha): AlphaHandling {
  if (alpha === 'opaque') return { operation: keep, alpha };
  if (format === 'jpg') return { operation: { kind: 'drop' }, alpha: 'opaque' };
  if (format === 'gif') return { operation: { kind: 'threshold' }, alpha: 'binary' };
  return { operation: keep, alpha };
}

function sourceAlphaHandling(
  format: Format,
  alpha: RenditionAlpha,
  transparency: QualifiedRenditionTarget['transparency']
): AlphaHandling | undefined {
  if (transparency.kind === 'coerce') return coerceAlpha(format, alpha);
  if (transparency.kind === 'background')
    return alpha === 'opaque'
      ? { operation: keep, alpha }
      : { operation: { kind: 'composite', color: transparency.color }, alpha: 'opaque' };
  return formatSupportsAlpha(format, alpha) ? { operation: keep, alpha } : undefined;
}

function paddedAlpha(
  alpha: RenditionAlpha,
  format: Format,
  target: QualifiedRenditionTarget
): RenditionAlpha | undefined {
  if (target.framing !== 'contain') return alpha;
  if (target.padding === undefined) return undefined;
  if (target.padding !== 'transparent') return alpha;
  if (!alphaFormats.has(format)) return undefined;
  return alpha === 'fractional' && format !== 'gif' ? 'fractional' : 'binary';
}

const transferIndependentColors = new Set(['#000000', '#ffffff', 'transparent']);
const srgbTransferGamuts = new Set<RenditionGamut>(['srgb', 'p3']);

/** Chromatic sRGB colors are only encoded where the output transfer is known to be the sRGB
 * curve; black, white and transparent are transfer-independent. */
function colorEncodable(color: RenditionColor | 'transparent', gamut: RenditionGamut | null) {
  return transferIndependentColors.has(color) || (gamut !== null && srgbTransferGamuts.has(gamut));
}

/** Only padding a contain canvas actually draws is encoded; unused padding never forces a
 * re-encode. */
function paddingEncodable(
  framing: ResolvedRenditionGeometry['framing'],
  padding: RenditionRequest['padding'],
  gamut: RenditionGamut | null
) {
  return framing !== 'contain' || padding === undefined || colorEncodable(padding, gamut);
}

function compositeEncodable(operation: RenditionAlphaOperation, gamut: RenditionGamut) {
  return operation.kind !== 'composite' || colorEncodable(operation.color, gamut);
}

function finalAlphaOperation(
  format: Format,
  alpha: RenditionAlpha,
  operation: RenditionAlphaOperation
): RenditionAlphaOperation {
  return format === 'gif' && alpha !== 'opaque' && operation.kind === 'keep'
    ? { kind: 'threshold' }
    : operation;
}

function qualifiedPath(
  src: ConversionSource,
  target: QualifiedRenditionTarget,
  bits: OutputBits,
  gamutOp: RenditionGamutOperation,
  alpha: RenditionAlpha,
  alphaOperation: RenditionAlphaOperation
): QualifiedRenditionPath {
  const changed =
    target.format !== src.format ||
    target.motion !== (src.animation ? 'animated' : 'static') ||
    gamutOp === 'convert' ||
    bits !== src.bits ||
    alphaOperation.kind !== 'keep';
  return {
    path: changed ? 'convert' : 'sdr-resize',
    format: target.format,
    mimeType: mimeTypeByFormat[target.format],
    motion: target.motion,
    range: 'sdr',
    gamut: target.gamut,
    depth: { kind: 'single', bits },
    alpha,
    gamutOperation: gamutOp,
    alphaOperation,
  };
}

/** The output alpha after padding, when the padding and composite colors are encodable. */
function encodableAlpha(handled: AlphaHandling, target: QualifiedRenditionTarget) {
  const alpha = paddedAlpha(handled.alpha, target.format, target);
  if (!alpha || !paddingEncodable(target.framing, target.padding, target.gamut)) return undefined;
  return compositeEncodable(handled.operation, target.gamut) ? alpha : undefined;
}

function qualifySdrConversion({
  source,
  supplementary,
  target,
}: RenditionQualificationInput): QualifiedRenditionPath | undefined {
  const src = conversionSource(source.facts, supplementary);
  if (!src || target.range !== 'sdr' || !motionEncodable(src, target.motion, target.format))
    return undefined;
  const bits = outputBits(target.format, src.bits, target.depth);
  if (!bits) return undefined;
  const gamutOp = gamutOperation(src.gamut, target.gamut, target.format, {
    source: src.bits,
    output: bits,
  });
  const handled = sourceAlphaHandling(target.format, src.alpha, target.transparency);
  if (!gamutOp || !handled) return undefined;
  const alpha = encodableAlpha(handled, target);
  if (!alpha) return undefined;
  const path = qualifiedPath(
    src,
    target,
    bits,
    gamutOp,
    alpha,
    finalAlphaOperation(target.format, alpha, handled.operation)
  );
  // Exact geometry without any conversion is the Source itself, never a pointless re-encode.
  return target.exactGeometry && path.path === 'sdr-resize' ? undefined : path;
}

function potentialTargetGamut(
  request: RenditionRequest,
  sourceSup: SupplementaryFacts | null,
  refSup: SupplementaryFacts | null
): RenditionGamut | null {
  if (request.gamut === 'inherit') return sourceSup?.gamut ?? null;
  if (request.gamut === 'preserve') return refSup?.gamut ?? null;
  return request.gamut;
}

function mayQualifyGamut(
  request: RenditionRequest,
  formats: { readonly source: Format; readonly output: Format },
  target: RenditionGamut | null,
  sourceSup: SupplementaryFacts | null
) {
  if (target === null) return true;
  if (formats.output === 'gif' && target !== 'srgb') return false;
  const sourceBits = conversionBits(formats.source, sourceSup?.depth ?? null);
  const sourceGamut = sourceSup?.gamut;
  if (!sourceGamut || !sourceBits) return true;
  return outputDepths[formats.output].some(
    (bits) =>
      (typeof request.depth !== 'number' || request.depth === bits) &&
      gamutOperation(sourceGamut, target, formats.output, {
        source: sourceBits,
        output: bits,
      }) !== undefined
  );
}

function potentialExactDepth(
  request: RenditionRequest,
  sourceSup: SupplementaryFacts | null,
  refSup: SupplementaryFacts | null
): SourceDepth | null {
  if (typeof request.depth === 'number') return { kind: 'single', bits: request.depth };
  if (request.depth === 'preserve' && refSup?.depth)
    return effectivePreserveRefDepth(request, refSup.depth);
  if (request.depth === 'inherit' && sourceSup?.depth) return sourceSup.depth;
  return null;
}

function mayQualifyDepth(
  request: RenditionRequest,
  output: Format,
  sourceSup: SupplementaryFacts | null,
  refSup: SupplementaryFacts | null
) {
  const depth = potentialExactDepth(request, sourceSup, refSup);
  if (!depth) return true;
  return depth.kind === 'single' && outputDepths[output].some((bits) => bits === depth.bits);
}

function mayQualifyTransparency(
  input: RenditionPotentialInput,
  sourceFormat: Format,
  output: Format
) {
  const { request, source, reference, sourceSup, refSup } = input;
  if (request.padding === 'transparent' && !alphaFormats.has(output)) return false;
  if (isOpaqueColorTransparency(request.transparency)) return alphaFormats.has(sourceFormat);
  if (request.transparency === 'coerce') return true;
  const srcAlpha = effectiveAlpha(source.facts, sourceSup);
  if (srcAlpha && !formatSupportsAlpha(output, srcAlpha)) return false;
  if (request.transparency !== 'preserve') return true;
  const refAlpha = effectiveAlpha(reference.facts, refSup);
  return !srcAlpha || !refAlpha || alphaPreserved(srcAlpha, refAlpha);
}

function mayQualifyColors(input: RenditionPotentialInput, gamut: RenditionGamut | null) {
  const { request, source, target, sourceSup } = input;
  if (gamut === null) return true;
  if (!paddingEncodable(target.framing, request.padding, gamut)) return false;
  if (!isOpaqueColorTransparency(request.transparency)) return true;
  // An opaque Source needs no composite, so its background color is never encoded.
  const alpha = effectiveAlpha(source.facts, sourceSup);
  return alpha === null || alpha === 'opaque' || colorEncodable(request.transparency, gamut);
}

function potentialMotion({ request, source, reference }: RenditionPotentialInput): RenditionMotion {
  if (request.motion === 'static' || request.motion === 'animated') return request.motion;
  const facts = request.motion === 'inherit' ? source.facts : reference.facts;
  return animated(facts) ? 'animated' : 'static';
}

function mayQualifySelectors(input: RenditionPotentialInput, output: Format) {
  const { request, refSup, source } = input;
  if (request.range === 'hdr' || (request.range === 'preserve' && refSup?.range === 'hdr'))
    return false;
  const animation = sourceAnimation(source.facts);
  return motionEncodable(animation ? { animation } : {}, potentialMotion(input), output);
}

function mayQualifySdrConversion(input: RenditionPotentialInput): boolean {
  const { source, request, reference, sourceSup, refSup } = input;
  const format = decodableSource(source.facts);
  if (!format) return false;
  if (sourceSup && !conversionSource(source.facts, sourceSup)) return false;
  const output = requestedFormat(request, format, reference.facts);
  if (!output || !mayQualifySelectors(input, output)) return false;
  const gamut = potentialTargetGamut(request, sourceSup, refSup);
  return (
    mayQualifyGamut(request, { source: format, output }, gamut, sourceSup) &&
    mayQualifyDepth(request, output, sourceSup, refSup) &&
    mayQualifyTransparency(input, format, output) &&
    mayQualifyColors(input, gamut)
  );
}

/** Built-in qualification of the native SDR conversion path: static JPEG, PNG and WebP Sources
 * and animated WebP Sources to any of the five output formats with qualified gamut, depth and
 * transparency handling. Animations keep their frames and timing in WebP and GIF or yield their
 * first fully composed frame. */
export const defaultRenditionQualification: RenditionQualification = {
  qualify: qualifySdrConversion,
  mayQualify: mayQualifySdrConversion,
};

/** One jointly qualified output combination of a Source, as published in capabilities. */
export interface QualifiedOutput {
  readonly format: Format;
  readonly motion: RenditionMotion;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
}

const transparencyModes = (
  alpha: RenditionAlpha
): readonly QualifiedRenditionTarget['transparency'][] => [
  { kind: 'preserve-alpha', alpha },
  { kind: 'coerce' },
  { kind: 'background', color: '#000000' },
];

function outputsForFormat(
  src: ConversionSource,
  format: Format,
  motion: RenditionMotion
): QualifiedOutput[] {
  const outputs: QualifiedOutput[] = [];
  if (!motionEncodable(src, motion, format)) return outputs;
  for (const gamut of renditionGamuts)
    for (const bits of outputDepths[format]) {
      if (!gamutOperation(src.gamut, gamut, format, { source: src.bits, output: bits })) continue;
      for (const transparency of transparencyModes(src.alpha)) {
        if (transparency.kind === 'background' && !alphaFormats.has(src.format)) continue;
        const handled = sourceAlphaHandling(format, src.alpha, transparency);
        if (handled)
          outputs.push({
            format,
            motion,
            gamut,
            depth: { kind: 'single', bits },
            alpha: handled.alpha,
          });
      }
    }
  return outputs;
}

/** Every distinct output combination the native path qualifies for this Source at its full
 * frame; unknown or unsupported Sources have none. Animated output also needs the Source within
 * the animation limits. */
export function qualifiedOutputs(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null,
  limits: AnimationLimits
): readonly QualifiedOutput[] {
  const src = conversionSource(facts, supplementary);
  if (!src) return [];
  const unique = new Map<string, QualifiedOutput>();
  const motions: readonly RenditionMotion[] =
    src.animation && animationWithinLimits(facts, limits) ? ['static', 'animated'] : ['static'];
  for (const motion of motions)
    for (const format of renditionFormats)
      for (const output of outputsForFormat(src, format, motion))
        unique.set(JSON.stringify(output), output);
  return [...unique.values()];
}

/** Compositing leaves the Source opaque; only transparent padding may add binary alpha. */
const validCompositeJob = (job: RenditionProcessingJob, color: string) =>
  /^#[0-9a-f]{6}$/.test(color) &&
  (job.alpha === 'opaque' || (job.alpha === 'binary' && job.padding === 'transparent'));

function validJobAlphaOperation(job: RenditionProcessingJob) {
  const operation = job.alphaOperation;
  if (operation.kind === 'drop') return job.format === 'jpg' && job.alpha === 'opaque';
  if (operation.kind === 'threshold') return job.format === 'gif' && job.alpha !== 'fractional';
  if (operation.kind === 'composite') return validCompositeJob(job, operation.color);
  return job.format !== 'gif' || job.alpha === 'opaque';
}

function validContainContent(cw: number, ch: number, width: number, height: number) {
  return cw >= 1 && ch >= 1 && cw <= width && ch <= height && (cw < width || ch < height);
}

function validContainJob(job: RenditionProcessingJob) {
  if (job.padding === undefined) return false;
  if (job.padding === 'transparent' && !alphaFormats.has(job.format)) return false;
  return validContainContent(job.contentWidth, job.contentHeight, job.width, job.height);
}

function validJobFraming(job: RenditionProcessingJob) {
  if (job.width > job.sourceFacts.width || job.height > job.sourceFacts.height) return false;
  if (job.framing === 'contain') return validContainJob(job);
  return (
    job.padding === undefined && job.contentWidth === job.width && job.contentHeight === job.height
  );
}

/** The ICC conversion is only faithful from and to 8-bit samples; the worker rejects 16-bit
 * Sources it finds. */
function validJobColor(job: RenditionProcessingJob) {
  const eightBit = job.depth.kind === 'single' && job.depth.bits === 8;
  if (job.gamutOperation === 'convert' && (!srgbTransferGamuts.has(job.gamut) || !eightBit))
    return false;
  return job.format !== 'gif' || job.gamut === 'srgb';
}

function validJobKind(job: RenditionProcessingJob) {
  if (job.path !== 'sdr-resize' && job.path !== 'convert') return false;
  if (job.range !== 'sdr' || !decodableSource(job.sourceFacts)) return false;
  const animation = sourceAnimation(job.sourceFacts);
  return motionEncodable(animation ? { animation } : {}, job.motion, job.format);
}

/** Single owner of the job-level checks for native SDR conversion; returns the coded
 * output depth the encoder writes. Source gamut is not part of the job, so the worker checks
 * Source samples it cannot convert. */
export function qualifiedJobDepthBits(job: RenditionProcessingJob): OutputBits | undefined {
  if (!validJobKind(job)) return undefined;
  if (!validJobFraming(job) || !validJobColor(job) || !validJobAlphaOperation(job))
    return undefined;
  if (job.depth.kind !== 'single' || !formatSupportsAlpha(job.format, job.alpha)) return undefined;
  const bits = job.depth.bits;
  return outputDepths[job.format].find((supported) => supported === bits);
}
