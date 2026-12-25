import { Clock, Effect, Layer } from 'effect';
import { ErasureStore, Erasures, IdentityDeletion, ReceiptTokens } from './contract.js';
import * as messages from './messages.js';

const DAY_MS = 86_400_000;
/** Outlasts the session tokens of a deleted identity. */
export const FENCE_MS = 14 * DAY_MS;
/** Counts from completion, so an unfinished receipt stays until its erasure is done. */
const RECEIPT_MS = 14 * DAY_MS;
const LEASE_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const BATCH = 100;

export const erasuresLayer = Layer.effect(
  Erasures,
  Effect.gen(function* () {
    const store = yield* ErasureStore;
    const identities = yield* IdentityDeletion;
    const tokens = yield* ReceiptTokens;
    const now = Clock.currentTimeMillis.pipe(Effect.map((time) => new Date(time)));
    const receiptCutoff = (at: Date) => new Date(at.getTime() - RECEIPT_MS);
    const begin = (profileId: string, tokenHash?: string) =>
      now.pipe(Effect.flatMap((at) => store.begin(profileId, at, tokenHash)));
    const deleteNext = Effect.gen(function* () {
      const at = yield* now;
      const claimed = yield* store.claimIdentityDeletion(at, new Date(at.getTime() + LEASE_MS));
      if (!claimed) return 'idle' as const;
      const { profileId, attempts } = claimed;
      const deleted = yield* identities
        .delete(profileId)
        .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      const finishedAt = yield* now;
      const finished = finishedAt.getTime();
      if (deleted) {
        yield* store.confirmIdentityDeletion(profileId, finishedAt, new Date(finished + FENCE_MS));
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
        const { token, hash } = yield* tokens.issue();
        yield* begin(principal.profileId, hash);
        return { _tag: 'Accepted', receiptToken: token } as const;
      }),
      identityDeleted: Effect.fn('erasure.identity-deleted')((profileId) => begin(profileId)),
      receipt: Effect.fn('erasure.receipt')(function* (token) {
        const hash = tokens.hash(token);
        const receipt = hash === null ? null : yield* store.receipt(hash);
        const cutoff = receiptCutoff(yield* now);
        return receipt?.completedAt && receipt.completedAt <= cutoff ? null : receipt;
      }),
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
        now.pipe(Effect.flatMap((at) => store.removeExpired(at, receiptCutoff(at))))
      ),
    });
  })
);
