import { Data } from 'effect';
import {
  initialRenditionLimits,
  processorQualification,
  renditionSelectors,
  resolveRenditionLimits,
  type RenditionLimits,
  type RenditionQualification,
  type SourceFacts,
  type SupplementaryFacts as SourceSupplementaryFacts,
} from '../sources/index.js';
import type {
  CapabilityFormat,
  CapabilitySnapshot,
  InspectedAsset,
  SupplementaryFacts,
} from './contract.js';

class InspectionInvariantError extends Data.TaggedError('InspectionInvariantError')<{
  readonly message: string;
}> {}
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
  if (!format)
    throw new InspectionInvariantError({ message: 'Accepted Source has an unregistered format' });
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
  | 'maxWidth'
  | 'maxHeight'
  | 'maxPixels'
  | 'maxAnimationFrames'
  | 'maxAnimationPixels'
  | 'maxOutputBytes'
>;
const compare = (a: number, b: number) => a - b;
// Null sorts first; values sort by their JSON text.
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

/** Characteristics compare by value; inspected and qualified depths order their keys
 * differently. */
const canonical = (value: unknown): string =>
  value !== null && typeof value === 'object'
    ? `{${Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, field]) => `${key}:${canonical(field)}`)
        .join(',')}}`
    : JSON.stringify(value);
const sameCharacteristics = (a: Row, b: Row) =>
  (['format', 'motion', 'range', 'gamut', 'depth', 'alpha'] as const).every(
    (field) => canonical(a[field]) === canonical(b[field])
  );

/** A Source contributes every output the rendition processor's qualification declares.
 * Exact delivery still serves the Source's own characteristics when no qualified output has
 * them, such as an animation beyond the animation limits or with delays no encoder keeps, so
 * those stay an original-only row. */
function sourceRows(
  facts: SourceFacts,
  supplementary: SourceSupplementaryFacts | null,
  qualification: RenditionQualification,
  limits: SnapshotLimits
): Row[] {
  const own: Row = { kind: 'original-only', ...sourceCharacteristics(facts, supplementary) };
  const qualified = qualification.outputs(facts, supplementary, limits).map(
    (output): Row => ({
      kind: 'qualified',
      format: output.format,
      motion: output.motion,
      range: output.range,
      gamut: output.gamut,
      depth: output.depth,
      alpha: output.alpha,
    })
  );
  return qualified.some((row) => sameCharacteristics(row, own)) ? qualified : [...qualified, own];
}

/** Publishes the outputs the given qualification declares for each Source under the declared
 * limits; Sources it declares none for remain original-only. */
export function capabilitySnapshot(
  asset: InspectedAsset,
  qualification: RenditionQualification,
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
    for (const row of sourceRows(source.facts, source.inspection.facts, qualification, limits)) {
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
            maxAnimationFrames: limits.maxAnimationFrames,
            maxAnimationPixels: limits.maxAnimationPixels,
            maxOutputBytes: limits.maxOutputBytes,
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

/** Snapshots under a process's own processing support, for whoever records them with a change. */
export function describeCapabilities(support: {
  readonly limits?: Partial<RenditionLimits>;
  readonly hdrTools: boolean;
}) {
  const limits = resolveRenditionLimits(support.limits);
  const qualification = processorQualification(support.hdrTools);
  return (asset: InspectedAsset) => capabilitySnapshot(asset, qualification, limits);
}
