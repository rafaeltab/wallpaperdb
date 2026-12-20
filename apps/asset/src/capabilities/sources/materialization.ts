import { createHash } from 'node:crypto';
import type { RenditionLimits, RenditionRequest, ReuseQualityGate } from './contract.js';
import * as messages from './messages.js';
import { normalizeRenditionRequest } from './rendition-request.js';
import { materializationProfiles } from './rendition-reuse.js';

/** One configured materialization target. The identity is the canonical request: long axis
 * names, every default explicit (omitted fit is `none`), sorted keys and integer dimensions. */
export interface MaterializationTarget {
  readonly identity: string;
  readonly request: RenditionRequest;
}
/** The activated materialization targets, per Asset type, and the revision of every setting
 * that changes what materialization produces. */
export interface ActiveMaterialization {
  readonly revision: string;
  readonly targets: Readonly<Record<string, readonly MaterializationTarget[]>>;
}
export type MaterializationResolution =
  | ({ readonly kind: 'valid' } & ActiveMaterialization)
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

function exceedsLimits(request: RenditionRequest, limits: RenditionLimits) {
  const { width, height } = request;
  return (
    (typeof width === 'number' && width > limits.maxWidth) ||
    (typeof height === 'number' && height > limits.maxHeight) ||
    (typeof width === 'number' && typeof height === 'number' && width * height > limits.maxPixels)
  );
}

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
 * computes a revision over only the targets, processing limits, reuse gate and stored profiles. */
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
  const relevant = {
    limits: input.limits,
    profiles: [...materializationProfiles].sort(order),
    reuse: input.reuse,
    targets: Object.fromEntries(
      Object.entries(targets)
        .filter(([, list]) => list.length > 0)
        .map(([type, list]) => [type, list.map((target) => target.identity)])
    ),
  };
  return {
    kind: 'valid',
    revision: createHash('sha256').update(canonicalJson(relevant)).digest('hex'),
    targets,
  };
}
