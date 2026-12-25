import { Cause, Effect, Layer, Schedule } from 'effect';
import { DeletedAssets } from '../../capabilities/analysis/index.js';

/** Sweeps at startup and every hour after that. A failed sweep waits for the next one. */
export const deletionSweepLayer: Layer.Layer<never, never, DeletedAssets> = Layer.effectDiscard(
  Effect.gen(function* () {
    const deleted = yield* DeletedAssets;
    yield* deleted.sweep().pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logError('Sweep of deleted Assets failed', cause)
      ),
      Effect.repeat(Schedule.spaced('1 hour')),
      Effect.forkScoped
    );
  })
);
