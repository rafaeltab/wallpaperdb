import { Clock, Effect, Layer } from 'effect';
import {
  protectedReads,
  resolveSourceOperations,
  SourceBytes,
  SourceFailure,
  SourceStore,
} from '../sources/index.js';
import { AnalysisInputs, AnalysisInputStore, type AnalysisRead } from './contract.js';

export function analysisInputsLayer(options: { readonly readLifetimeMs?: number } = {}) {
  const { readLifetimeMs: lifetimeMs } = resolveSourceOperations(options);
  return Layer.effect(
    AnalysisInputs,
    Effect.gen(function* () {
      const store = yield* AnalysisInputStore;
      const { releaseRead } = yield* SourceStore;
      const storage = yield* SourceBytes;
      const scope = yield* Effect.scope;
      const reads = protectedReads({ releaseRead, storage, lifetimeMs, scope });
      return {
        inspect: Effect.fn('asset.analysis-inputs.inspect')(function* (purpose, analysisInputId) {
          const now = yield* Clock.currentTimeMillis;
          return yield* store.admit({ purpose, analysisInputId, now });
        }),
        open: Effect.fn('asset.analysis-inputs.open')(function* (purpose, analysisInputId) {
          const now = yield* Clock.currentTimeMillis;
          const readId = crypto.randomUUID();
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              // A commit nobody waited for would leave its protection until expiry.
              const admitted = yield* store.admit({
                purpose,
                analysisInputId,
                now,
                protection: { readId, expiresAt: now + lifetimeMs },
              });
              if (admitted.kind !== 'available') return admitted;
              const { input } = admitted;
              return yield* restore(reads.open(readId, input.assetId, input.sourceId, now)).pipe(
                Effect.onInterrupt(() => reads.release(readId)),
                Effect.flatMap((body) =>
                  body
                    ? Effect.succeed<AnalysisRead>({ kind: 'opened', input, ...body })
                    : Effect.fail(
                        new SourceFailure({
                          operation: 'open-analysis-input',
                          cause: 'read-expired',
                          bound: 'deadline',
                        })
                      )
                ),
                Effect.catchTag('SourceFailure', (failure) =>
                  failure.missing
                    ? Effect.logError('Admitted analysis input has no stored bytes', {
                        'analysis.input_id': analysisInputId,
                        'asset.id': input.assetId,
                        'source.id': input.sourceId,
                        cause: failure.cause,
                      }).pipe(Effect.as<AnalysisRead>({ kind: 'unavailable' }))
                    : Effect.fail(failure)
                )
              );
            })
          );
        }),
      };
    })
  );
}
