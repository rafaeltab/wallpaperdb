import { Cause, Effect, Layer, Ref } from 'effect';
import { Retention, RetentionHealth } from '../../capabilities/retention/index.js';

/** Each batch commits on its own, so shutdown can interrupt a run at any point. */
export function retentionWorkerLayer(options: {
  readonly pollMs: number;
  readonly retryMs: number;
}) {
  return Layer.effect(
    RetentionHealth,
    Effect.gen(function* () {
      const retention = yield* Retention;
      const healthy = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        for (;;) {
          const succeeded = yield* retention.prune().pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false))
          );
          yield* Ref.set(healthy, succeeded);
          yield* Effect.sleep(succeeded ? options.pollMs : options.retryMs);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Wallpaper retention worker stopped', cause)
        ),
        Effect.ensuring(Ref.set(healthy, false)),
        Effect.forkScoped
      );
      return { check: () => Ref.get(healthy) };
    })
  );
}
