import { expect, it } from '@effect/vitest';
import { Clock, Effect, Fiber, Random } from 'effect';
import { TestClock } from 'effect/testing';
import { describe } from 'vitest';
import { drivenAdapterUnitTests } from '../../../test/helpers/tags.js';
import { SearchRequestError } from './conditional-write.js';
import { retryRejectedRead } from './rejected-reads.js';

/** A read that OpenSearch always rejects, and the times at which it was attempted. */
function rejectedRead() {
  const attempts: number[] = [];
  const read = Effect.gen(function* () {
    attempts.push(yield* Clock.currentTimeMillis);
    return yield* new SearchRequestError({ cause: { meta: { statusCode: 429 } } });
  });
  return { attempts, read };
}

describe('Reads that OpenSearch rejects', drivenAdapterUnitTests, () => {
  it.effect('are tried again at different times when they were rejected together', () =>
    Effect.gen(function* () {
      const reads = Array.from({ length: 20 }, rejectedRead);
      const running = yield* Effect.forkChild(
        Effect.all(
          reads.map(({ read }) => Effect.flip(retryRejectedRead(read))),
          { concurrency: 'unbounded' }
        )
      );
      for (let elapsed = 0; elapsed < 600; elapsed++) yield* TestClock.adjust('1 millis');
      yield* Fiber.join(running);
      const waits = reads.map(({ attempts }) => (attempts[1] ?? 0) - (attempts[0] ?? 0));
      expect(Math.min(...waits)).toBeGreaterThanOrEqual(120);
      expect(Math.max(...waits)).toBeLessThanOrEqual(181);
      expect(new Set(waits).size).toBeGreaterThan(5);
    }).pipe(Random.withSeed('rejected-reads'))
  );

  it.effect('are not tried again after the caller is gone', () =>
    Effect.gen(function* () {
      const { attempts, read } = rejectedRead();
      const running = yield* Effect.forkChild(retryRejectedRead(read));
      yield* TestClock.adjust('100 millis');
      expect(attempts).toHaveLength(1);
      yield* Fiber.interrupt(running);
      yield* TestClock.adjust('1 second');
      expect(attempts).toHaveLength(1);
    })
  );
});
