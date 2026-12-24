import { Clock, Effect, Layer } from 'effect';
import { AccessExports, OwnedRecords, ProfileRecordStore } from './contract.js';

const dayMs = 86_400_000;
export const accessExportsLayer = (policy: { readonly profileEvidenceRetentionDays: number }) =>
  Layer.effect(
    AccessExports,
    Effect.gen(function* () {
      const records = yield* ProfileRecordStore;
      const owned = yield* OwnedRecords;
      return AccessExports.of({
        export: Effect.fn('access-export.export')(function* ({ profileId }) {
          const now = yield* Clock.currentTimeMillis;
          const eventsAfter = new Date(now - policy.profileEvidenceRetentionDays * dayMs);
          const [local, wallpapers, assets] = yield* Effect.all(
            [
              records.read(profileId, eventsAfter),
              owned.wallpapers(profileId),
              owned.assets(profileId),
            ],
            { concurrency: 'unbounded' }
          );
          return { exportedAt: new Date(now), profileId, ...local, wallpapers, assets };
        }),
      });
    })
  );
