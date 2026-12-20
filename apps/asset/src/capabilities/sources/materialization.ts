import type { RenditionLimits, RenditionRequest, ReuseQualityGate } from './contract.js';
import * as messages from './messages.js';
import { withinLimits } from './proportional-geometry.js';
import { normalizeRenditionRequest } from './rendition-request.js';
import { materializationProfiles } from './rendition-reuse.js';

/** One configured materialization target. The identity is the canonical request: long axis
 * names, every default explicit (omitted fit is `none`), sorted keys and integer dimensions. */
interface MaterializationTarget {
  readonly identity: string;
  readonly request: RenditionRequest;
}
/** The materialization targets per Asset type, and the canonical text of every setting that
 * changes what materialization produces; its digest is the materialization revision. `support`
 * covers only what decides delivery: limits, the reuse gate and the stored profiles. */
type MaterializationResolution =
  | {
      readonly kind: 'valid';
      readonly fingerprint: string;
      readonly support: string;
      readonly targets: Readonly<Record<string, readonly MaterializationTarget[]>>;
    }
  | { readonly kind: 'invalid'; readonly reason: string };

/** Deterministic JSON: sorted object keys, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** An inherited axis is only known per Source, so it is checked there rather than here. */
const exceedsLimits = ({ width, height }: RenditionRequest, limits: RenditionLimits) =>
  !withinLimits(
    typeof width === 'number' ? width : 1,
    typeof height === 'number' ? height : 1,
    limits
  );

function resolveType(
  type: string,
  entries: readonly Readonly<Record<string, unknown>>[],
  limits: RenditionLimits
): readonly MaterializationTarget[] | string {
  const positions = new Map<string, number>();
  const targets: MaterializationTarget[] = [];
  for (const [index, entry] of entries.entries()) {
    const position = index + 1;
    const normalized = normalizeRenditionRequest(entry);
    if (normalized.kind === 'invalid')
      return messages.invalidMaterialization(type, position, normalized.reason);
    const { request } = normalized;
    if (exceedsLimits(request, limits))
      return messages.invalidMaterialization(type, position, messages.exceedsProcessingLimits);
    const identity = canonicalJson({ fit: 'none', ...request });
    const first = positions.get(identity);
    if (first !== undefined) return messages.duplicateMaterialization(type, position, first);
    positions.set(identity, position);
    targets.push({ identity, request });
  }
  return targets.sort((a, b) => order(a.identity, b.identity));
}

/** Activation-time owner of materialization configuration: parses every entry with the shared
 * Rendition request parser, rejects malformed, unsupported or duplicate equivalent entries, and
 * fingerprints only the targets, processing limits, reuse gate and stored profiles. */
export function resolveMaterialization(input: {
  readonly types: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  readonly limits: RenditionLimits;
  readonly reuse: ReuseQualityGate;
}): MaterializationResolution {
  const targets: Record<string, readonly MaterializationTarget[]> = {};
  for (const type of Object.keys(input.types).sort(order)) {
    const resolved = resolveType(type, input.types[type] ?? [], input.limits);
    if (typeof resolved === 'string') return { kind: 'invalid', reason: resolved };
    targets[type] = resolved;
  }
  const support = {
    limits: input.limits,
    profiles: [...materializationProfiles].sort(order),
    reuse: input.reuse,
  };
  const relevant = {
    ...support,
    targets: Object.fromEntries(
      Object.entries(targets)
        .filter(([, list]) => list.length > 0)
        .map(([type, list]) => [type, list.map((target) => target.identity)])
    ),
  };
  return {
    kind: 'valid',
    fingerprint: canonicalJson(relevant),
    support: canonicalJson(support),
    targets,
  };
}
