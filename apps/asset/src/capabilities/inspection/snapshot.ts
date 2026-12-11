import {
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

type SnapshotLimits = Pick<
  RenditionLimits,
  'maxWidth' | 'maxHeight' | 'maxPixels' | 'maxAnimationFrames' | 'maxAnimationPixels'
>;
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

/** Original-only rows keep a Source's own facts. A Source with complete SDR facts instead
 * contributes every jointly qualified conversion output, its own facts included. */
function sourceRows(
  facts: SourceFacts,
  supplementary: SourceSupplementaryFacts | null,
  limits: SnapshotLimits
): Row[] {
  const outputs = qualifiedOutputs(facts, supplementary, limits);
  if (outputs.length === 0)
    return [{ kind: 'original-only', ...sourceCharacteristics(facts, supplementary) }];
  return outputs.map((output) => ({
    kind: 'qualified',
    format: output.format,
    motion: output.motion,
    range: 'sdr',
    gamut: output.gamut,
    depth: output.depth,
    alpha: output.alpha,
  }));
}

/** Static SDR JPEG/PNG/WebP and animated SDR WebP Sources with complete facts qualify for
 * resizing and the qualified motion, format, gamut, depth and transparency conversions under
 * the declared limits; incomplete or pending Sources remain original-only. */
export function capabilitySnapshot(
  asset: InspectedAsset,
  limits: SnapshotLimits = initialRenditionLimits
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
    for (const row of sourceRows(source.facts, source.inspection.facts, limits)) {
      const key = JSON.stringify(rowKey(row));
      const entry = rows.get(key) ?? { row, natives: new Set<number>() };
      entry.natives.add(nativeIndex(source.facts));
      rows.set(key, entry);
    }
  const sorted = [...rows.values()].sort((a, b) => compareRows(a.row, b.row));
  const anyQualified = sorted.some(({ row }) => row.kind === 'qualified');
  return {
    assetId: asset.assetId,
    revision: asset.deliveryRevision,
    terminal: false,
    nativeCoverage,
    limits: anyQualified
      ? [
          {
            maxWidth: limits.maxWidth,
            maxHeight: limits.maxHeight,
            maxPixels: limits.maxPixels,
            fits: [...renditionSelectors.fit],
          },
        ]
      : [],
    capabilities: sorted.map(({ row, natives }) => ({
      ...row,
      coverage: [...natives].sort(compare).map((nativeIndex) => ({
        nativeIndex,
        limitsIndex: row.kind === 'qualified' ? 0 : null,
      })),
    })),
  };
}
