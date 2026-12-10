import {
  formatRenditionLimits,
  initialRenditionLimits,
  qualifiedOutputs,
  renditionSelectors,
  type RenditionLimits,
  type SourceFacts,
  type SupplementaryFacts as SourceSupplementaryFacts,
} from '../sources/index.js';
import type {
  CapabilityFormat,
  CapabilitySnapshot,
  InspectedAsset,
  SupplementaryFacts,
} from './contract.js';

type Row = Omit<CapabilitySnapshot['capabilities'][number], 'coverage'>;
const formats: Readonly<Record<string, CapabilityFormat>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};
const unknownSupplementary: SupplementaryFacts = {
  range: null,
  gamut: null,
  depth: null,
  alpha: null,
};
/** Verified intake facts prove format, motion and the absence of an alpha channel.
 * Supplementary facts add the remaining joint characteristics; unknown remains null. */
export function sourceCharacteristics(
  facts: SourceFacts,
  supplementary: SupplementaryFacts | null
): Omit<Row, 'kind'> {
  const format = formats[facts.mimeType];
  if (!format) throw new Error('Accepted Source has an unregistered format');
  const resolved = supplementary ?? unknownSupplementary;
  return {
    format,
    motion: facts.animation ? 'animated' : 'static',
    range: resolved.range,
    gamut: resolved.gamut,
    depth: resolved.depth,
    alpha: facts.hasAlpha === false ? 'opaque' : resolved.alpha,
  };
}
export const completelyKnown = (row: Omit<Row, 'kind'>) =>
  [row.motion, row.range, row.gamut, row.depth, row.alpha].every((value) => value !== null);

const compare = (a: number, b: number) => a - b;
// Null sorts first; values compare by their canonical JSON text.
const rowKey = (row: Row) =>
  [row.kind, row.format, row.motion, row.range, row.gamut, row.depth, row.alpha].map((value) =>
    value === null ? '' : `~${JSON.stringify(value)}`
  );
function compareRows(a: Row, b: Row) {
  const left = rowKey(a),
    right = rowKey(b);
  for (let index = 0; index < left.length; index++) {
    const l = left[index] ?? '',
      r = right[index] ?? '';
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

type Limits = Pick<RenditionLimits, 'maxWidth' | 'maxHeight' | 'maxPixels' | 'maxGifPixels'>;
type LimitsEntry = CapabilitySnapshot['limits'][number];

/** Original-only rows keep a Source's own facts. A Source with complete static SDR facts
 * instead contributes every jointly qualified conversion output, its own facts included. */
function sourceRows(facts: SourceFacts, supplementary: SourceSupplementaryFacts | null): Row[] {
  const outputs = qualifiedOutputs(facts, supplementary);
  if (outputs.length === 0)
    return [{ kind: 'original-only', ...sourceCharacteristics(facts, supplementary) }];
  return outputs.map((output) => ({
    kind: 'qualified',
    format: output.format,
    motion: 'static',
    range: 'sdr',
    gamut: output.gamut,
    depth: output.depth,
    alpha: output.alpha,
  }));
}

function limitsIndexer(limits: Limits) {
  const entries: LimitsEntry[] = [];
  const indexFor = (format: CapabilityFormat) => {
    const entry = { ...formatRenditionLimits(limits, format), fits: [...renditionSelectors.fit] };
    const key = JSON.stringify(entry);
    const existing = entries.findIndex((candidate) => JSON.stringify(candidate) === key);
    if (existing >= 0) return existing;
    entries.push(entry);
    return entries.length - 1;
  };
  return { entries, indexFor };
}

/** Static SDR JPEG/PNG/WebP Sources with complete facts qualify for resizing and the qualified
 * format, gamut, depth and transparency conversions under the declared per-format limits;
 * incomplete, pending or animated Sources remain original-only. */
export function capabilitySnapshot(
  asset: InspectedAsset,
  limits: Limits = initialRenditionLimits
): CapabilitySnapshot {
  const sizes = new Map<string, { width: number; height: number }>();
  for (const { facts } of asset.sources)
    sizes.set(`${facts.width}x${facts.height}`, { width: facts.width, height: facts.height });
  const nativeCoverage = [...sizes.values()].sort(
    (a, b) => compare(a.width, b.width) || compare(a.height, b.height)
  );
  const nativeIndex = (facts: SourceFacts) =>
    nativeCoverage.findIndex((size) => size.width === facts.width && size.height === facts.height);
  const rows = new Map<string, { row: Row; natives: Set<number> }>();
  for (const source of asset.sources)
    for (const row of sourceRows(source.facts, source.inspection.facts)) {
      const key = JSON.stringify(rowKey(row));
      const entry = rows.get(key) ?? { row, natives: new Set<number>() };
      entry.natives.add(nativeIndex(source.facts));
      rows.set(key, entry);
    }
  const sorted = [...rows.values()].sort((a, b) => compareRows(a.row, b.row));
  const indexer = limitsIndexer(limits);
  const limitIndexes = sorted.map(({ row }) =>
    row.kind === 'qualified' ? indexer.indexFor(row.format) : null
  );
  return {
    assetId: asset.assetId,
    revision: asset.deliveryRevision,
    terminal: false,
    nativeCoverage,
    limits: indexer.entries,
    capabilities: sorted.map(({ row, natives }, index) => ({
      ...row,
      coverage: [...natives].sort(compare).map((nativeIndex) => ({
        nativeIndex,
        limitsIndex: limitIndexes[index] ?? null,
      })),
    })),
  };
}
