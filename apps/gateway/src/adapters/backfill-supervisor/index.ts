import { Cause, Effect, Layer, Schedule } from 'effect';
import { Backfills } from '../../capabilities/backfill/index.js';

/** Works towards a complete catalogue from startup on, so a new deployment needs no operator. */
export const backfillSupervisorLayer: Layer.Layer<never, never, Backfills> = Layer.effectDiscard(
  Effect.gen(function* () {
    const backfills = yield* Backfills;
    yield* backfills.advance().pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logError('Backfill supervision failed', cause)
      ),
      Effect.andThen(backfills.catalogue()),
      Effect.repeat({
        schedule: Schedule.spaced('1 second'),
        until: (state) => state === 'complete',
      }),
      Effect.forkScoped
    );
  })
);
