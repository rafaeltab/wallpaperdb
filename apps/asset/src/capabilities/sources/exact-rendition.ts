import type {
  AcceptedSource,
  RenditionOutcome,
  RenditionRead,
  RenditionRequest,
  SourceFacts,
  SourceState,
} from './contract.js';

type Format = Exclude<RenditionRequest['format'], 'preserve' | 'inherit'>;
const formats: Readonly<Record<string, Format>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};
const alphaFormats: ReadonlySet<Format> = new Set(['png', 'webp', 'avif', 'gif']);
const animated = (facts: SourceFacts) => (facts.animation?.frames ?? 1) > 1;
const range = (facts: SourceFacts) =>
  /^(animated-)?sdr-/.test(facts.model) ? ('sdr' as const) : undefined;

/** Exact bytes keep the Source's own size, so only an identical target is a no-op. */
function exactSize(request: RenditionRequest, source: SourceFacts, reference: SourceFacts) {
  const width = request.width === 'preserve' ? reference.width : request.width;
  const height = request.height === 'preserve' ? reference.height : request.height;
  return (
    (width === 'inherit' || width === source.width) &&
    (height === 'inherit' || height === source.height)
  );
}

/** Unknown facts never prove a characteristic. Exact Default bytes trivially preserve it. */
function faithful(request: RenditionRequest, selected: AcceptedSource, reference: AcceptedSource) {
  const source = selected.facts;
  const facts = reference.facts;
  const isDefault = selected.sourceId === reference.sourceId;
  const format = formats[source.mimeType];
  if (!format) return false;
  const checks = {
    format:
      request.format === 'inherit' ||
      format === (request.format === 'preserve' ? formats[facts.mimeType] : request.format),
    motion: {
      inherit: true,
      preserve: animated(source) === animated(facts),
      static: !animated(source),
      animated: animated(source),
    }[request.motion],
    range: {
      inherit: true,
      preserve: isDefault || (range(source) !== undefined && range(source) === range(facts)),
      sdr: range(source) === 'sdr',
      hdr: false,
    }[request.range],
    gamut: request.gamut === 'inherit' || (request.gamut === 'preserve' && isDefault),
    depth:
      request.depth === 'auto' ||
      request.depth === 'inherit' ||
      (request.depth === 'preserve' && isDefault),
    transparency:
      request.transparency === 'inherit' || request.transparency === 'coerce'
        ? true
        : request.transparency === 'preserve'
          ? isDefault || (source.hasAlpha !== undefined && source.hasAlpha === facts.hasAlpha)
          : source.hasAlpha === false && alphaFormats.has(format),
    padding: !(request.padding === 'transparent' && !alphaFormats.has(format)),
  };
  return Object.values(checks).every(Boolean);
}

const area = (source: AcceptedSource) => source.facts.width * source.facts.height;
const byIdentity = (a: AcceptedSource, b: AcceptedSource) =>
  a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;

/** Selects active Source bytes that satisfy the complete request without processing. */
function selectExactSource(state: SourceState, request: RenditionRequest) {
  const reference = state.sources.find((source) => source.sourceId === state.defaultSourceId);
  if (!reference) return undefined;
  const eligible = state.sources.filter(
    (source) =>
      exactSize(request, source.facts, reference.facts) && faithful(request, source, reference)
  );
  if (request.width === 'inherit' && request.height === 'inherit')
    return eligible.includes(reference)
      ? reference
      : eligible.sort((a, b) => area(b) - area(a) || byIdentity(a, b))[0];
  return eligible.sort(
    (a, b) =>
      area(a) - area(b) || Number(b === reference) - Number(a === reference) || byIdentity(a, b)
  )[0];
}

/** Encoding keeps every component within the entity-tag character set. */
function entityTag(state: SourceState, source: AcceptedSource) {
  return `"${[state.deliveryRevision, source.sourceId, source.facts.digest].map(encodeURIComponent).join('.')}"`;
}

/** Lifecycle and membership come from the supplied current state before any validator. */
export function decideRendition(
  state: SourceState | null,
  request: RenditionRequest,
  ifNoneMatch: RenditionRead['ifNoneMatch']
): RenditionOutcome {
  if (!state || state.sources.length === 0) return { kind: 'unavailable' };
  const source = selectExactSource(state, request);
  if (!source) return { kind: 'unsupported' };
  const representation = {
    sourceId: source.sourceId,
    etag: entityTag(state, source),
    mimeType: source.facts.mimeType,
    extension: formats[source.facts.mimeType] ?? 'bin',
    byteLength: source.facts.byteLength,
  };
  const matches = ifNoneMatch === '*' || ifNoneMatch?.includes(representation.etag);
  return { kind: matches ? 'not-modified' : 'representation', representation };
}
