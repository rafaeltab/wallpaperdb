import type { AssetCapability, RenditionFilter } from '../../capabilities/catalogue/index.js';
import type { AssetSnapshot } from '../../capabilities/projection/index.js';

type Output = Pick<AssetCapability, 'format' | 'motion' | 'range' | 'alpha'>;

/** Each deliverable output is one nested document, so a query can require its facts together. */
export const outputsMapping = {
  type: 'nested',
  properties: {
    format: { type: 'keyword' },
    motion: { type: 'keyword' },
    range: { type: 'keyword' },
    alpha: { type: 'keyword' },
  },
};
export const outputDocuments = ({ capabilities }: AssetSnapshot): Output[] =>
  capabilities.map(({ format, motion, range, alpha }) => ({ format, motion, range, alpha }));

const alphas = { opaque: ['opaque'], transparent: ['binary', 'fractional'] } as const;

/** The values that one output must have for each selected characteristic. */
function requirements({ format, motion, range, transparency }: RenditionFilter) {
  const required: Array<{ readonly fact: keyof Output; readonly values: readonly string[] }> = [];
  if (format) required.push({ fact: 'format', values: [format] });
  if (motion) required.push({ fact: 'motion', values: [motion] });
  if (range) required.push({ fact: 'range', values: [range] });
  if (transparency) required.push({ fact: 'alpha', values: alphas[transparency] });
  return required;
}

/** Unknown facts aren't indexed, so they never match. Null when the filter selects nothing. */
export function outputQuery(filter: RenditionFilter) {
  const terms = requirements(filter).map(({ fact, values }) => ({
    terms: { [`asset.outputs.${fact}`]: values },
  }));
  return terms.length === 0
    ? null
    : { nested: { path: 'asset.outputs', query: { bool: { filter: terms } } } };
}

export function matchesRendition(
  snapshot: AssetSnapshot | undefined,
  filter: RenditionFilter
): boolean {
  const required = requirements(filter);
  if (required.length === 0) return true;
  return (snapshot?.capabilities ?? []).some((output) =>
    required.every(({ fact, values }) => values.some((value) => value === output[fact]))
  );
}
