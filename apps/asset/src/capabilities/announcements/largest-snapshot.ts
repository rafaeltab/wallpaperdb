import { type CapabilitySnapshot, describeCapabilities } from '../inspection/index.js';
import type { RenditionLimits } from '../sources/index.js';
import { sourceClasses } from './source-classes.js';

type Row = CapabilitySnapshot['capabilities'][number];

/** Every distinct row any Source can contribute under the current processing support. */
function possibleRows(limits: Partial<RenditionLimits>) {
  // With every native path, so the bound holds wherever the tools are installed.
  const describe = describeCapabilities({ limits, hdrTools: true });
  const rows = new Map<string, Row>();
  let richest = new Set<string>();
  let sharedLimits: CapabilitySnapshot['limits'] = [];
  for (const [facts, supplementary] of sourceClasses()) {
    const snapshot = describe({
      assetId: 'any',
      deliveryRevision: '1',
      defaultSourceId: null,
      sources: [
        { sourceId: 'any', facts, inspection: { status: 'inspected', facts: supplementary } },
      ],
    });
    if (snapshot.limits.length > sharedLimits.length) sharedLimits = snapshot.limits;
    const qualified = new Set<string>();
    for (const row of snapshot.capabilities) {
      const key = JSON.stringify(row);
      rows.set(key, row);
      if (row.kind === 'qualified') qualified.add(key);
    }
    if (qualified.size > richest.size) richest = qualified;
  }
  const all = [...rows.entries()].sort(([a], [b]) => b.length - a.length).map(([, row]) => row);
  return {
    limits: sharedLimits,
    qualified: all.filter((row) => row.kind === 'qualified'),
    fromRichestSource: (row: Row) => richest.has(JSON.stringify(row)),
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
