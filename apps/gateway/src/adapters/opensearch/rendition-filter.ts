import type { AssetCapability, RenditionSelection } from '../../capabilities/catalogue/index.js';
import type { AssetSnapshot } from '../../capabilities/projection/index.js';

type Characteristics = Pick<AssetCapability, 'format' | 'motion' | 'range' | 'alpha'>;
interface NativeSize {
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: number;
}
type Output = Characteristics & NativeSize;

/**
 * One nested document for each native size of each deliverable output, so a query can require
 * facts and size together.
 */
export const outputsMapping = {
  type: 'nested',
  properties: {
    format: { type: 'keyword' },
    motion: { type: 'keyword' },
    range: { type: 'keyword' },
    alpha: { type: 'keyword' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    // A float would move sizes across the edge of a shape.
    aspectRatio: { type: 'double' },
  },
};
export const outputDocuments = ({ capabilities, nativeCoverage }: AssetSnapshot): Output[] =>
  capabilities.flatMap(({ format, motion, range, alpha, coverage }) =>
    coverage.map(({ nativeIndex }) => {
      const { width, height } = nativeCoverage[nativeIndex];
      return { format, motion, range, alpha, width, height, aspectRatio: width / height };
    })
  );

type Requirement =
  | { readonly fact: keyof Characteristics; readonly values: readonly string[] }
  | { readonly fact: keyof NativeSize; readonly from?: number; readonly to?: number };

const alphas = { opaque: ['opaque'], transparent: ['binary', 'fractional'] } as const;

function sizeRequirements({
  minWidth,
  minHeight,
  aspectRatio,
}: NonNullable<RenditionSelection['coverage']>): Requirement[] {
  return [
    ...(minWidth === undefined ? [] : [{ fact: 'width', from: minWidth } as const]),
    ...(minHeight === undefined ? [] : [{ fact: 'height', from: minHeight } as const]),
    ...(aspectRatio === undefined ? [] : [{ fact: 'aspectRatio', ...aspectRatio } as const]),
  ];
}

/** What one output document must satisfy for each selected criterion. */
function requirements({
  format,
  motion,
  range,
  transparency,
  coverage = {},
}: RenditionSelection): Requirement[] {
  const required = sizeRequirements(coverage);
  if (format) required.push({ fact: 'format', values: [format] });
  if (motion) required.push({ fact: 'motion', values: [motion] });
  if (range) required.push({ fact: 'range', values: [range] });
  if (transparency) required.push({ fact: 'alpha', values: alphas[transparency] });
  return required;
}

function requirementQuery(requirement: Requirement) {
  const field = `asset.outputs.${requirement.fact}`;
  return 'values' in requirement
    ? { terms: { [field]: requirement.values } }
    : { range: { [field]: { gte: requirement.from, lte: requirement.to } } };
}

function satisfies(output: Output, requirement: Requirement): boolean {
  if ('values' in requirement)
    return requirement.values.some((value) => value === output[requirement.fact]);
  const { fact, from = 0, to = Number.POSITIVE_INFINITY } = requirement;
  return from <= output[fact] && output[fact] <= to;
}

/** Unknown facts aren't indexed, so they never match. Null when the filter selects nothing. */
export function outputQuery(filter: RenditionSelection) {
  const required = requirements(filter);
  return required.length === 0
    ? null
    : {
        nested: {
          path: 'asset.outputs',
          query: { bool: { filter: required.map(requirementQuery) } },
        },
      };
}

export function matchesRendition(
  snapshot: AssetSnapshot | undefined,
  filter: RenditionSelection
): boolean {
  const required = requirements(filter);
  if (required.length === 0) return true;
  return (
    snapshot !== undefined &&
    outputDocuments(snapshot).some((output) =>
      required.every((requirement) => satisfies(output, requirement))
    )
  );
}
