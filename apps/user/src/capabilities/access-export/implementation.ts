import { Clock, Effect, Layer } from 'effect';
import { profileErased } from '../profile/index.js';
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
          const local = yield* records.read(profileId, eventsAfter);
          if (!local) return profileErased();
          const [wallpapers, assets] = yield* Effect.all(
            [owned.wallpapers(profileId), owned.assets(profileId)],
            { concurrency: 'unbounded' }
          );
          // An erasure that began during these reads may already have emptied one owner.
          if (yield* records.isErased(profileId)) return profileErased();
          return {
            _tag: 'Exported' as const,
            data: { exportedAt: new Date(now), profileId, ...local, wallpapers, assets },
          };
        }),
      });
    })
  );
