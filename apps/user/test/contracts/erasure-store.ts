import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { ErasureStore } from '../../src/capabilities/erasure/index.js';

export interface ErasureStoreFixture {
  store: ErasureStore;
  /** Observes the fence through the adapter's public interface. */
  isErased(profileId: string): Promise<boolean>;
}
const run = Effect.runPromise;
const at = (minutes: number) => new Date(Date.UTC(2040, 0, 1, 0, minutes));

const cases: ReadonlyArray<{ id: string; check(f: ErasureStoreFixture): Promise<void> }> = [
  {
    id: 'hands out a begun erasure once until its lease lapses',
    async check({ store }) {
      expect(await run(store.claimIdentityDeletion(at(0), at(1)))).toBeNull();
      await run(store.begin('erased', at(0)));
      expect(await run(store.claimIdentityDeletion(at(0), at(1)))).toEqual({
        profileId: 'erased',
        attempts: 0,
      });
      expect(await run(store.claimIdentityDeletion(at(0), at(1)))).toBeNull();
      expect(await run(store.claimIdentityDeletion(at(1), at(2)))).toEqual({
        profileId: 'erased',
        attempts: 1,
      });
    },
  },
  {
    id: 'postpones a failed identity deletion until its retry time',
    async check({ store }) {
      await run(store.begin('erased', at(0)));
      await run(store.claimIdentityDeletion(at(0), at(1)));
      await run(store.retryIdentityDeletion('erased', at(5)));
      expect(await run(store.claimIdentityDeletion(at(4), at(6)))).toBeNull();
      expect(await run(store.claimIdentityDeletion(at(5), at(6)))).toMatchObject({ attempts: 1 });
    },
  },
  {
    id: 'never restarts a confirmed deletion while the fence holds',
    async check({ store, isErased }) {
      await run(store.begin('erased', at(0)));
      await run(store.confirmIdentityDeletion('erased', at(10)));
      await run(store.begin('erased', at(1)));
      await run(store.retryIdentityDeletion('erased', at(1)));
      expect(await run(store.claimIdentityDeletion(at(9), at(10)))).toBeNull();
      expect(await isErased('erased')).toBe(true);
    },
  },
  {
    id: 'removes only fences that expired after confirmation',
    async check({ store, isErased }) {
      await run(store.begin('unconfirmed', at(0)));
      await run(store.begin('confirmed', at(0)));
      await run(store.confirmIdentityDeletion('confirmed', at(10)));
      await run(store.removeExpired(at(9)));
      expect(await isErased('confirmed')).toBe(true);
      await run(store.removeExpired(at(10)));
      expect(await isErased('confirmed')).toBe(false);
      expect(await isErased('unconfirmed')).toBe(true);
    },
  },
];

export function erasureStoreContract(
  fixture: () => ErasureStoreFixture | Promise<ErasureStoreFixture>
) {
  for (const { id, check } of cases)
    it(id, async () => {
      await check(await fixture());
    });
}
