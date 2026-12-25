import { type CapabilitySnapshot, describeCapabilities } from '../inspection/index.js';
import type { RenditionLimits, SourceFacts, SupplementaryFacts } from '../sources/index.js';

const mimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'];
const animations = [undefined, { frames: 2, loop: 0, delaysMs: [100, 100] }];
const ranges = [null, 'sdr', 'hdr'] as const;
const gamuts = [null, 'srgb', 'p3', 'rec2020'] as const;
const alphas = [null, 'opaque', 'binary', 'fractional'] as const;
const bits = [8, 10, 12, 16];
const depths: readonly SupplementaryFacts['depth'][] = [
  null,
  ...bits.map((value) => ({ kind: 'single', bits: value }) as const),
  ...bits.flatMap((baseBits) =>
    bits.map((mapBits) => ({ kind: 'gain-map', baseBits, mapBits }) as const)
  ),
];

function* sourceClasses(): Generator<[SourceFacts, SupplementaryFacts]> {
  for (const mimeType of mimeTypes)
    for (const animation of animations)
      for (const range of ranges)
        for (const gamut of gamuts)
          for (const depth of depths)
            for (const alpha of alphas)
              yield [
                {
                  model: mimeType === 'image/avif' && animation ? 'animated-hdr-pq-avif' : 'any',
                  mimeType,
                  width: 1,
                  height: 1,
                  byteLength: 1,
                  digest: '',
                  ...(animation ? { animation } : {}),
                },
                { range, gamut, depth, alpha },
              ];
}

type Row = CapabilitySnapshot['capabilities'][number];

const rowIdentity = ({ coverage: _, ...rest }: Row) => JSON.stringify(rest);

/** Every distinct row any Source can contribute under the current processing support. */
function possibleRows(limits: Partial<RenditionLimits>) {
  // With every native path, so the bound holds wherever the tools are installed.
  const describe = describeCapabilities({ limits, hdrTools: true });
  const rows = new Map<string, Row>();
  let richest = new Set<string>();
  const distinctLimits = new Map<string, CapabilitySnapshot['limits'][number]>();
  for (const [facts, supplementary] of sourceClasses()) {
    const snapshot = describe({
      assetId: 'any',
      deliveryRevision: '1',
      defaultSourceId: null,
      sources: [
        { sourceId: 'any', facts, inspection: { status: 'inspected', facts: supplementary } },
      ],
    });
    for (const entry of snapshot.limits)
      distinctLimits.set(
        `${entry.fits.join(',')}|${entry.maxAnimationFrames}|${entry.maxAnimationPixels}`,
        entry
      );
    const qualified = new Set<string>();
    for (const row of snapshot.capabilities) {
      const key = rowIdentity(row);
      rows.set(key, row);
      if (row.kind === 'qualified') qualified.add(key);
    }
    if (qualified.size > richest.size) richest = qualified;
  }
  const all = [...rows.entries()].sort(([a], [b]) => b.length - a.length).map(([, row]) => row);
  const sharedLimits = [...distinctLimits.values()].sort(
    (a, b) =>
      b.fits.length - a.fits.length ||
      b.maxAnimationFrames - a.maxAnimationFrames ||
      b.maxAnimationPixels - a.maxAnimationPixels ||
      a.fits.join(',').localeCompare(b.fits.join(','))
  );
  return {
    limits: sharedLimits,
    qualified: all.filter((row) => row.kind === 'qualified'),
    fromRichestSource: (row: Row) => richest.has(rowIdentity(row)),
    originals: all.filter((row) => row.kind === 'original-only'),
  };
}

/** An upper bound no real Asset exceeds. Every native size comes from the Source class with the
 * most outputs, every output of other classes still appears once, and every Source adds the
 * longest original-only row still unused. */
export function largestSnapshot(policy: {
  readonly maxActiveSources: number;
  readonly maxAxis: number;
  readonly limits?: Partial<RenditionLimits>;
}): CapabilitySnapshot {
  const { limits, qualified, originals, fromRichestSource } = possibleRows(policy.limits ?? {});
  const longestAxis = 10 ** String(policy.maxAxis).length - 1;
  const natives = Array.from({ length: policy.maxActiveSources }, (_, index) => index);
  return {
    assetId: 'a'.repeat(256),
    revision: '9'.repeat(18),
    terminal: false,
    nativeCoverage: natives.map((index) => ({ width: longestAxis - index, height: longestAxis })),
    limits,
    capabilities: [
      ...qualified.map((row) => ({
        ...row,
        coverage: (fromRichestSource(row) ? natives : natives.slice(-1)).map((nativeIndex) => ({
          nativeIndex,
          limitsIndex: limits.length - 1,
        })),
      })),
      ...originals.slice(0, policy.maxActiveSources).map((row, position, used) => ({
        ...row,
        coverage: natives
          .filter((index) => index % used.length === position)
          .map((nativeIndex) => ({ nativeIndex, limitsIndex: null })),
      })),
    ],
  };
}
