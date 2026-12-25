import { DateTime, Effect, Layer } from 'effect';
import { TombstoneRetention, TombstoneStore } from './contract.js';

const retention = { days: 14 };
/** Events from before the end can arrive until then: after 7 days in their stream, 14 in quarantine
 * and 7 in the stream again. */
const endedAssetRetention = { days: 28 };

export const tombstoneRetentionLayer: Layer.Layer<TombstoneRetention, never, TombstoneStore> =
  Layer.effect(
    TombstoneRetention,
    Effect.gen(function* () {
      const store = yield* TombstoneStore;
      return TombstoneRetention.of({
        sweep: Effect.fn('catalogue.tombstones.sweep')(function* () {
          const now = yield* DateTime.now;
          const before = (age: { readonly days: number }) =>
            DateTime.formatIso(DateTime.subtract(now, age));
          const tombstones = yield* store.removeStoredUntil(before(retention));
          const endedAssets = yield* store.removeEndedAssetsUntil(before(endedAssetRetention));
          yield* Effect.annotateCurrentSpan({
            'catalogue.tombstones.removed': tombstones,
            'catalogue.ended_assets.removed': endedAssets,
          });
          return tombstones + endedAssets;
        }),
      });
    })
  );
