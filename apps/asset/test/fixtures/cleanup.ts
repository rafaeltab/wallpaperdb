import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { CleanupStore } from '../../src/capabilities/cleanup/index.js';

/** Claims as if the store's clock stood still at `time`, so a slow claim can't outlive its lease. */
export const claimAt = (time: number) =>
  TestClock.setTime(time).pipe(
    Effect.andThen(CleanupStore.use((store) => store.claim(100))),
    Effect.provide(TestClock.layer())
  );
