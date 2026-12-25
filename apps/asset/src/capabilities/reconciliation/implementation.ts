import { Clock, Effect, Layer } from 'effect';
import { Cleanup, CleanupBytes, type CleanupFailure } from '../cleanup/index.js';
import {
  type FileIdentity,
  Reconciliation,
  ReconciliationFailure,
  type ReconciliationOutcome,
  ReconciliationStore,
  StoredFiles,
} from './contract.js';

const batch = 10;
const pollMs = 1_000;
/** Outlasts the longest retry delay of failed cleanup many times. */
const stalledMs = 600_000;
/** The first pass queues what came back and the second proves that it's gone. The others only run when
 * more files appear meanwhile. */
const maxPasses = 5;

export const reconciliationLayer = Layer.effect(
  Reconciliation,
  Effect.gen(function* () {
    const store = yield* ReconciliationStore;
    const files = yield* StoredFiles;
    const cleanup = yield* Cleanup;
    const bytes = yield* CleanupBytes;
    const failure = ({ operation, cause }: CleanupFailure) =>
      new ReconciliationFailure({ operation, cause });

    const finishDueCleanup = Effect.fn('asset.reconciliation.finish-cleanup')(function* () {
      let progressAt = yield* Clock.currentTimeMillis;
      for (;;) {
        const { completed } = yield* cleanup.run(batch).pipe(Effect.mapError(failure));
        const outstanding = yield* store.outstanding();
        if (outstanding.quarantined > 0 || outstanding.due === 0) return outstanding;
        const now = yield* Clock.currentTimeMillis;
        if (completed > 0) progressAt = now;
        else if (now - progressAt >= stalledMs) return outstanding;
        else yield* Effect.sleep(pollMs);
      }
    });
    const fence = (identity: FileIdentity) =>
      (identity.kind === 'materialized'
        ? bytes.reclaimMaterialized(identity.assetId, [identity.materializedId])
        : bytes.reclaim(identity)
      ).pipe(Effect.mapError(failure));

    const pass = Effect.fn('asset.reconciliation.pass')(function* () {
      const found: {
        reclaimed: number;
        waiting: number;
        unowned: string[];
        unrecorded: string[];
      } = {
        reclaimed: 0,
        waiting: 0,
        unowned: [],
        unrecorded: [],
      };
      let after: string | null = null;
      do {
        const page: Effect.Success<ReturnType<typeof files.list>> = yield* files.list(after);
        const known = page.files.flatMap(({ key, identity }) => {
          if (identity) return [{ key, identity }];
          found.unrecorded.push(key);
          return [];
        });
        const outcomes = yield* store.settle(known.map(({ identity }) => identity));
        for (const [index, { key, identity }] of known.entries()) {
          const outcome = outcomes[index];
          if (outcome === 'waiting') found.waiting++;
          else if (outcome === 'unowned' || outcome === 'unrecorded') found[outcome].push(key);
          else if (outcome === 'queued' || outcome === 'unfenced') found.reclaimed++;
          if (outcome === 'unfenced') yield* fence(identity);
        }
        after = page.next;
      } while (after !== null);
      return found;
    });

    return {
      run: Effect.fn('asset.reconciliation.run')(function* () {
        let reclaimed = 0;
        let last = 0;
        for (let count = 0; count < maxPasses; count++) {
          const outstanding = yield* finishDueCleanup();
          if (outstanding.due > 0 || outstanding.quarantined > 0)
            return { _tag: 'Unfinished', ...outstanding } satisfies ReconciliationOutcome;
          const found = yield* pass();
          last = found.reclaimed;
          if (last === 0) return { _tag: 'Reconciled', ...found, reclaimed } as const;
          reclaimed += last;
        }
        return { _tag: 'Unfinished', due: last, quarantined: 0 } as const;
      }),
      ended: Effect.fn('asset.reconciliation.ended')(function* (assetIds) {
        const live = yield* store.live(assetIds);
        return assetIds.filter((id) => !live.has(id));
      }),
      purgeUnowned: Effect.fn('asset.reconciliation.purge-unowned')(function* (keys) {
        let purged = 0;
        for (const key of new Set(keys)) {
          const { identity } = files.identify(key);
          if (!identity) continue;
          const [outcome] = yield* store.settle([identity]);
          if (outcome !== 'unowned') continue;
          yield* fence(identity);
          purged++;
        }
        return { purged, skipped: new Set(keys).size - purged };
      }),
    };
  })
);
