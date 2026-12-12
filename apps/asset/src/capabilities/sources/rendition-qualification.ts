import type {
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  RenditionAlpha,
  RenditionGamut,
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
  exactFormatAllowsDepth,
  formatByMimeType,
  isOpaqueColorTransparency,
  requestedFormat,
  resizeFormats,
  sameDepth,
  type Format,
} from './proportional-geometry.js';

function resizeDepthForFormat(format: Format, depth: SourceDepth | null): 8 | 16 | undefined {
  if (depth?.kind !== 'single') return undefined;
  if (depth.bits === 8) return 8;
  return format === 'png' && depth.bits === 16 ? 16 : undefined;
}

function hasCompleteSdrFacts(facts: SourceFacts, supplementary: SupplementaryFacts | null) {
  return (
    supplementary?.range === 'sdr' &&
    supplementary.gamut !== null &&
    effectiveAlpha(facts, supplementary) !== null
  );
}

/** Single owner of static same-format SDR resize qualification shared with capabilities. */
export function qualifiedResizeDepthBits(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): 8 | 16 | undefined {
  const format = formatByMimeType[facts.mimeType];
  if (!format || !resizeFormats.has(format) || animated(facts)) return undefined;
  if (!hasCompleteSdrFacts(facts, supplementary)) return undefined;
  return resizeDepthForFormat(format, supplementary?.depth ?? null);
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

/** Single owner of native static same-format SDR resize job qualification. */
export function qualifiedResizeJobDepthBits(job: RenditionProcessingJob): 8 | 16 | undefined {
  if (job.path !== 'sdr-resize' || job.motion !== 'static' || job.range !== 'sdr') return undefined;
  const sourceFormat = formatByMimeType[job.sourceFacts.mimeType];
  if (!sourceFormat || job.format !== sourceFormat || !resizeFormats.has(job.format))
    return undefined;
  if (animated(job.sourceFacts) || !validJobFraming(job)) return undefined;
  return resizeDepthForFormat(job.format, job.depth);
}

function defaultTransparencyMatches(
  sourceAlpha: RenditionAlpha,
  sourceFormat: Format,
  transparency: QualifiedRenditionTarget['transparency']
) {
  if (transparency.kind === 'coerce') return true;
  if (transparency.kind === 'background')
    return sourceAlpha === 'opaque' && alphaFormats.has(sourceFormat);
  return alphaPreserved(sourceAlpha, transparency.alpha);
}

function defaultSelectorsMatch(
  sourceFormat: Format,
  supplementary: SupplementaryFacts,
  target: QualifiedRenditionTarget
) {
  return (
    target.format === sourceFormat &&
    target.motion === 'static' &&
    target.range === 'sdr' &&
    target.gamut === supplementary.gamut
  );
}

function defaultDepthMatches(depth: SourceDepth, targetDepth: QualifiedRenditionTarget['depth']) {
  return targetDepth.kind === 'auto' || sameDepth(depth, targetDepth.depth);
}

function resolveOutputAlpha(
  sourceAlpha: RenditionAlpha,
  sourceFormat: Format,
  target: QualifiedRenditionTarget
): RenditionAlpha | undefined {
  if (target.framing !== 'contain') return sourceAlpha;
  if (target.padding === undefined) return undefined;
  if (target.padding !== 'transparent') return sourceAlpha;
  if (!alphaFormats.has(sourceFormat)) return undefined;
  return sourceAlpha === 'fractional' ? 'fractional' : 'binary';
}

const transferIndependentPadding = new Set(['#000000', '#ffffff', 'transparent']);
const srgbTransferGamuts = new Set<RenditionGamut>(['srgb', 'p3']);

/** Drawn colored contain padding is only encoded where the output transfer is known to be the
 * sRGB curve; black, white and transparent padding are transfer-independent. */
function paddingEncodable(
  framing: ResolvedRenditionGeometry['framing'],
  padding: RenditionRequest['padding'],
  gamut: RenditionGamut | null
) {
  const drawnColor =
    framing === 'contain' && padding !== undefined && !transferIndependentPadding.has(padding);
  return !drawnColor || (gamut !== null && srgbTransferGamuts.has(gamut));
}

function qualifyDefaultSdrResize({
  source,
  supplementary,
  target,
}: RenditionQualificationInput): QualifiedRenditionPath | undefined {
  if (target.exactGeometry) return undefined;
  const depthBits = qualifiedResizeDepthBits(source.facts, supplementary);
  const sourceFormat = formatByMimeType[source.facts.mimeType];
  const sourceAlpha = effectiveAlpha(source.facts, supplementary);
  if (!depthBits || !sourceFormat || !sourceAlpha || !supplementary.gamut) return undefined;
  const outputAlpha = resolveOutputAlpha(sourceAlpha, sourceFormat, target);
  if (!outputAlpha) return undefined;
  const depth: SourceDepth = { kind: 'single', bits: depthBits };
  const matches =
    defaultSelectorsMatch(sourceFormat, supplementary, target) &&
    paddingEncodable(target.framing, target.padding, supplementary.gamut) &&
    defaultDepthMatches(depth, target.depth) &&
    defaultTransparencyMatches(sourceAlpha, sourceFormat, target.transparency);
  if (!matches) return undefined;
  return {
    path: 'sdr-resize',
    format: sourceFormat,
    mimeType: source.facts.mimeType,
    motion: 'static',
    range: 'sdr',
    gamut: supplementary.gamut,
    depth,
    alpha: outputAlpha,
  };
}

function mayQualifyRequestFormat(
  request: RenditionRequest,
  format: Format,
  reference: RenditionPotentialInput['reference']
) {
  return format === requestedFormat(request, format, reference.facts);
}

function mayQualifyRequestDepth(
  request: RenditionRequest,
  format: Format,
  refSup: SupplementaryFacts | null
) {
  if (typeof request.depth === 'number')
    return resizeDepthForFormat(format, { kind: 'single', bits: request.depth }) !== undefined;
  if (request.depth === 'preserve' && refSup?.depth)
    return (
      resizeDepthForFormat(format, effectivePreserveRefDepth(request, refSup.depth)) !== undefined
    );
  return true;
}

function mayQualifyRequestAlpha(request: RenditionRequest, format: Format) {
  if (request.padding === 'transparent' && !alphaFormats.has(format)) return false;
  return !isOpaqueColorTransparency(request.transparency) || alphaFormats.has(format);
}

function mayQualifyRequestPadding({ request, target, refSup }: RenditionPotentialInput) {
  if (request.gamut === 'inherit') return true;
  if (request.gamut === 'preserve')
    return !refSup?.gamut || paddingEncodable(target.framing, request.padding, refSup.gamut);
  return paddingEncodable(target.framing, request.padding, request.gamut);
}

function mayQualifySourceInput(
  source: RenditionPotentialInput['source'],
  request: RenditionRequest,
  reference: RenditionPotentialInput['reference'],
  format: Format,
  refSup: SupplementaryFacts | null
) {
  if (!resizeFormats.has(format) || animated(source.facts)) return false;
  if (request.range === 'hdr' || (request.range === 'preserve' && refSup?.range === 'hdr'))
    return false;
  if (request.motion === 'animated') return false;
  return request.motion !== 'preserve' || !animated(reference.facts);
}

function inspectedGamutMatches(
  request: RenditionRequest,
  sourceSup: SupplementaryFacts,
  refSup: SupplementaryFacts | null
) {
  if (request.gamut === 'inherit') return true;
  if (request.gamut === 'preserve') return !refSup?.gamut || sourceSup.gamut === refSup.gamut;
  return sourceSup.gamut === request.gamut;
}

function inspectedDepthMatches(
  request: RenditionRequest,
  depthBits: 8 | 16,
  reference: RenditionPotentialInput['reference'],
  refSup: SupplementaryFacts | null
) {
  if (typeof request.depth === 'number') return depthBits === request.depth;
  if (request.depth !== 'preserve') return true;
  const depth: SourceDepth = { kind: 'single', bits: depthBits };
  if (refSup?.depth) return sameDepth(depth, effectivePreserveRefDepth(request, refSup.depth));
  const refFormat = formatByMimeType[reference.facts.mimeType];
  return !refFormat || exactFormatAllowsDepth(refFormat, depth);
}

function mayQualifyInspectedSource({
  source,
  request,
  reference,
  target,
  sourceSup,
  refSup,
}: RenditionPotentialInput) {
  if (!sourceSup) return true;
  const depthBits = qualifiedResizeDepthBits(source.facts, sourceSup);
  if (!depthBits) return false;
  return (
    inspectedGamutMatches(request, sourceSup, refSup) &&
    paddingEncodable(target.framing, request.padding, sourceSup.gamut) &&
    inspectedDepthMatches(request, depthBits, reference, refSup) &&
    (!isOpaqueColorTransparency(request.transparency) ||
      effectiveAlpha(source.facts, sourceSup) === 'opaque')
  );
}

function mayQualifyDefaultSdrResize(input: RenditionPotentialInput): boolean {
  const { source, request, reference, target, refSup } = input;
  const format = formatByMimeType[source.facts.mimeType];
  if (!format || target.exact) return false;
  return (
    mayQualifySourceInput(source, request, reference, format, refSup) &&
    mayQualifyRequestFormat(request, format, reference) &&
    mayQualifyRequestAlpha(request, format) &&
    mayQualifyRequestPadding(input) &&
    mayQualifyRequestDepth(request, format, refSup) &&
    mayQualifyInspectedSource(input)
  );
}

/** Built-in qualification matching the currently qualified native static SDR resize path. */
export const defaultRenditionQualification: RenditionQualification = {
  qualify: qualifyDefaultSdrResize,
  mayQualify: mayQualifyDefaultSdrResize,
};
