import { DateTime, Effect, Layer } from 'effect';
import { TombstoneRetention, TombstoneStore } from './contract.js';

const retention = { days: 14 };

export const tombstoneRetentionLayer: Layer.Layer<TombstoneRetention, never, TombstoneStore> =
  Layer.effect(
    TombstoneRetention,
    Effect.gen(function* () {
      const store = yield* TombstoneStore;
      return TombstoneRetention.of({
        sweep: Effect.fn('catalogue.tombstones.sweep')(function* () {
          const now = yield* DateTime.now;
          const removed = yield* store.removeStoredUntil(
            DateTime.formatIso(DateTime.subtract(now, retention))
          );
          yield* Effect.annotateCurrentSpan('catalogue.tombstones.removed', removed);
          return removed;
        }),
      });
    })
  );
