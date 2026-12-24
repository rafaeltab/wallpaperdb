import { Cause, Effect, Layer, Schedule } from 'effect';
import { TombstoneRetention } from '../../capabilities/tombstones/index.js';

/** Sweeps when Gateway starts and every hour after that. A failed sweep waits for the next one. */
export const tombstoneSweepLayer: Layer.Layer<never, never, TombstoneRetention> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const tombstones = yield* TombstoneRetention;
      yield* tombstones.sweep().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logError('Tombstone sweep failed', cause)
        ),
        Effect.repeat(Schedule.spaced('1 hour')),
        Effect.forkScoped
      );
    })
  );
