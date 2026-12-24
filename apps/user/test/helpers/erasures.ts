import { Effect } from 'effect';
import type { ErasureStore } from '../../src/capabilities/erasure/index.js';

type Fence = { attempts: number; nextAttemptAt: Date; expiresAt: Date | null };

/** Each operation is one atomic step on the fences, like the production transactions. */
export function controlledErasures() {
  const fences = new Map<string, Fence>();
  const unfinished = (profileId: string) => {
    const fence = fences.get(profileId);
    return fence && !fence.expiresAt ? fence : undefined;
  };
  const store: ErasureStore = {
    begin: (profileId, now) =>
      Effect.sync(() => {
        if (!fences.has(profileId))
          fences.set(profileId, { attempts: 0, nextAttemptAt: now, expiresAt: null });
      }),
    claimIdentityDeletion: (now, leaseUntil) =>
      Effect.sync(() => {
        const [due] = [...fences]
          .filter(([, fence]) => !fence.expiresAt && fence.nextAttemptAt <= now)
          .sort(([, a], [, b]) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime());
        if (!due) return null;
        const [profileId, fence] = due;
        const { attempts } = fence;
        Object.assign(fence, { attempts: attempts + 1, nextAttemptAt: leaseUntil });
        return { profileId, attempts };
      }),
    retryIdentityDeletion: (profileId, at) =>
      Effect.sync(() => {
        const fence = unfinished(profileId);
        if (fence) fence.nextAttemptAt = at;
      }),
    confirmIdentityDeletion: (profileId, expiresAt) =>
      Effect.sync(() => {
        const fence = unfinished(profileId);
        if (fence) fence.expiresAt = expiresAt;
      }),
    removeExpired: (now) =>
      Effect.sync(() => {
        for (const [profileId, fence] of fences)
          if (fence.expiresAt && fence.expiresAt <= now) fences.delete(profileId);
      }),
  };
  return { store, isErased: async (profileId: string) => fences.has(profileId) };
}
