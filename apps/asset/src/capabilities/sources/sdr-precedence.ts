import type {
  MaterializedProvenance,
  QualifiedPathKind,
  SdrPrecedence,
  SourceDepth,
} from './contract.js';

type Rank = 0 | 1 | 2;
/** Delivery's SDR precedence order: lower ranks first. */
const precedenceRank: Readonly<Record<SdrPrecedence, Rank>> = {
  'authored-sdr': 0,
  'embedded-sdr-base': 1,
  derived: 2,
};

/** Where SDR output of a processing path comes from, given its Source's inspected range and
 * depth: authored SDR, the SDR base beside a gain map, or tone mapping. */
export function sdrPrecedenceOf(
  source: { readonly range: string; readonly depth: SourceDepth },
  path: QualifiedPathKind
): SdrPrecedence {
  if (source.range === 'sdr' && source.depth.kind !== 'gain-map') return 'authored-sdr';
  if (source.depth.kind === 'gain-map' && path === 'embedded-sdr-base') return 'embedded-sdr-base';
  return 'derived';
}

/** The rank of a processing path's output when the request requires SDR; otherwise every
 * candidate ranks equally. */
export const sdrPrecedenceRank = (
  sdrRequired: boolean,
  source: Parameters<typeof sdrPrecedenceOf>[0],
  path: QualifiedPathKind
): Rank => (sdrRequired ? precedenceRank[sdrPrecedenceOf(source, path)] : 0);

/** A stored output never ranks above the pixels it was made from. */
export function storedPrecedenceRank(
  sdrRequired: boolean,
  direct: Rank,
  provenance: MaterializedProvenance
): Rank {
  const stored = precedenceRank[provenance.sdrPrecedence];
  return sdrRequired && stored > direct ? stored : direct;
}
