import { Clock, Data, Effect } from 'effect';
import type { CommandContext, Owner } from '../lifecycle/index.js';
import {
  type CandidateChanges,
  policyRejection,
  refuse,
  reject,
  result,
  unavailable,
} from './candidate-changes.js';
import {
  type Candidate,
  type MandatoryInspectionPort,
  type SourceBytesPort,
  type SourceFacts,
  SourceFailure,
  type SourcePolicy,
  type SourceUpload,
  temporaryInputExpiry,
} from './contract.js';
import { withoutHdrModels } from './policy.js';

class UploadCancelledError extends Data.TaggedError('UploadCancelledError')<{
  readonly message: string;
}> {}

/** What the uploaded bytes are for. */
interface UploadPurpose {
  readonly temporary: boolean;
  readonly animationLimits?: {
    readonly maxAnimationFrames: number;
    readonly maxAnimationPixels: number;
  };
  /** The policy the bytes themselves must meet, or nothing when the type takes none. */
  readonly admits: (policy: SourcePolicy) => SourcePolicy | undefined;
  /** Records the verified bytes, or names why they cannot be used. */
  readonly settle: (candidate: Candidate, facts: SourceFacts) => string | undefined;
}

const receive = (bytes: SourceUpload, maxBytes: number) =>
  Effect.tryPromise({
    try: async (signal) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of bytes) {
        if (signal.aborted) throw new UploadCancelledError({ message: 'Upload cancelled' });
        size += chunk.byteLength;
        if (size > maxBytes) return null;
        chunks.push(chunk);
      }
      const buffer = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.length;
      }
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
      return {
        buffer,
        digest: Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join(''),
      };
    },
    catch: (cause) => new SourceFailure({ operation: 'receive-bytes', cause }),
  }).pipe(Effect.onInterrupt(() => Effect.sync(bytes.cancel)));

function reserve(found: Candidate, digest: string, temporary: boolean, now: number) {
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

export function candidateUpload({
  changes,
  storage,
  inspection,
  types,
}: {
  readonly changes: CandidateChanges;
  readonly storage: SourceBytesPort;
  readonly inspection: MandatoryInspectionPort;
  readonly types: Readonly<Record<string, SourcePolicy>>;
}) {
  return Effect.fnUntraced(function* (
    purpose: UploadPurpose,
    owner: Owner,
    assetId: string,
    id: string,
    bytes: SourceUpload,
    context?: CommandContext
  ) {
    const authorized = yield* changes.candidate(owner, assetId, id, (_state, found) =>
      result(found)
    );
    if (authorized.kind !== 'candidate') return authorized;
    const configured = yield* changes.policyOf(assetId, types);
    if (!configured) return unavailable;
    const policy = purpose.admits(configured);
    if (!policy) return reject('unsupported-operation');
    const input = yield* receive(bytes, policy.admission.maxBytes);
    if (!input) return reject('encoded-size-limit');
    const uploadedAt = yield* Clock.currentTimeMillis;
    const reserved = yield* changes.candidate(
      owner,
      assetId,
      id,
      (_state, found) => reserve(found, input.digest, purpose.temporary, uploadedAt),
      null,
      context
    );
    if (reserved.kind !== 'candidate' || reserved.candidate.status !== 'inspecting')
      return reserved;
    yield* storage.put(id, input.buffer, input.digest);
    const inspected = yield* inspection.inspect(
      id,
      policy,
      purpose.animationLimits ? { animationLimits: purpose.animationLimits } : undefined
    );
    return yield* changes.candidate(
      owner,
      assetId,
      id,
      (_state, found) => {
        if (found.status !== 'inspecting') return result(found);
        if (inspected.kind === 'rejected') return refuse(found, inspected.reason);
        const facts = {
          ...inspected.facts,
          digest: input.digest,
          byteLength: input.buffer.byteLength,
        };
        const reason = policyRejection(facts, policy) ?? purpose.settle(found, facts);
        return reason ? refuse(found, reason) : result(found);
      },
      null,
      context
    );
  });
}

export const sourceUpload: UploadPurpose = {
  temporary: false,
  // Canonical pictures take HDR only as Asset's own crop, which carries nothing private.
  admits: (policy) =>
    policy.admission.squareSize === undefined ? policy : withoutHdrModels(policy),
  settle: (found, facts) => {
    found.facts = facts;
    found.status = 'ready';
    return undefined;
  },
};
