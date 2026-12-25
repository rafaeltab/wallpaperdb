import { Clock, Data, Effect, Layer } from 'effect';
import {
  decideMaterialization,
  MaterializedBytes,
  MaterializedRecords,
  processingFactsMatch,
  type RenditionLimits,
  RenditionProcessor,
  type RenditionProcessorPort,
  resolveRenditionLimits,
  SourceFailure,
  type SourceState,
  SourceStore,
} from '../sources/index.js';
import {
  Materialization,
  type MaterializationConfiguration,
  MaterializationFailure,
  MaterializationStore,
  type MaterializationWork,
  type TargetOutcome,
  type TargetReport,
} from './contract.js';

type MaterializationDecision = ReturnType<typeof decideMaterialization>;
type Generate = Extract<MaterializationDecision, { readonly kind: 'generate' }> & {
  readonly generatedId: string;
};
type Process = RenditionProcessorPort['process'];
type Planned =
  | Exclude<MaterializationDecision, { readonly kind: 'pending' | 'generate' }>
  | Generate;
class StagedOutputLimitError extends Data.TaggedError('StagedOutputLimitError')<{
  readonly message: string;
}> {}
/** A technical failure that another attempt may not repeat. */
const transient = { kind: 'transient' } as const;
type Transient = typeof transient;
/** SHA-256 of the canonical resolved plan, as lowercase hexadecimal. */
const identify = (resolvedPlan: string) =>
  Effect.promise(async () =>
    Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(resolvedPlan))
    ).toString('hex')
  );
/** Obsolete outputs retired by one run; more leave the work unfinished for another run. */
const retirementBatch = 16;
const fromSources = (operation: string) => (cause: SourceFailure) =>
  new MaterializationFailure({
    operation,
    cause,
    ...(cause.bound === 'shutdown' ? { bound: 'shutdown' as const } : {}),
  });

export function makeMaterializationLayer(
  configuration: MaterializationConfiguration,
  limits?: Partial<RenditionLimits>
) {
  const resolvedLimits = resolveRenditionLimits(limits);
  return Layer.effect(
    Materialization,
    Effect.gen(function* () {
      const store = yield* MaterializationStore;
      const sources = yield* SourceStore;
      const processor = yield* RenditionProcessor;
      const bytes = yield* MaterializedBytes;
      const records = yield* MaterializedRecords;
      const { revision } = configuration;

      const currentState = (assetId: string) =>
        sources
          .transact(assetId, null, (state) => ({ state: null, result: state }), {
            includeInspections: true,
            includeMaterialized: true,
          })
          .pipe(Effect.mapError(fromSources('read-sources')));

      /** Fences the bytes of writes whose Source left the Asset: their identity names that Source,
       * so they can never become eligible. Writes of active Sources stay pending. */
      const reclaimOrphans = Effect.fnUntraced(function* (
        work: MaterializationWork,
        state: SourceState | null
      ) {
        const reclaimed: string[] = [];
        for (const write of yield* store.pendingWrites(work)) {
          const recorded = state?.materialized?.some(
            (item) => item.materializedId === write.materializedId
          );
          if (recorded) reclaimed.push(write.materializedId);
          else if (!state?.sources.some((source) => source.sourceId === write.sourceId)) {
            yield* bytes
              .reclaim(work.assetId, write.materializedId)
              .pipe(Effect.mapError(fromSources('reclaim-orphan')));
            reclaimed.push(write.materializedId);
          }
        }
        return reclaimed;
      });

      const readAll = (stream: AsyncIterable<Uint8Array>) =>
        Effect.tryPromise({
          try: async () => {
            const chunks: Uint8Array[] = [];
            let size = 0;
            for await (const chunk of stream) {
              size += chunk.byteLength;
              if (size > resolvedLimits.maxOutputBytes)
                throw new StagedOutputLimitError({
                  message: 'Staged rendition exceeded the configured output limit',
                });
              chunks.push(chunk);
            }
            return Buffer.concat(chunks);
          },
          catch: (cause) => new SourceFailure({ operation: 'read-output', cause }),
        });

      /** Durable bytes and verified facts precede the record, which fences current state. */
      const generate = Effect.fnUntraced(function* (
        work: MaterializationWork,
        decision: Generate,
        process: Process
      ) {
        const { plan, generatedId } = decision;
        yield* store.renew(work);
        const now = yield* Clock.currentTimeMillis;
        const processed = yield* process({
          ...plan,
          assetId: work.assetId,
          maxOutputBytes: resolvedLimits.maxOutputBytes,
          readExpiresAt: now + resolvedLimits.timeoutMs,
          storedProfile: decision.profile,
        });
        if (processed.kind === 'output-limit-exceeded')
          return { kind: 'failed', reason: 'output-limit-exceeded' } as const;
        const output = yield* readAll(processed.bytes).pipe(Effect.ensuring(processed.close()));
        const { facts } = processed;
        if (!processingFactsMatch(facts, plan, resolvedLimits.maxOutputBytes))
          return { kind: 'failed', reason: 'output-mismatch' } as const;
        yield* store.writing(work, { sourceId: plan.sourceId, materializedId: generatedId });
        yield* bytes.put(work.assetId, generatedId, output, facts.digest);
        const recorded = yield* records.record(work.assetId, {
          materializedId: generatedId,
          sourceId: plan.sourceId,
          sourceDigest: plan.sourceFacts.digest,
          profileRevision: decision.profile,
          facts,
          provenance: decision.provenance,
        });
        if (recorded === 'recorded' || recorded === 'replayed')
          return {
            kind: 'materialized',
            sourceId: plan.sourceId,
            materializedId: generatedId,
          } as const;
        if (recorded !== 'unavailable')
          return { kind: 'failed', reason: 'identity-conflict' } as const;
        // The Source left the Asset after selection; its output must not outlive the refusal.
        yield* bytes.reclaim(work.assetId, generatedId);
        return { kind: 'inapplicable', reason: 'source-withdrawn' } as const;
      });

      /** One target's outcome; a technical failure that may pass on retry is `transient`. */
      const reconcileTarget = (
        work: MaterializationWork,
        state: SourceState,
        decision: Planned,
        process: Process
      ): Effect.Effect<TargetOutcome | Transient, MaterializationFailure> => {
        if (decision.kind !== 'generate') return Effect.succeed(decision);
        const { plan, generatedId } = decision;
        if (state.materialized?.some((item) => item.materializedId === generatedId))
          return Effect.succeed({
            kind: 'materialized',
            sourceId: plan.sourceId,
            materializedId: generatedId,
          });
        return generate(work, decision, process).pipe(
          Effect.catchTag('SourceFailure', (failure) =>
            failure.bound === 'shutdown'
              ? Effect.fail(fromSources('generate')(failure))
              : Effect.succeed(
                  failure.persistent
                    ? ({ kind: 'failed', reason: 'processing' } as const)
                    : transient
                )
          )
        );
      };

      const plan = (state: SourceState, now: number) =>
        (configuration.targets[state.asset.assetType] ?? []).map((target) => ({
          target: target.identity,
          decision: decideMaterialization(
            state,
            target.request,
            resolvedLimits,
            processor.qualification,
            now
          ),
        }));

      /** Withdraws outputs of active Sources that no target of this run produces from
       * eligibility. Their bytes stay, so a stale run can never delete an identity a newer run
       * records again; a later record reuses them and Source cleanup fences them. Each run
       * retires a bounded batch; `unfinished` asks for another run. */
      const retireObsolete = Effect.fnUntraced(function* (
        work: MaterializationWork,
        state: SourceState,
        wanted: ReadonlySet<string>
      ) {
        const obsolete = (state.materialized ?? [])
          .map((item) => item.materializedId)
          .filter((id) => !wanted.has(id));
        const retired = yield* store.retire(work, revision, obsolete.slice(0, retirementBatch));
        return {
          retired: retired.map((write) => write.materializedId),
          unfinished: obsolete.length > retired.length,
        };
      });

      /** Reconciles every planned target, naming the writes each settles in `settled`. */
      const reconcileTargets = Effect.fnUntraced(function* (
        work: MaterializationWork,
        state: SourceState,
        decisions: ReturnType<typeof plan>,
        settled: string[]
      ) {
        const process = yield* processor.forAsset(work.assetId);
        const reports: TargetReport[] = [];
        const wanted = new Set<string>();
        let retry = false;
        for (const { target, decision: planned } of decisions) {
          if (planned.kind === 'pending') continue;
          const decision: Planned =
            planned.kind === 'generate'
              ? { ...planned, generatedId: yield* identify(planned.resolvedPlan) }
              : planned;
          if (decision.kind === 'generate') wanted.add(decision.generatedId);
          const outcome = yield* reconcileTarget(work, state, decision, process);
          if (outcome.kind === 'transient') {
            retry = true;
            reports.push({ target, outcome: { kind: 'failed', reason: 'processing' } });
            continue;
          }
          reports.push({ target, outcome });
          if (outcome.kind === 'materialized') settled.push(outcome.materializedId);
          if (outcome.kind === 'inapplicable' && decision.kind === 'generate')
            settled.push(decision.generatedId);
        }
        return { reports, retry, wanted };
      }, Effect.scoped);

      const reconcile = Effect.fnUntraced(function* (work: MaterializationWork) {
        const state = yield* currentState(work.assetId);
        const settled = yield* reclaimOrphans(work, state);
        if (!state || state.sources.length === 0) {
          yield* store.finished(work, revision, { reports: [], settled });
          return 'completed' as const;
        }
        const now = yield* Clock.currentTimeMillis;
        const decisions = plan(state, now);
        const waiting = decisions.flatMap(({ decision }) =>
          decision.kind === 'pending' ? [decision.retryAt] : []
        );
        if (waiting.length > 0) {
          // Never sooner than a second, so a claim never spins on the same Asset.
          yield* store.deferred(work, Math.max(now + 1000, Math.min(...waiting)));
          return 'deferred' as const;
        }
        const { reports, retry, wanted } = yield* reconcileTargets(work, state, decisions, settled);
        if (retry) {
          yield* store.failed(work, revision, { reports, settled: [...new Set(settled)] });
          return 'failed' as const;
        }
        // A failed replacement keeps every earlier output until a later run succeeds.
        const failed = reports.some((report) => report.outcome.kind === 'failed');
        const { retired, unfinished } = failed
          ? { retired: [], unfinished: false }
          : yield* retireObsolete(work, state, wanted);
        // A retired output stays pending, so Source cleanup still finds its bytes.
        const kept = settled.filter((id) => !retired.includes(id));
        const settlement = { reports, settled: [...new Set(kept)], unfinished };
        yield* store.finished(work, revision, settlement);
        return failed ? ('failed' as const) : ('completed' as const);
      });

      return Materialization.of({
        report: Effect.fn('asset.materialization.report')(function* (assetId) {
          yield* Effect.annotateCurrentSpan({ 'asset.id': assetId });
          return yield* store.outcomes(assetId);
        }),
        run: Effect.fn('asset.materialization.run')(function* (limit) {
          let completed = 0,
            failed = 0;
          for (let index = 0; index < Math.max(1, Math.min(100, Math.floor(limit))); index++) {
            const [work] = yield* store.claim(revision, 1);
            if (!work) break;
            const result = yield* reconcile(work).pipe(
              Effect.catchTag('MaterializationFailure', (error) =>
                error.bound === 'shutdown'
                  ? Effect.fail(error)
                  : store.failed(work, revision).pipe(Effect.as('failed' as const))
              ),
              Effect.withSpan('asset.materialization.reconcile', {
                attributes: {
                  'asset.id': work.assetId,
                  'application.id': work.applicationId,
                  'event.delivery_attempt': work.attempts,
                  'materialization.generation': work.generation,
                  'materialization.lease_id': work.leaseId,
                  ...(work.context
                    ? {
                        'event.causation_id': work.context.occurrence.id,
                        'event.causation_source': work.context.occurrence.source,
                      }
                    : {}),
                  ...(work.context?.correlationId
                    ? { 'event.correlation_id': work.context.correlationId }
                    : {}),
                },
              })
            );
            if (result === 'completed') completed++;
            else if (result === 'failed') failed++;
          }
          return { completed, failed };
        }),
      });
    })
  );
}
