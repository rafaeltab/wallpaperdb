import { Clock, Data, Effect, Layer } from 'effect';
import type { Owner, CommandContext } from '../lifecycle/index.js';
import {
  Sources,
  SourceStore,
  SourceBytes,
  MaterializedBytes,
  MandatoryInspection,
  RenditionProcessor,
  SourceFailure,
  sourceCandidatePageSize,
  type Rendition,
  type RenditionOutcome,
  type SourceChangeOutcome,
  type SourceState,
  type SourcesPort,
  type SourceStorePort,
  type MaterializedRendition,
  type RenditionRead,
  type RenditionRequest,
  type ReuseQualityGate,
  type RenditionLimits,
  type SourcePolicy,
} from './contract.js';
import { PictureCrop } from './contract/picture-crop.js';
import { candidateIntake, owns, unavailable, validRevision } from './candidate-intake.js';
import { resolveHdrCropAnimationLimits } from './hdr-qualification.js';
import {
  describePolicy,
  resolveRenditionLimits,
  resolveReuseQualityGate,
  resolveSourceOperations,
} from './policy.js';
import { generatedOutputs, plannedJob } from './generated-validator.js';
import { protectedReads } from './protected-read.js';
import { animationCollapsed, processingFactsMatch } from './processing-facts.js';
import {
  decideRendition,
  validatorKnown,
  type ProcessingPlan,
  type RenditionDecision,
} from './rendition-planning.js';

class SourceInvariantError extends Data.TaggedError('SourceInvariantError')<{
  readonly message: string;
}> {}

const validOwner = (owner: Owner) =>
  [owner.namespace, owner.subject].every(
    (v) =>
      typeof v === 'string' &&
      new TextEncoder().encode(v).length > 0 &&
      new TextEncoder().encode(v).length <= 256
  );

function changeActiveSourceSet(
  state: SourceState,
  sourceId: string,
  operation: 'select-default' | 'withdraw',
  now: number,
  evidenceMs: number,
  context: CommandContext | undefined
): ReturnType<Parameters<SourceStorePort['transact']>[2]> & { result: SourceChangeOutcome } {
  if (operation === 'withdraw') {
    if (state.sources.length === 1)
      return { state, result: { kind: 'rejected', reason: 'last-source-withdrawal' } };
    if (state.defaultSourceId === sourceId)
      return { state, result: { kind: 'rejected', reason: 'default-source-withdrawal' } };
    state.sources = state.sources.filter((source) => source.sourceId !== sourceId);
  } else if (state.defaultSourceId === sourceId) {
    return {
      state,
      result: {
        kind: 'changed',
        sourceSetRevision: state.sourceSetRevision,
        deliveryRevision: state.deliveryRevision,
        defaultSourceId: sourceId,
      },
    };
  } else state.defaultSourceId = sourceId;
  state.sourceSetRevision = (BigInt(state.sourceSetRevision) + 1n).toString();
  state.deliveryRevision = (BigInt(state.deliveryRevision) + 1n).toString();
  if (!state.defaultSourceId)
    throw new SourceInvariantError({ message: 'Active Source set requires a Default' });
  return {
    state,
    result: {
      kind: 'changed',
      sourceSetRevision: state.sourceSetRevision,
      deliveryRevision: state.deliveryRevision,
      defaultSourceId: state.defaultSourceId,
    },
    cleanupContext: context,
    ...(operation === 'withdraw'
      ? { retirement: { sourceId, evidenceExpiresAt: new Date(now + evidenceMs).toISOString() } }
      : {}),
  };
}

function candidateHistoryEnd(candidates: SourceState['candidates'], cursor: string | undefined) {
  if (cursor === undefined) return candidates.length;
  if (typeof cursor !== 'string' || new TextEncoder().encode(cursor).length > 256) return undefined;
  const split = cursor.indexOf(':');
  const position = cursor.slice(0, split);
  const index = Number(position);
  if (
    split < 1 ||
    !/^(0|[1-9][0-9]*)$/.test(position) ||
    !Number.isSafeInteger(index) ||
    candidates[index]?.candidateId !== cursor.slice(split + 1)
  )
    return undefined;
  return index;
}

function sourceCandidatePage(state: SourceState, cursor: string | undefined) {
  if (state.candidatePage)
    return state.candidatePage.valid
      ? { candidates: state.candidates, nextCandidateCursor: state.candidatePage.nextCursor }
      : undefined;
  const end = candidateHistoryEnd(state.candidates, cursor);
  if (end === undefined) return undefined;
  // Appending history preserves existing index/identity cursors.
  const start = Math.max(0, end - sourceCandidatePageSize);
  const next = start > 0 ? state.candidates[start] : undefined;
  return {
    candidates: state.candidates.slice(start, end).reverse(),
    nextCandidateCursor: next ? `${start}:${next.candidateId}` : undefined,
  };
}

function protectedSourceFor(decision: RenditionDecision): string | undefined {
  if (decision.kind === 'exact' || decision.kind === 'stored') return decision.rendition.sourceId;
  return decision.kind === 'process' ? decision.plan.sourceId : undefined;
}
/** A stored rendition whose bytes or processing failed; delivery continues without it. */
interface UnsuitableStored {
  readonly kind: 'unsuitable-stored';
  readonly materializedId: string;
}
const readExpired = () =>
  new SourceFailure({ operation: 'deliver', cause: 'read-expired', bound: 'deadline' });
const unsuitable = (materializedId: string, reason: string) =>
  Effect.logWarning('Stored rendition unsuitable; trying another input', {
    materializedId,
    reason,
  }).pipe(Effect.as({ kind: 'unsuitable-stored', materializedId } satisfies UnsuitableStored));
/** Falls back from a stored input unless the request's deadline or shutdown ended the work. */
const unsuitableStored = (materializedId: string) => (error: SourceFailure) =>
  error.bound ? Effect.fail(error) : unsuitable(materializedId, error.operation);
/** Output from a stored input that cannot be served is that input's fault: the Source may fit. */
const servableFromStored =
  (materializedId: string) =>
  (outcome: RenditionOutcome): Effect.Effect<RenditionOutcome | UnsuitableStored> =>
    outcome.kind === 'output-limit-exceeded' || outcome.kind === 'unsupported'
      ? unsuitable(materializedId, outcome.kind)
      : Effect.succeed(outcome);

export function sourcesLayer(configuration: {
  readonly revision: string;
  readonly types: Readonly<Record<string, SourcePolicy>>;
  readonly readLifetimeMs?: number;
  readonly renditionLimits?: Partial<RenditionLimits>;
  readonly reuseQualityGate?: Partial<ReuseQualityGate>;
  /** Generated outputs whose digests are kept to check held ones, at a few hundred bytes each. */
  readonly rememberedOutputs?: number;
}) {
  const operations = resolveSourceOperations(configuration);
  const renditionLimits = resolveRenditionLimits(configuration.renditionLimits);
  const animationLimits = resolveHdrCropAnimationLimits(renditionLimits);
  const reuseGate = resolveReuseQualityGate(configuration.reuseQualityGate);
  return Layer.effect(
    Sources,
    Effect.gen(function* () {
      const store = yield* SourceStore;
      const storage = yield* SourceBytes;
      const materializedBytes = yield* MaterializedBytes;
      const inspection = yield* MandatoryInspection;
      const processor = yield* RenditionProcessor;
      const crops = yield* PictureCrop;
      const scope = yield* Effect.scope;
      const lifetimeMs = operations.readLifetimeMs;
      const generated = generatedOutputs(
        processor,
        renditionLimits.maxOutputBytes,
        configuration.rememberedOutputs ?? 10_000
      );
      const {
        protection,
        release: releaseRead,
        open: openProtected,
      } = protectedReads({ releaseRead: store.releaseRead, storage, lifetimeMs, scope });
      const intake = candidateIntake({
        revision: configuration.revision,
        types: configuration.types,
        animationLimits,
        store,
        storage,
        inspection,
        crops,
      });
      const deliverExact = Effect.fnUntraced(function* (
        readId: string,
        assetId: string,
        rendition: Rendition,
        bytes: boolean,
        startedAt: number
      ): Effect.fn.Return<RenditionOutcome, SourceFailure> {
        if (!bytes) return { kind: 'rendition', rendition };
        const body = yield* openProtected(readId, assetId, rendition.sourceId, startedAt);
        if (!body) return yield* readExpired();
        return { kind: 'rendition', rendition, body };
      });
      const deliverProcessed = Effect.fnUntraced(function* (
        readId: string,
        assetId: string,
        plan: ProcessingPlan,
        read: { readonly bytes: boolean; readonly knownValidators?: 'any' | readonly string[] },
        startedAt: number
      ): Effect.fn.Return<RenditionOutcome, SourceFailure> {
        if (!read.bytes)
          return {
            kind: 'rendition',
            rendition: {
              sourceId: plan.sourceId,
              mimeType: plan.mimeType,
              extension: plan.format,
            },
          };
        const job = plannedJob(assetId, plan, renditionLimits.maxOutputBytes);
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const release = releaseRead(readId);
            const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
            if (elapsed >= lifetimeMs) {
              yield* release;
              return yield* readExpired();
            }
            const processed = yield* restore(
              processor.process({ ...job, readExpiresAt: startedAt + lifetimeMs })
            ).pipe(Effect.onExit(() => release));
            if (processed.kind === 'output-limit-exceeded')
              return { kind: 'output-limit-exceeded' } as const;
            if (animationCollapsed(processed.facts, plan, renditionLimits.maxOutputBytes)) {
              yield* processed.close();
              return { kind: 'unsupported' } as const;
            }
            if (!processingFactsMatch(processed.facts, plan, renditionLimits.maxOutputBytes)) {
              yield* processed.close();
              return yield* new SourceFailure({
                operation: 'deliver',
                cause: 'invalid-processing-facts',
                persistent: true,
              });
            }
            const rendition = yield* generated.describe(
              plan.deliveryRevision,
              job,
              processed.facts
            );
            if (validatorKnown(read.knownValidators, rendition.validator)) {
              yield* processed.close();
              return { kind: 'not-modified', rendition } as const;
            }
            yield* restore(Effect.void).pipe(Effect.onInterrupt(() => processed.close()));
            return {
              kind: 'rendition',
              rendition,
              body: { bytes: processed.bytes, close: processed.close },
            } as const;
          })
        );
      });
      const changeSource = Effect.fn('asset.sources.change')(function* (
        owner: Owner,
        assetId: string,
        sourceId: string,
        expectedRevision: string,
        operation: 'select-default' | 'withdraw',
        context?: CommandContext
      ) {
        if (!validRevision(expectedRevision))
          return { kind: 'rejected', reason: 'malformed-source-change' } as const;
        const now = yield* Clock.currentTimeMillis;
        return yield* store.transact<SourceChangeOutcome>(
          assetId,
          configuration.revision,
          (state) => {
            if (!owns(owner, state)) return { state, result: unavailable };
            const policy = configuration.types[state.asset.assetType];
            if (!policy || state.asset.assetType !== 'wallpaper')
              return { state, result: { kind: 'rejected', reason: 'unsupported-operation' } };
            if (state.sourceSetRevision !== expectedRevision)
              return { state, result: { kind: 'rejected', reason: 'source-set-conflict' } };
            if (!state.sources.some((source) => source.sourceId === sourceId))
              return { state, result: { kind: 'rejected', reason: 'unavailable-source' } };
            return changeActiveSourceSet(
              state,
              sourceId,
              operation,
              now,
              policy.retention.evidenceMs,
              context
            );
          }
        );
      });
      /** Serves verified stored bytes under the provenance Source's read protection. HEAD omits
       * the validator and length, which hold only once the stored bytes verify. */
      const deliverStored = Effect.fnUntraced(function* (
        readId: string,
        assetId: string,
        decision: Extract<RenditionDecision, { readonly kind: 'stored' }>,
        read: RenditionRead,
        startedAt: number
      ): Effect.fn.Return<RenditionOutcome | UnsuitableStored, SourceFailure> {
        const { rendition, materialized } = decision;
        if (!read.bytes)
          return {
            kind: 'rendition',
            rendition: {
              sourceId: rendition.sourceId,
              mimeType: rendition.mimeType,
              extension: rendition.extension,
            },
          };
        const release = releaseRead(readId);
        const remainingMs = lifetimeMs - ((yield* Clock.currentTimeMillis) - startedAt);
        if (remainingMs <= 0) {
          yield* release;
          return yield* readExpired();
        }
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const opened = yield* restore(
              materializedBytes.read(assetId, materialized, remainingMs)
            ).pipe(
              Effect.onError(() => release),
              Effect.map((body) => ({ body })),
              Effect.catch(unsuitableStored(materialized.materializedId))
            );
            if (!('body' in opened)) return opened;
            const close = () => opened.body.close().pipe(Effect.ensuring(release));
            if (validatorKnown(read.knownValidators, rendition.validator)) {
              yield* close();
              return { kind: 'not-modified', rendition } as const;
            }
            yield* opened.body.closed.pipe(Effect.ensuring(release), Effect.forkIn(scope));
            return {
              kind: 'rendition',
              rendition,
              body: { bytes: opened.body.bytes, close },
            } as const;
          })
        );
      });
      const deliverOnce = Effect.fnUntraced(function* (
        assetId: string,
        request: RenditionRequest,
        read: RenditionRead,
        excluded: ReadonlySet<string>,
        startedAt: number
      ): Effect.fn.Return<RenditionOutcome | UnsuitableStored, SourceFailure> {
        const readId = crypto.randomUUID();
        const decision = yield* store.transact(
          assetId,
          null,
          (state) => {
            const decision = generated.confirmHeld(
              assetId,
              read,
              decideRendition(
                state,
                request,
                read.knownValidators,
                renditionLimits,
                startedAt,
                processor.qualification,
                { gate: reuseGate, excluded }
              )
            );
            const protectedSourceId = read.bytes ? protectedSourceFor(decision) : undefined;
            // Public delivery only reads; a null state keeps it off the persistence path.
            return {
              state: null,
              result: decision,
              ...(protectedSourceId
                ? { readProtection: protection(readId, protectedSourceId, startedAt) }
                : {}),
            };
          },
          { includeInspections: true, includeMaterialized: true }
        );
        if (decision.kind === 'exact')
          return yield* deliverExact(readId, assetId, decision.rendition, read.bytes, startedAt);
        if (decision.kind === 'stored')
          return yield* deliverStored(readId, assetId, decision, read, startedAt);
        if (decision.kind !== 'process') return decision;
        const processed = deliverProcessed(readId, assetId, decision.plan, read, startedAt);
        const stored: MaterializedRendition | undefined = decision.plan.input;
        return yield* stored
          ? processed.pipe(
              Effect.flatMap(servableFromStored(stored.materializedId)),
              Effect.catch(unsuitableStored(stored.materializedId))
            )
          : processed;
      });
      return Sources.of({
        ...intake,
        selectDefault: (owner, assetId, sourceId, revision, context) =>
          changeSource(owner, assetId, sourceId, revision, 'select-default', context),
        withdraw: (owner, assetId, sourceId, revision, context) =>
          changeSource(owner, assetId, sourceId, revision, 'withdraw', context),
        policy: (owner, type) => {
          const policy = Object.hasOwn(configuration.types, type)
            ? configuration.types[type]
            : undefined;
          return Effect.succeed(
            validOwner(owner) && policy
              ? describePolicy(policy, configuration, renditionLimits)
              : unavailable
          );
        },
        list: (owner, assetId, cursor) =>
          store.transact<Effect.Success<ReturnType<SourcesPort['list']>>>(
            assetId,
            null,
            (state) => {
              if (!owns(owner, state)) return { state, result: unavailable };
              const page = sourceCandidatePage(state, cursor);
              if (!page) return { state, result: unavailable };
              const { candidates, nextCandidateCursor } = page;
              return {
                state,
                result: {
                  kind: 'found' as const,
                  asset: {
                    assetId,
                    assetType: state.asset.assetType,
                    sources: state.sources,
                    candidates,
                    hasPendingCandidates: state.nonterminalCandidateCount > 0,
                    ...(nextCandidateCursor ? { nextCandidateCursor } : {}),
                    defaultSourceId: state.defaultSourceId,
                    sourceSetRevision: state.sourceSetRevision,
                    deliveryRevision: state.deliveryRevision,
                  },
                },
              };
            },
            { cursor }
          ),
        original: Effect.fn('asset.sources.original')(function* (owner, assetId, sourceId) {
          const readId = crypto.randomUUID();
          const startedAt = yield* Clock.currentTimeMillis;
          const facts = yield* store.transact(assetId, null, (state) => {
            const facts = owns(owner, state)
              ? state.sources.find((s) => s.sourceId === sourceId)?.facts
              : undefined;
            return {
              state,
              result: facts,
              ...(facts ? { readProtection: protection(readId, sourceId, startedAt) } : {}),
            };
          });
          if (!facts) return unavailable;
          const body = yield* openProtected(readId, assetId, sourceId, startedAt);
          return body ? { kind: 'original' as const, facts, ...body } : unavailable;
        }),
        deliver: Effect.fn('asset.sources.deliver')(function* (assetId, request, read) {
          const excluded = new Set<string>();
          // Fallback attempts share the request's read lifetime.
          const startedAt = yield* Clock.currentTimeMillis;
          for (;;) {
            const outcome = yield* deliverOnce(assetId, request, read, excluded, startedAt);
            if (outcome.kind !== 'unsuitable-stored') return outcome;
            excluded.add(outcome.materializedId);
          }
        }),
      });
    })
  );
}
