import { Cause, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { BulkGeneration } from '../../capabilities/bulk-generation/index.js';

export class BulkGenerationHealth extends Context.Service<
  BulkGenerationHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.bulk-generation.BulkGenerationHealth') {}

/** Plans one claimed plan at a time. Durable planning state survives every failure. */
export function bulkGenerationWorkerLayer(options: {
  readonly pollMs: number;
  readonly shutdownTimeoutMs: number;
}) {
  return Layer.effect(
    BulkGenerationHealth,
    Effect.gen(function* () {
      const bulkGeneration = yield* BulkGeneration;
      const accepting = yield* Ref.make(true),
        alive = yield* Ref.make(true),
        healthy = yield* Ref.make(true);
      const worker = yield* Effect.gen(function* () {
        while (yield* Ref.get(accepting)) {
          const progressed = yield* bulkGeneration.advance().pipe(
            Effect.tap(() => Ref.set(healthy, true)),
            Effect.map((result) => result.progressed),
            Effect.catch((error) =>
              Effect.logError(
                'Bulk generation planning remains durable while a dependency is unavailable',
                { operation: error.operation },
                Cause.fail(error)
              ).pipe(Effect.andThen(Ref.set(healthy, false)), Effect.as(false))
            )
          );
          // Continue immediately while plans remain; otherwise poll.
          if (!progressed) yield* Effect.sleep(options.pollMs);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Bulk generation planning worker stopped', cause)
        ),
        Effect.ensuring(Ref.set(alive, false)),
        Effect.forkScoped
      );
      yield* Effect.addFinalizer(() =>
        Ref.set(accepting, false).pipe(
          Effect.andThen(
            Fiber.await(worker).pipe(
              Effect.interruptible,
              Effect.timeoutOrElse({
                duration: options.shutdownTimeoutMs,
                orElse: () => Fiber.interrupt(worker),
              })
            )
          )
        )
      );
      return {
        check: () =>
          Effect.all([Ref.get(healthy), Ref.get(alive)]).pipe(
            Effect.map((values) => values.every(Boolean))
          ),
      };
    })
  );
}
