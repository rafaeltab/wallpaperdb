import { Clock, Effect, Layer } from 'effect';
import { ErasureStore, Erasures, IdentityDeletion } from './contract.js';
import * as messages from './messages.js';

const DAY_MS = 86_400_000;
/** Outlasts the session tokens of a deleted identity and late deliveries of its events. */
const FENCE_MS = 14 * DAY_MS;
const LEASE_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const BATCH = 100;

export const erasuresLayer = Layer.effect(
  Erasures,
  Effect.gen(function* () {
    const store = yield* ErasureStore;
    const identities = yield* IdentityDeletion;
    const now = Clock.currentTimeMillis.pipe(Effect.map((time) => new Date(time)));
    const begin = (profileId: string) =>
      now.pipe(Effect.flatMap((at) => store.begin(profileId, at)));
    const deleteNext = Effect.gen(function* () {
      const at = yield* now;
      const claimed = yield* store.claimIdentityDeletion(at, new Date(at.getTime() + LEASE_MS));
      if (!claimed) return 'idle' as const;
      const { profileId, attempts } = claimed;
      const deleted = yield* identities
        .delete(profileId)
        .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      const finished = (yield* now).getTime();
      if (deleted) {
        yield* store.confirmIdentityDeletion(profileId, new Date(finished + FENCE_MS));
        return 'completed' as const;
      }
      const delay = Math.min(MAX_RETRY_MS, 1_000 * 2 ** Math.min(attempts, 12));
      yield* store.retryIdentityDeletion(profileId, new Date(finished + delay));
      return 'failed' as const;
    });
    return Erasures.of({
      request: Effect.fn('erasure.request')(function* (principal) {
        if (!principal.profileId)
          return {
            _tag: 'Rejected',
            reason: 'unauthorized',
            message: messages.authenticationRequired,
          } as const;
        yield* begin(principal.profileId);
        return { _tag: 'Accepted' } as const;
      }),
      identityDeleted: Effect.fn('erasure.identity-deleted')(begin),
      deleteIdentities: Effect.fn('erasure.delete-identities')(function* (
        isStopping = () => false
      ) {
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && !isStopping(); count++) {
          const outcome = yield* deleteNext;
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      removeExpired: Effect.fn('erasure.remove-expired')(() =>
        now.pipe(Effect.flatMap((at) => store.removeExpired(at)))
      ),
    });
  })
);
