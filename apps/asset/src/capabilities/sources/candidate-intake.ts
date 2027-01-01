import { Clock, Data, Effect } from 'effect';
import type { CommandContext, Owner } from '../lifecycle/index.js';
import type { PictureCropPixels, PictureCropPort } from './contract/picture-crop.js';
import {
  type AnimationLimits,
  type Candidate,
  type MandatoryInspectionPort,
  type SourceBytesPort,
  type SourceFacts,
  SourceFailure,
  type SourceOutcome,
  type SourcePolicy,
  type SourceState,
  type SourceStorePort,
  type SourcesPort,
  type SourceUpload,
} from './contract.js';
import {
  acceptanceRejection,
  candidateAdmissionRejection,
  checkCrop,
  nonterminal,
  owns,
  policyRejection,
  refuse,
  reject,
  reserveCrop,
  reserveUpload,
  result,
  sameIntent,
  sourcesToRetire,
  supportsSourceOperation,
  temporaryPolicy,
  unavailable,
  type UsableCrop,
  validRevision,
} from './candidate-rules.js';
import { isGainMapJpeg, maxGainMapJpegPixels, maxHdrSourcePixels } from './processing-rules.js';
import { withoutHdrModels } from './policy.js';
import { animationWithinLimits } from './rendition-motion.js';

export { owns, unavailable, validRevision } from './candidate-rules.js';

class UploadCancelledError extends Data.TaggedError('UploadCancelledError')<{
  readonly message: string;
}> {}

interface UploadPurpose {
  readonly temporary: boolean;
  readonly animationLimits?: AnimationLimits;
  /** The policy the bytes themselves must meet, or nothing when the type takes none. */
  readonly admits: (policy: SourcePolicy) => SourcePolicy | undefined;
  /** Records the verified bytes, or names why they cannot be used. */
  readonly settle: (candidate: Candidate, facts: SourceFacts) => string | undefined;
}

const sourceUpload: UploadPurpose = {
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

type Selection = Parameters<SourceStorePort['transact']>[3];

/** Owns the full Source candidate lifecycle: proposal, direct or temporary upload, crop,
 * acceptance and cancellation. */
export function candidateIntake({
  revision,
  types,
  animationLimits,
  store,
  storage,
  inspection,
  crops,
}: {
  readonly revision: string;
  readonly types: Readonly<Record<string, SourcePolicy>>;
  readonly animationLimits: AnimationLimits;
  readonly store: SourceStorePort;
  readonly storage: SourceBytesPort;
  readonly inspection: MandatoryInspectionPort;
  readonly crops: PictureCropPort;
}): Pick<
  SourcesPort,
  'create' | 'status' | 'cancel' | 'upload' | 'uploadTemporary' | 'crop' | 'accept'
> {
  const modify = (
    owner: Owner,
    assetId: string,
    activeRevision: string | null,
    change: (state: SourceState) => SourceOutcome,
    context?: CommandContext,
    selection?: Selection
  ) =>
    store.transact<SourceOutcome>(
      assetId,
      activeRevision,
      (state) => ({
        state,
        result: owns(owner, state) ? change(state) : unavailable,
        cleanupContext: context,
      }),
      selection
    );
  const transactCandidate = <A>(
    owner: Owner,
    assetId: string,
    id: string,
    denied: A,
    change: (state: SourceState, candidate: Candidate) => A,
    activeRevision: string | null = null,
    context?: CommandContext
  ) =>
    store.transact<A>(
      assetId,
      activeRevision,
      (state) => {
        if (!owns(owner, state)) return { state, result: denied, cleanupContext: context };
        const found = state.candidates.find((c) => c.candidateId === id);
        if (!found) return { state, result: denied, cleanupContext: context };
        const wasPending = nonterminal(found);
        const outcome = change(state, found);
        if (wasPending && !nonterminal(found)) state.nonterminalCandidateCount--;
        return { state, result: outcome, cleanupContext: context };
      },
      { candidateId: id }
    );
  const candidate = (
    owner: Owner,
    assetId: string,
    id: string,
    change: (state: SourceState, candidate: Candidate) => SourceOutcome,
    activeRevision: string | null = null,
    context?: CommandContext
  ) => transactCandidate(owner, assetId, id, unavailable, change, activeRevision, context);
  const policyOf = (assetId: string) =>
    store.transact(assetId, null, (state) => ({
      state,
      result: state ? types[state.asset.assetType] : undefined,
    }));

  const uploadCandidate = Effect.fnUntraced(function* (
    purpose: UploadPurpose,
    owner: Owner,
    assetId: string,
    id: string,
    bytes: SourceUpload,
    context?: CommandContext
  ) {
    const authorized = yield* candidate(owner, assetId, id, (_state, found) => result(found));
    if (authorized.kind !== 'candidate') return authorized;
    const configured = yield* policyOf(assetId);
    if (!configured) return unavailable;
    const policy = purpose.admits(configured);
    if (!policy) return reject('unsupported-operation');
    const input = yield* receive(bytes, policy.admission.maxBytes);
    if (!input) return reject('encoded-size-limit');
    const uploadedAt = yield* Clock.currentTimeMillis;
    const reserved = yield* candidate(
      owner,
      assetId,
      id,
      (_state, found) => reserveUpload(found, input.digest, purpose.temporary, uploadedAt),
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
    return yield* candidate(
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

  const temporaryUpload: UploadPurpose = {
    temporary: true,
    animationLimits,
    admits: temporaryPolicy,
    settle: (found, facts) => {
      if (
        facts.model === 'animated-hdr-pq-avif' &&
        facts.animation &&
        !animationWithinLimits(facts, animationLimits)
      )
        return 'geometry-limit';
      if (!crops.supports(facts)) return 'unsupported-source-model';
      found.temporary = { facts };
      found.status = 'awaiting-crop';
      return undefined;
    },
  };

  const cropStored = (
    candidateId: string,
    facts: SourceFacts,
    pixels: PictureCropPixels,
    size: number,
    policy: SourcePolicy
  ) => {
    if (
      facts.width * facts.height >
        (isGainMapJpeg(facts) ? maxGainMapJpegPixels : maxHdrSourcePixels) ||
      (facts.model === 'animated-hdr-pq-avif' &&
        facts.animation !== undefined &&
        !animationWithinLimits(facts, animationLimits))
    )
      return Effect.succeed<UsableCrop>({ kind: 'unusable', reason: 'unsupported-source-model' });
    const maxOutputFrames =
      facts.model === 'animated-hdr-pq-avif'
        ? Math.min(
            animationLimits.maxAnimationFrames,
            Math.floor(animationLimits.maxAnimationPixels / (size * size))
          )
        : 1;
    if (facts.model === 'animated-hdr-pq-avif' && maxOutputFrames < 2)
      return Effect.succeed<UsableCrop>({ kind: 'unusable', reason: 'encoded-size-limit' });
    return Effect.scoped(
      Effect.gen(function* () {
        const picture = yield* Effect.acquireRelease(
          storage.readCandidate(candidateId),
          (opened) => opened.close(),
          { interruptible: true }
        );
        return checkCrop(
          yield* crops.crop({
            bytes: picture.bytes,
            facts,
            pixels,
            size,
            maxOutputBytes: policy.admission.maxBytes,
            maxOutputFrames,
          }),
          policy
        );
      })
    ).pipe(
      Effect.catchTag('SourceFailure', (failure) =>
        failure.persistent
          ? Effect.succeed<UsableCrop>({ kind: 'unusable', reason: 'invalid-image' })
          : Effect.fail(failure)
      )
    );
  };

  return {
    create: Effect.fn('asset.sources.create')(function* (owner, assetId, input) {
      if (
        !validRevision(input.expectedSourceSetRevision) ||
        typeof input.idempotencyKey !== 'string' ||
        !/^[\x21-\x7e]{1,128}$/.test(input.idempotencyKey) ||
        !['add', 'replace-one', 'replace-set'].includes(input.operation) ||
        (input.operation === 'replace-one') !==
          (typeof input.targetSourceId === 'string' && input.targetSourceId.length > 0)
      )
        return reject('malformed-candidate');
      const now = yield* Clock.currentTimeMillis;
      const candidateId = `candidate_${crypto.randomUUID()}`;
      const sourceId = `source_${crypto.randomUUID()}`;
      const context = input.context ?? {
        occurrence: { source: 'https://wallpaperdb/asset/authors', id: crypto.randomUUID() },
      };
      return yield* modify(
        owner,
        assetId,
        revision,
        (state) => {
          const old = state.candidates.find((c) => c.idempotencyKey === input.idempotencyKey);
          if (old) return sameIntent(old, input) ? result(old) : reject('idempotency-conflict');
          const policy = types[state.asset.assetType];
          if (!policy || !supportsSourceOperation(policy, input.operation, state.asset.assetType))
            return reject('unsupported-operation');
          const refusal = candidateAdmissionRejection(state, input, policy, now);
          if (refusal) return reject(refusal);
          const created: Candidate = {
            ...input,
            candidateId,
            sourceId,
            context,
            status: 'awaiting-bytes',
            expiresAt: new Date(now + policy.retention.candidateMs).toISOString(),
            orphanExpiresAt: new Date(now + policy.retention.candidateMs).toISOString(),
            temporaryExpiresAt: new Date(now + policy.temporaryInput.abandonedMs).toISOString(),
            layout: 'asset-layout-1',
          };
          state.candidates.push(created);
          state.nonterminalCandidateCount++;
          return result(created);
        },
        undefined,
        {
          idempotencyKey: input.idempotencyKey,
          pendingAfter: new Date(now).toISOString(),
          pendingLimit: Math.max(...Object.values(types).map((p) => p.maxCandidates)),
        }
      );
    }),
    status: (owner, assetId, id) => candidate(owner, assetId, id, (_state, found) => result(found)),
    cancel: (owner, assetId, id, context) =>
      candidate(
        owner,
        assetId,
        id,
        (_state, found) => {
          if (found.status === 'accepted') return reject('already-accepted');
          found.status = 'cancelled';
          return result(found);
        },
        null,
        context
      ),
    upload: Effect.fn('asset.sources.upload')(function* (owner, assetId, id, bytes, context) {
      return yield* uploadCandidate(sourceUpload, owner, assetId, id, bytes, context);
    }),
    uploadTemporary: Effect.fn('asset.sources.upload-temporary')(
      function* (owner, assetId, id, bytes, context) {
        return yield* uploadCandidate(temporaryUpload, owner, assetId, id, bytes, context);
      }
    ),
    crop: Effect.fn('asset.sources.crop')(function* (owner, assetId, id, region, context) {
      const now = yield* Clock.currentTimeMillis;
      const { outcome: reserved, pixels } = yield* transactCandidate(
        owner,
        assetId,
        id,
        { outcome: unavailable },
        (_state, found) => reserveCrop(found, region, now),
        null,
        context
      );
      if (reserved.kind !== 'candidate' || reserved.candidate.status !== 'awaiting-crop')
        return reserved;
      const facts = reserved.candidate.temporary?.facts;
      const policy = yield* policyOf(assetId);
      const size = policy?.admission.squareSize;
      if (!facts || !policy || size === undefined || !pixels) return unavailable;
      const crop = yield* cropStored(id, facts, pixels, size, policy);
      if (crop.kind === 'usable') yield* storage.put(id, crop.bytes, crop.facts.digest, 'crop');
      return yield* candidate(
        owner,
        assetId,
        id,
        (_state, found) => {
          // The Owner may have cancelled, or a repeated request finished first.
          if (found.status !== 'awaiting-crop') return result(found);
          if (crop.kind === 'unusable') return refuse(found, crop.reason);
          found.facts = crop.facts;
          found.status = 'ready';
          return result(found);
        },
        null,
        context
      );
    }),
    accept: Effect.fn('asset.sources.accept')(function* (owner, assetId, id, intent) {
      if (!validRevision(intent.expectedSourceSetRevision)) return reject('malformed-candidate');
      const ready = yield* candidate(owner, assetId, id, (_state, found) =>
        sameIntent(found, intent) ? result(found) : reject('candidate-intent-conflict')
      );
      if (ready.kind !== 'candidate' || ready.candidate.status === 'accepted') return ready;
      const found = ready.candidate;
      if (found.status !== 'ready' || !found.facts) return reject('candidate-not-ready');
      yield* storage.prepare(
        id,
        found.sourceId,
        assetId,
        found.facts,
        found.temporary ? 'crop' : 'input'
      );
      const now = yield* Clock.currentTimeMillis;
      const context = intent.context ??
        found.context ?? {
          occurrence: { source: 'https://wallpaperdb/asset/authors', id: crypto.randomUUID() },
        };

      function acceptReadyCandidate(
        state: SourceState,
        current: Candidate,
        facts: SourceFacts,
        policy: SourcePolicy
      ) {
        const reason = acceptanceRejection(state, current, facts, policy, now);
        if (reason) {
          current.status = 'rejected';
          state.nonterminalCandidateCount--;
          current.reason = reason;
          return { state, result: result(current), cleanupContext: context };
        }
        if (state.sourceSetRevision !== intent.expectedSourceSetRevision)
          return { state, result: reject('source-set-conflict') };
        const retired = sourcesToRetire(state.sources, current);
        if (!retired) return { state, result: reject('unavailable-source') };
        if (state.sources.length - retired.length + 1 > policy.maxActiveSources)
          return { state, result: reject('source-count-limit') };
        if (retired.length > 0) {
          state.sources = state.sources.filter(
            (source) => !retired.some((prior) => prior.sourceId === source.sourceId)
          );
          if (retired.some((prior) => prior.sourceId === state.defaultSourceId))
            state.defaultSourceId = current.sourceId;
        }
        state.sources.push({
          sourceId: current.sourceId,
          facts,
          layout: current.layout,
        });
        state.defaultSourceId ??= current.sourceId;
        const analysed =
          state.initialAnalysisSourceId === null && state.asset.assetType === 'wallpaper';
        state.initialAnalysisSourceId ??= current.sourceId;
        state.sourceSetRevision = (BigInt(state.sourceSetRevision) + 1n).toString();
        state.deliveryRevision = (BigInt(state.deliveryRevision) + 1n).toString();
        current.status = 'accepted';
        state.nonterminalCandidateCount--;
        current.sourceSetRevision = state.sourceSetRevision;
        return {
          state,
          result: result(current),
          cleanupContext: context,
          ...(analysed
            ? {
                analysisInput: {
                  analysisInputId: `analysis_${crypto.randomUUID()}`,
                  sourceId: current.sourceId,
                  purpose: 'wallpaper-colors' as const,
                  context,
                },
              }
            : {}),
          ...(retired.length > 0
            ? {
                retirements: retired.map((source) => ({
                  sourceId: source.sourceId,
                  evidenceExpiresAt: new Date(now + policy.retention.evidenceMs).toISOString(),
                })),
              }
            : {}),
          confirmation: {
            context,
            id: `source-accepted:${current.sourceId}`,
            applicationId: state.asset.applicationId,
            assetId,
            assetType: state.asset.assetType,
            candidateId: id,
            sourceId: current.sourceId,
            defaultSourceId: state.defaultSourceId,
            initialAnalysisSourceId: state.initialAnalysisSourceId,
            sourceSetRevision: state.sourceSetRevision,
            deliveryRevision: state.deliveryRevision,
          },
        };
      }

      return yield* store.transact<SourceOutcome>(
        assetId,
        revision,
        (state) => {
          if (!owns(owner, state)) return { state, result: unavailable };
          const current = state.candidates.find((c) => c.candidateId === id);
          if (!current) return { state, result: unavailable };
          if (current.status === 'accepted') return { state, result: result(current) };
          if (current.status !== 'ready' || !current.facts)
            return { state, result: reject('candidate-not-ready') };
          const policy = types[state.asset.assetType];
          if (!policy) return { state, result: reject('unsupported-type') };
          if (!supportsSourceOperation(policy, current.operation, state.asset.assetType))
            return { state, result: reject('unsupported-operation') };
          return acceptReadyCandidate(state, current, current.facts, policy);
        },
        { candidateId: id }
      );
    }),
  };
}
