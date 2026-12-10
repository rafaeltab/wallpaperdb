import type {
  QualifiedRenditionPath,
  QualifiedRenditionTarget,
  RenditionAlpha,
  RenditionPotentialInput,
  RenditionProcessingJob,
  RenditionQualification,
  RenditionQualificationInput,
  RenditionRequest,
  SourceDepth,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import {
  alphaFormats,
  alphaPreserved,
  animated,
  effectiveAlpha,
  formatByMimeType,
  isOpaqueColorTransparency,
  qualifiedResizeDepthBits,
  resizeFormats,
  sameDepth,
  type Format,
} from './proportional-geometry.js';

function resizeDepthForFormat(format: Format, depth: SourceDepth | null): 8 | 16 | undefined {
  if (depth?.kind !== 'single') return undefined;
  if (depth.bits === 8) return 8;
  return format === 'png' && depth.bits === 16 ? 16 : undefined;
}

/** Single owner of native static same-format SDR resize job qualification. */
export function qualifiedResizeJobDepthBits(job: RenditionProcessingJob): 8 | 16 | undefined {
  if (job.path !== 'sdr-resize' || job.motion !== 'static' || job.range !== 'sdr') return undefined;
  const sourceFormat = formatByMimeType[job.sourceFacts.mimeType];
  if (!sourceFormat || job.format !== sourceFormat || !resizeFormats.has(job.format))
    return undefined;
  if (animated(job.sourceFacts)) return undefined;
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

function qualifyDefaultSdrResize({
  source,
  supplementary,
  target,
}: RenditionQualificationInput): QualifiedRenditionPath | undefined {
  if (target.fit !== undefined || target.exactGeometry) return undefined;
  const depthBits = qualifiedResizeDepthBits(source.facts, supplementary);
  const sourceFormat = formatByMimeType[source.facts.mimeType];
  const sourceAlpha = effectiveAlpha(source.facts, supplementary);
  if (!depthBits || !sourceFormat || !sourceAlpha || !supplementary.gamut) return undefined;
  const depth: SourceDepth = { kind: 'single', bits: depthBits };
  const matches =
    defaultSelectorsMatch(sourceFormat, supplementary, target) &&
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
    alpha: sourceAlpha,
  };
}

function mayQualifyRequestFormat(
  request: RenditionRequest,
  format: Format,
  reference: RenditionPotentialInput['reference']
) {
  if (request.format === 'inherit') return true;
  const expected =
    request.format === 'preserve' ? formatByMimeType[reference.facts.mimeType] : request.format;
  return format === expected;
}

function mayQualifyRequestDepth(
  request: RenditionRequest,
  format: Format,
  refSup: SupplementaryFacts | null
) {
  if (typeof request.depth === 'number')
    return resizeDepthForFormat(format, { kind: 'single', bits: request.depth }) !== undefined;
  if (request.depth === 'preserve' && refSup?.depth)
    return resizeDepthForFormat(format, refSup.depth) !== undefined;
  return true;
}

function mayQualifyRequestAlpha(request: RenditionRequest, format: Format) {
  if (request.padding === 'transparent' && !alphaFormats.has(format)) return false;
  return !isOpaqueColorTransparency(request.transparency) || alphaFormats.has(format);
}

function mayQualifySourceInput(
  source: RenditionPotentialInput['source'],
  request: RenditionRequest,
  reference: RenditionPotentialInput['reference'],
  format: Format
) {
  if (!resizeFormats.has(format) || animated(source.facts)) return false;
  if (request.range === 'hdr' || request.motion === 'animated') return false;
  return request.motion !== 'preserve' || !animated(reference.facts);
}

function mayQualifyInspectedSource(
  facts: SourceFacts,
  request: RenditionRequest,
  sourceSup: SupplementaryFacts | null
) {
  if (!sourceSup) return true;
  const depthBits = qualifiedResizeDepthBits(facts, sourceSup);
  if (!depthBits) return false;
  if (
    request.gamut !== 'inherit' &&
    request.gamut !== 'preserve' &&
    sourceSup.gamut !== request.gamut
  )
    return false;
  if (typeof request.depth === 'number' && depthBits !== request.depth) return false;
  return (
    !isOpaqueColorTransparency(request.transparency) ||
    effectiveAlpha(facts, sourceSup) === 'opaque'
  );
}

function mayQualifyDefaultSdrResize({
  source,
  request,
  reference,
  target,
  sourceSup,
  refSup,
}: RenditionPotentialInput): boolean {
  const format = formatByMimeType[source.facts.mimeType];
  if (!format || target.exact || request.fit !== undefined) return false;
  return (
    mayQualifySourceInput(source, request, reference, format) &&
    mayQualifyRequestFormat(request, format, reference) &&
    mayQualifyRequestAlpha(request, format) &&
    mayQualifyRequestDepth(request, format, refSup) &&
    mayQualifyInspectedSource(source.facts, request, sourceSup)
  );
}

/** Built-in qualification matching the currently qualified native static SDR resize path. */
export const defaultRenditionQualification: RenditionQualification = {
  qualify: qualifyDefaultSdrResize,
  mayQualify: mayQualifyDefaultSdrResize,
};
