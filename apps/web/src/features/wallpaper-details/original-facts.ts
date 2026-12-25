/** Asset's reference facts of an original. Null means Asset doesn't know. */
interface OriginalCharacteristics {
  readonly format: string;
  readonly motion: 'static' | 'animated';
  readonly range: 'sdr' | 'hdr' | null;
  readonly gamut: 'srgb' | 'p3' | 'rec2020' | null;
  readonly depth:
    | { readonly kind: 'single'; readonly bits: number }
    | { readonly kind: 'gain-map'; readonly baseBits: number; readonly mapBits: number }
    | null;
  readonly alpha: 'opaque' | 'binary' | 'fractional' | null;
}

const gamuts = { srgb: 'sRGB', p3: 'Display P3', rec2020: 'Rec. 2020' };
const transparencies = { opaque: 'None', binary: 'Fully transparent parts', fractional: 'Yes' };

function depthText(depth: NonNullable<OriginalCharacteristics['depth']>) {
  return depth.kind === 'single'
    ? `${depth.bits}-bit`
    : `${depth.baseBits}-bit base, ${depth.mapBits}-bit gain map`;
}

export function describeOriginal(facts: OriginalCharacteristics) {
  const { format, motion, range, gamut, depth, alpha } = facts;
  const described = [
    { label: 'Format', value: format.toUpperCase() },
    { label: 'Motion', value: motion === 'animated' ? 'Animated' : 'Still' },
    { label: 'Dynamic range', value: range?.toUpperCase() },
    { label: 'Colors', value: gamut && gamuts[gamut] },
    { label: 'Color depth', value: depth && depthText(depth) },
    { label: 'Transparency', value: alpha && transparencies[alpha] },
  ];
  return described.map(({ label, value }) => ({ label, value: value ?? 'Unknown' }));
}
