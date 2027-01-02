import type { Owner } from '../lifecycle/index.js';
import type { PictureCropPixels, PictureCropResult } from './contract/picture-crop.js';
import {
  type Candidate,
  type CandidateIntent,
  type PictureCropRegion,
  type SourceFacts,
  type SourceOutcome,
  type SourcePolicy,
  type SourceState,
  temporaryInputExpiry,
} from './contract.js';
import { maxGainMapJpegPixels } from './processing-rules.js';
import { resolvePictureCrop } from './picture-crop.js';

export const unavailable = { kind: 'unavailable' } as const;
export const validRevision = (value: string) =>
  typeof value === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(value);
export const owns = (owner: Owner, state: SourceState | null): state is SourceState =>
  !!state &&
  owner.namespace === state.asset.owner.namespace &&
  owner.subject === state.asset.owner.subject;

export const reject = (reason: string): SourceOutcome => ({ kind: 'rejected', reason });
export const result = (candidate: Candidate): SourceOutcome => ({
  kind: 'candidate',
  candidate: structuredClone(candidate),
});
/** Ends a candidate that can never become a Source, which also reclaims its bytes. */
export function refuse(candidate: Candidate, reason: string): SourceOutcome {
  candidate.status = 'rejected';
  candidate.reason = reason;
  return result(candidate);
}
export const sameIntent = (a: CandidateIntent, b: CandidateIntent) =>
  a.operation === b.operation &&
  a.expectedSourceSetRevision === b.expectedSourceSetRevision &&
  a.targetSourceId === b.targetSourceId;
const sameRegion = (a: PictureCropRegion, b: PictureCropRegion) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
export const nonterminal = (candidate: Candidate) =>
  !['accepted', 'rejected', 'cancelled'].includes(candidate.status);

export function policyRejection(facts: SourceFacts, policy: SourcePolicy): string | undefined {
  const p = policy.admission;
  if (!p.sourceModels.includes(facts.model)) return 'unsupported-source-model';
  if (facts.byteLength > p.maxBytes) return 'encoded-size-limit';
  if (
    facts.width < 1 ||
    facts.height < 1 ||
    facts.width > p.maxAxis ||
    facts.height > p.maxAxis ||
    facts.width * facts.height > p.maxPixels
  )
    return 'geometry-limit';
  if (p.squareSize && (facts.width !== p.squareSize || facts.height !== p.squareSize))
    return 'noncanonical-picture';
  return undefined;
}

// Facts already use displayed dimensions. Compare integer cross-products and the
// configured decimal exactly so the inclusive boundary does not depend on rounding.
function similarAspectRatios(facts: readonly SourceFacts[], tolerance: number): boolean {
  const first = facts[0];
  if (!first) return true;
  let smallest = first,
    largest = first;
  for (const fact of facts) {
    if (BigInt(fact.width) * BigInt(smallest.height) < BigInt(smallest.width) * BigInt(fact.height))
      smallest = fact;
    if (BigInt(fact.width) * BigInt(largest.height) > BigInt(largest.width) * BigInt(fact.height))
      largest = fact;
  }
  const [decimal = '0', exponent = '0'] = tolerance.toString().split('e');
  const places = (decimal.split('.')[1]?.length ?? 0) - Number(exponent);
  const numerator = BigInt(decimal.replace('.', '')) * 10n ** BigInt(Math.max(0, -places));
  const denominator = 10n ** BigInt(Math.max(0, places));
  const upper = BigInt(largest.width) * BigInt(smallest.height);
  const lower = BigInt(smallest.width) * BigInt(largest.height);
  return (upper - lower) * denominator <= lower * numerator;
}

export function supportsSourceOperation(
  policy: SourcePolicy,
  operation: Candidate['operation'],
  assetType: string
): boolean {
  if (!policy.operations.includes(operation)) return false;
  if (operation === 'replace-set') return assetType === 'picture';
  if (operation === 'replace-one') return assetType !== 'picture';
  return true;
}

export function acceptanceRejection(
  state: SourceState,
  current: Candidate,
  facts: SourceFacts,
  policy: SourcePolicy,
  now: number
): string | undefined {
  if (Date.parse(current.expiresAt) <= now) return 'candidate-expired';
  return (
    policyRejection(facts, policy) ??
    (similarAspectRatios(
      [...state.sources.map((source) => source.facts), facts],
      policy.aspectRatioTolerance
    )
      ? undefined
      : 'aspect-ratio-limit')
  );
}

export function sourcesToRetire(sources: SourceState['sources'], current: Candidate) {
  switch (current.operation) {
    case 'replace-set':
      return sources;
    case 'replace-one': {
      const target = sources.find((source) => source.sourceId === current.targetSourceId);
      return target ? [target] : undefined;
    }
    default:
      return [];
  }
}

export function candidateAdmissionRejection(
  state: SourceState,
  input: CandidateIntent,
  policy: SourcePolicy,
  now: number
): string | undefined {
  if (input.expectedSourceSetRevision !== state.sourceSetRevision) return 'source-set-conflict';
  if (
    input.operation === 'replace-one' &&
    !state.sources.some((source) => source.sourceId === input.targetSourceId)
  )
    return 'unavailable-source';
  if (
    (input.operation === 'replace-set'
      ? 1
      : state.sources.length + (input.operation === 'add' ? 1 : 0)) > policy.maxActiveSources
  )
    return 'source-count-limit';
  if (
    state.candidates.filter((c) => nonterminal(c) && Date.parse(c.expiresAt) > now).length >=
    policy.maxCandidates
  )
    return 'candidate-count-limit';
  return undefined;
}

/** A temporary picture has any shape within its own byte limit. Its crop must still meet the
 * canonical picture rules, so types without those take none. */
export const temporaryPolicy = (policy: SourcePolicy): SourcePolicy | undefined =>
  policy.admission.squareSize === undefined
    ? undefined
    : {
        ...policy,
        admission: {
          sourceModels: policy.admission.sourceModels,
          maxBytes: policy.temporaryInput.maxBytes,
          // The highest limit of any model; `exceedsCropPixels` holds each model to its own.
          maxPixels: maxGainMapJpegPixels,
          maxAxis: maxGainMapJpegPixels,
          ignoreAppendedData: true,
        },
      };

export function reserveUpload(found: Candidate, digest: string, temporary: boolean, now: number) {
  if (found.digest && found.digest !== digest) return reject('byte-digest-conflict');
  if (found.status !== 'awaiting-bytes' && found.status !== 'inspecting') return result(found);
  if (found.status === 'inspecting' && Boolean(found.temporary) !== temporary)
    return reject('candidate-intent-conflict');
  if (Date.parse(found.expiresAt) <= now) return refuse(found, 'candidate-expired');
  if (temporary && temporaryInputExpiry(found) <= now)
    return refuse(found, 'temporary-input-expired');
  found.digest = digest;
  found.status = 'inspecting';
  if (temporary) found.temporary = {};
  return result(found);
}

export function reserveCrop(
  found: Candidate,
  region: PictureCropRegion,
  now: number
): { readonly outcome: SourceOutcome; readonly pixels?: PictureCropPixels } {
  const { facts, region: prior } = found.temporary ?? {};
  if (!facts || !['awaiting-crop', 'ready', 'accepted'].includes(found.status))
    return { outcome: reject('candidate-not-ready') };
  if (prior && !sameRegion(prior, region)) return { outcome: reject('candidate-crop-conflict') };
  if (found.status !== 'awaiting-crop') return { outcome: result(found) };
  if (temporaryInputExpiry(found) <= now)
    return { outcome: refuse(found, 'temporary-input-expired') };
  const pixels = resolvePictureCrop(facts, region);
  if (!pixels) return { outcome: reject('invalid-crop') };
  found.temporary = { facts, region };
  return { outcome: result(found), pixels };
}

export type UsableCrop =
  | { readonly kind: 'usable'; readonly facts: SourceFacts; readonly bytes: Uint8Array }
  | { readonly kind: 'unusable'; readonly reason: string };

export function checkCrop(crop: PictureCropResult, policy: SourcePolicy): UsableCrop {
  if (crop.kind === 'output-limit-exceeded')
    return { kind: 'unusable', reason: 'encoded-size-limit' };
  if (crop.kind === 'processing-limit-exceeded')
    return { kind: 'unusable', reason: 'geometry-limit' };
  if (crop.kind !== 'cropped') return { kind: 'unusable', reason: crop.kind };
  const reason = policyRejection(crop.facts, policy);
  return reason
    ? { kind: 'unusable', reason }
    : { kind: 'usable', facts: crop.facts, bytes: crop.bytes };
}
