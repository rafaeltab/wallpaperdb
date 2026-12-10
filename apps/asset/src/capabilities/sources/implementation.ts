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
  type Candidate,
  type CandidateIntent,
  type Rendition,
  type RenditionOutcome,
  type SourceOutcome,
  type SourceChangeOutcome,
  type SourceState,
  type SourceFacts,
  type SourcesPort,
  type SourceStorePort,
  type MaterializedRendition,
  type RenditionRead,
  type RenditionRequest,
  type ReuseQualityGate,
  type RenditionLimits,
  type SourcePolicy,
} from './contract.js';
import {
  resolveRenditionLimits,
  resolveReuseQualityGate,
  resolveSourceOperations,
} from './policy.js';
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
class UploadCancelledError extends Data.TaggedError('UploadCancelledError')<{
  readonly message: string;
}> {}
const unavailable = { kind: 'unavailable' } as const;
const nonterminal = (candidate: Candidate) =>
  !['accepted', 'rejected', 'cancelled'].includes(candidate.status);
const reject = (reason: string): SourceOutcome => ({ kind: 'rejected', reason });
const result = (candidate: Candidate): SourceOutcome => ({
  kind: 'candidate',
  candidate: structuredClone(candidate),
});
const owns = (owner: Owner, state: SourceState | null): state is SourceState =>
  !!state &&
  owner.namespace === state.asset.owner.namespace &&
  owner.subject === state.asset.owner.subject;
const validOwner = (owner: Owner) =>
  [owner.namespace, owner.subject].every(
    (v) =>
      typeof v === 'string' &&
      new TextEncoder().encode(v).length > 0 &&
      new TextEncoder().encode(v).length <= 256
  );
const validRevision = (value: string) =>
  typeof value === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(value);
const sameIntent = (a: CandidateIntent, b: CandidateIntent) =>
  a.operation === b.operation &&
  a.expectedSourceSetRevision === b.expectedSourceSetRevision &&
  a.targetSourceId === b.targetSourceId;
function policyRejection(facts: SourceFacts, policy: SourcePolicy): string | undefined {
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
function supportsSourceOperation(
  policy: SourcePolicy,
  operation: Candidate['operation'],
  assetType: string
): boolean {
  if (!policy.operations.includes(operation)) return false;
  if (operation === 'replace-set') return assetType === 'picture';
  if (operation === 'replace-one') return assetType !== 'picture';
  return true;
}

function acceptanceRejection(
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

function sourcesToRetire(sources: SourceState['sources'], current: Candidate) {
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
    ...(operation === 'withdraw'
      ? {
          cleanupContext: context,
          retirement: {
            sourceId,
            evidenceExpiresAt: new Date(now + evidenceMs).toISOString(),
          },
        }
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

function candidateAdmissionRejection(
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
    state.candidates.filter(
      (c) =>
        !['accepted', 'rejected', 'cancelled'].includes(c.status) && Date.parse(c.expiresAt) > now
    ).length >= policy.maxCandidates
  )
    return 'candidate-count-limit';
  return undefined;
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
}) {
  const operations = resolveSourceOperations(configuration);
  const renditionLimits = resolveRenditionLimits(configuration.renditionLimits);
  const reuseGate = resolveReuseQualityGate(configuration.reuseQualityGate);
  return Layer.effect(
    Sources,
    Effect.gen(function* () {
      const store = yield* SourceStore;
      const storage = yield* SourceBytes;
      const materializedBytes = yield* MaterializedBytes;
      const inspection = yield* MandatoryInspection;
      const processor = yield* RenditionProcessor;
      const scope = yield* Effect.scope;
      const lifetimeMs = operations.readLifetimeMs;
      const protection = (readId: string, sourceId: string, startedAt: number) => ({
        readId,
        sourceId,
        expiresAt: new Date(startedAt + lifetimeMs).toISOString(),
      });
      const releaseRead = (readId: string) =>
        store.releaseRead(readId).pipe(
          Effect.catch((error) =>
            Effect.logError('Read protection release remains bounded by its recorded expiry', {
              operation: error.operation,
              cause: error.cause,
            })
          )
        );
      /** Opens recorded read-protected bytes, or yields undefined once the finite reservation
       * expired. The reservation is released when the stream closes or opening fails. */
      const openProtected = Effect.fnUntraced(function* (
        readId: string,
        assetId: string,
        sourceId: string,
        startedAt: number
      ) {
        const release = releaseRead(readId);
        const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
        if (elapsed >= lifetimeMs) {
          yield* release;
          return undefined;
        }
        const opened = yield* storage
          .read(sourceId, assetId, Math.min(lifetimeMs, lifetimeMs - elapsed))
          .pipe(Effect.onError(() => release));
        if ((yield* Clock.currentTimeMillis) >= startedAt + lifetimeMs) {
          yield* opened.close().pipe(Effect.ensuring(release));
          return undefined;
        }
        yield* opened.closed.pipe(Effect.ensuring(release), Effect.forkIn(scope));
        return {
          bytes: opened.bytes,
          close: () => opened.close().pipe(Effect.ensuring(release)),
        };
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
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const release = releaseRead(readId);
            const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
            if (elapsed >= lifetimeMs) {
              yield* release;
              return yield* readExpired();
            }
            const processed = yield* restore(
              processor.process({
                assetId,
                sourceId: plan.sourceId,
                sourceFacts: plan.sourceFacts,
                ...(plan.input ? { input: plan.input } : {}),
                path: plan.path,
                format: plan.format,
                mimeType: plan.mimeType,
                width: plan.width,
                height: plan.height,
                framing: plan.framing,
                contentWidth: plan.contentWidth,
                contentHeight: plan.contentHeight,
                ...(plan.padding !== undefined ? { padding: plan.padding } : {}),
                motion: plan.motion,
                range: plan.range,
                gamut: plan.gamut,
                depth: plan.depth,
                alpha: plan.alpha,
                gamutOperation: plan.gamutOperation,
                alphaOperation: plan.alphaOperation,
                maxOutputBytes: renditionLimits.maxOutputBytes,
                readExpiresAt: startedAt + lifetimeMs,
              })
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
            const validator = [
              plan.deliveryRevision,
              plan.sourceId,
              ...(plan.input ? [plan.input.materializedId] : []),
              `${processed.facts.width}x${processed.facts.height}`,
              processed.facts.digest,
            ].join('.');
            const rendition: Rendition = {
              sourceId: plan.sourceId,
              ...(plan.input ? { materializedId: plan.input.materializedId } : {}),
              validator,
              mimeType: processed.facts.mimeType,
              extension: processed.facts.format,
              byteLength: processed.facts.byteLength,
              facts: processed.facts,
            };
            if (validatorKnown(read.knownValidators, validator)) {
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
      const modify = (
        owner: Owner,
        assetId: string,
        revision: string | null,
        change: (state: SourceState) => SourceOutcome,
        context?: CommandContext,
        selection?: Parameters<typeof store.transact>[3]
      ) =>
        store.transact<SourceOutcome>(
          assetId,
          revision,
          (state) => ({
            state,
            result: owns(owner, state) ? change(state) : unavailable,
            cleanupContext: context,
          }),
          selection
        );
      const candidate = (
        owner: Owner,
        assetId: string,
        id: string,
        change: (state: SourceState, candidate: Candidate) => SourceOutcome,
        revision: string | null = null,
        context?: CommandContext
      ) =>
        modify(
          owner,
          assetId,
          revision,
          (state) => {
            const found = state.candidates.find((c) => c.candidateId === id);
            if (!found) return unavailable;
            const wasPending = nonterminal(found);
            const outcome = change(state, found);
            if (wasPending && !nonterminal(found)) state.nonterminalCandidateCount--;
            return outcome;
          },
          context,
          { candidateId: id }
        );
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
            const decision = decideRendition(
              state,
              request,
              read.knownValidators,
              renditionLimits,
              startedAt,
              processor.qualification,
              { gate: reuseGate, excluded }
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
        selectDefault: (owner, assetId, sourceId, revision) =>
          changeSource(owner, assetId, sourceId, revision, 'select-default'),
        withdraw: (owner, assetId, sourceId, revision, context) =>
          changeSource(owner, assetId, sourceId, revision, 'withdraw', context),
        policy: (owner, type) => {
          const selected = Object.hasOwn(configuration.types, type)
            ? configuration.types[type]
            : undefined;
          return Effect.succeed(
            validOwner(owner) && selected
              ? { kind: 'policy', policy: selected, revision: configuration.revision }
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
            configuration.revision,
            (state) => {
              const old = state.candidates.find((c) => c.idempotencyKey === input.idempotencyKey);
              if (old) return sameIntent(old, input) ? result(old) : reject('idempotency-conflict');
              const policy = configuration.types[state.asset.assetType];
              if (
                !policy ||
                !supportsSourceOperation(policy, input.operation, state.asset.assetType)
              )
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
              pendingLimit: Math.max(
                ...Object.values(configuration.types).map((p) => p.maxCandidates)
              ),
            }
          );
        }),
        status: (owner, assetId, id) =>
          candidate(owner, assetId, id, (_state, found) => result(found)),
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
          const authorized = yield* candidate(owner, assetId, id, (_state, found) => result(found));
          if (authorized.kind !== 'candidate') return authorized;
          const selected = yield* store.transact(assetId, null, (state) => ({
            state,
            result: state ? configuration.types[state.asset.assetType] : undefined,
          }));
          if (!selected) return unavailable;
          const input = yield* Effect.tryPromise({
            try: async (signal) => {
              const chunks: Uint8Array[] = [];
              let size = 0;
              for await (const chunk of bytes) {
                if (signal.aborted) throw new UploadCancelledError({ message: 'Upload cancelled' });
                size += chunk.byteLength;
                if (size > selected.admission.maxBytes) return null;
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
          if (!input) return reject('encoded-size-limit');
          const uploadedAt = yield* Clock.currentTimeMillis;
          const reserved = yield* candidate(
            owner,
            assetId,
            id,
            (_state, found) => {
              if (found.digest && found.digest !== input.digest)
                return reject('byte-digest-conflict');
              if (
                found.status === 'accepted' ||
                found.status === 'ready' ||
                found.status === 'cancelled' ||
                found.status === 'rejected'
              )
                return result(found);
              if (Date.parse(found.expiresAt) <= uploadedAt) {
                found.status = 'rejected';
                found.reason = 'candidate-expired';
                return result(found);
              }
              found.digest = input.digest;
              found.status = 'inspecting';
              return result(found);
            },
            null,
            context
          );
          if (reserved.kind !== 'candidate' || reserved.candidate.status !== 'inspecting')
            return reserved;
          yield* storage.put(id, input.buffer, input.digest);
          const inspected = yield* inspection.inspect(id, selected);
          return yield* candidate(
            owner,
            assetId,
            id,
            (_state, found) => {
              if (found.status !== 'inspecting') return result(found);
              const facts =
                inspected.kind === 'verified'
                  ? {
                      ...inspected.facts,
                      digest: input.digest,
                      byteLength: input.buffer.byteLength,
                    }
                  : undefined;
              const reason =
                inspected.kind === 'rejected'
                  ? inspected.reason
                  : facts
                    ? policyRejection(facts, selected)
                    : 'inspection-failed';
              if (reason) {
                found.status = 'rejected';
                found.reason = reason;
              } else {
                found.facts = facts;
                found.status = 'ready';
              }
              return result(found);
            },
            null,
            context
          );
        }),
        accept: Effect.fn('asset.sources.accept')(function* (owner, assetId, id, intent) {
          if (!validRevision(intent.expectedSourceSetRevision))
            return reject('malformed-candidate');
          const ready = yield* candidate(owner, assetId, id, (_state, found) =>
            sameIntent(found, intent) ? result(found) : reject('candidate-intent-conflict')
          );
          if (ready.kind !== 'candidate' || ready.candidate.status === 'accepted') return ready;
          const found = ready.candidate;
          if (found.status !== 'ready' || !found.facts) return reject('candidate-not-ready');
          yield* storage.prepare(id, found.sourceId, assetId, found.facts);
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
            configuration.revision,
            (state) => {
              if (!owns(owner, state)) return { state, result: unavailable };
              const current = state.candidates.find((c) => c.candidateId === id);
              if (!current) return { state, result: unavailable };
              if (current.status === 'accepted') return { state, result: result(current) };
              if (current.status !== 'ready' || !current.facts)
                return { state, result: reject('candidate-not-ready') };
              const policy = configuration.types[state.asset.assetType];
              if (!policy) return { state, result: reject('unsupported-type') };
              if (!supportsSourceOperation(policy, current.operation, state.asset.assetType))
                return { state, result: reject('unsupported-operation') };
              return acceptReadyCandidate(state, current, current.facts, policy);
            },
            { candidateId: id }
          );
        }),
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
