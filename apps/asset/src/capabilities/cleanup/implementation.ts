import { Clock, Effect, Layer } from 'effect';
import { Cleanup, CleanupBytes, CleanupStore, type CleanupWork } from './contract.js';

const materializedPage = 32;
const commandRetentionMs = 30 * 24 * 60 * 60 * 1000;
const expiryPage = 100;

export const cleanupLayer = Layer.effect(
  Cleanup,
  Effect.gen(function* () {
    const store = yield* CleanupStore;
    const bytes = yield* CleanupBytes;
    // Objects are fenced before their rows are forgotten, so a crash between the
    // steps leaves rows that a replay lists and fences again.
    const reclaimMaterialized = Effect.fn('asset.cleanup.reclaim-materialized')(function* (
      work: CleanupWork
    ) {
      if (work.target.kind !== 'source') return;
      for (;;) {
        const page = yield* store.materialized(work, materializedPage);
        if (page.length === 0) return;
        // Forgetting renews the claim, so no gap between renewals exceeds one
        // fence's deadline, which is shorter than the lease.
        for (const materializedId of page) {
          yield* bytes.reclaimMaterialized(work.assetId, [materializedId], work);
          yield* store.forgetMaterialized(work, [materializedId]);
        }
      }
    });
    return {
      run: Effect.fn('asset.cleanup.run')(function* (limit) {
        let completed = 0,
          failed = 0;
        for (const work of yield* store.claim(Math.max(1, Math.min(100, Math.floor(limit))))) {
          const reclaimed = yield* reclaimMaterialized(work).pipe(
            Effect.andThen(bytes.reclaim(work.target, work)),
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false))
          );
          if (reclaimed) {
            yield* store.completed(work);
            completed++;
          } else {
            yield* store.failed(work);
            failed++;
          }
        }
        return { completed, failed };
      }),
      expireCommands: Effect.fn('asset.cleanup.expire-commands')(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* store.expireCommands(new Date(now - commandRetentionMs), expiryPage);
      }),
      expireOwnerFences: Effect.fn('asset.cleanup.expire-owner-fences')(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* store.expireOwnerFences(new Date(now), expiryPage);
      }),
    };
  })
);
