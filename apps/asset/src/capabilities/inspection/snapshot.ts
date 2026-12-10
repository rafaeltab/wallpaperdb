import {
  initialRenditionLimits,
  qualifiedResizeDepthBits,
  renditionSelectors,
  type RenditionLimits,
  type SourceFacts,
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

/** Static SDR JPEG/PNG/WebP Sources with complete facts qualify for proportional and explicit-fit
 * resizing under the declared limits; incomplete, pending or animated Sources remain original-only. */
export function capabilitySnapshot(
  asset: InspectedAsset,
  limits: Pick<RenditionLimits, 'maxWidth' | 'maxHeight' | 'maxPixels'> = initialRenditionLimits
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
  let anyQualified = false;
  for (const source of asset.sources) {
    const qualified = qualifiedResizeDepthBits(source.facts, source.inspection.facts) !== undefined;
    if (qualified) anyQualified = true;
    const row: Row = {
      kind: qualified ? 'qualified' : 'original-only',
      ...sourceCharacteristics(source.facts, source.inspection.facts),
    };
    const key = JSON.stringify(rowKey(row));
    const entry = rows.get(key) ?? { row, natives: new Set<number>() };
    entry.natives.add(nativeIndex(source.facts));
    rows.set(key, entry);
  }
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
    capabilities: [...rows.values()]
      .sort((a, b) => compareRows(a.row, b.row))
      .map(({ row, natives }) => ({
        ...row,
        coverage: [...natives].sort(compare).map((index) => ({
          nativeIndex: index,
          limitsIndex: row.kind === 'qualified' ? 0 : null,
        })),
      })),
  };
}
