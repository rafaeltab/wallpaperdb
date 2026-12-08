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

interface Candidate {
  readonly source: SourceFacts;
  readonly reference: SourceFacts;
  readonly format: Format;
  readonly isDefault: boolean;
}
const motionKept = (request: RenditionRequest, { source, reference }: Candidate) =>
  ({
    inherit: true,
    preserve: animated(source) === animated(reference),
    static: !animated(source),
    animated: animated(source),
  })[request.motion];
const rangeKept = (request: RenditionRequest, { source, reference, isDefault }: Candidate) =>
  ({
    inherit: true,
    preserve: isDefault || (range(source) !== undefined && range(source) === range(reference)),
    sdr: range(source) === 'sdr',
    hdr: false,
  })[request.range];
/** Unknown gamut and depth facts are proven only by the Default's own exact bytes. */
const unrecordedKept = (request: RenditionRequest, { isDefault }: Candidate) =>
  (request.gamut === 'inherit' || (request.gamut === 'preserve' && isDefault)) &&
  (request.depth === 'auto' ||
    request.depth === 'inherit' ||
    (request.depth === 'preserve' && isDefault));
function transparencyKept(request: RenditionRequest, candidate: Candidate) {
  const { source, reference, format, isDefault } = candidate;
  if (request.transparency === 'inherit' || request.transparency === 'coerce') return true;
  if (request.transparency === 'preserve')
    return isDefault || (source.hasAlpha !== undefined && source.hasAlpha === reference.hasAlpha);
  return source.hasAlpha === false && alphaFormats.has(format);
}
const formatKept = (request: RenditionRequest, { reference, format }: Candidate) =>
  request.format === 'inherit' ||
  format === (request.format === 'preserve' ? formats[reference.mimeType] : request.format);
const paddingKept = (request: RenditionRequest, { format }: Candidate) =>
  request.padding !== 'transparent' || alphaFormats.has(format);
const characteristics = [
  formatKept,
  motionKept,
  rangeKept,
  unrecordedKept,
  transparencyKept,
  paddingKept,
];

/** Unknown facts never prove a characteristic. Exact Default bytes trivially preserve it. */
function faithful(request: RenditionRequest, selected: AcceptedSource, reference: AcceptedSource) {
  const format = formats[selected.facts.mimeType];
  if (!format) return false;
  const candidate = {
    source: selected.facts,
    reference: reference.facts,
    format,
    isDefault: selected.sourceId === reference.sourceId,
  };
  return characteristics.every((kept) => kept(request, candidate));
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
