import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { retentionWorkerLayer } from '../src/adapters/retention/index.js';
import {
  PublishedOutbox,
  Retention,
  RetentionFailure,
  RetentionHealth,
  retentionLayer,
} from '../src/capabilities/retention/index.js';
import { publishedOutboxContract } from './contracts/published-outbox.js';
import { controlledPublishedOutbox } from './helpers/controlled-published-outbox.js';
import { capabilityTests, drivingAdapterUnitTests } from './helpers/tags.js';

const now = new Date('2030-01-08T00:00:00.000Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

publishedOutboxContract(capabilityTests, async () => controlledPublishedOutbox());

it(
  'prunes a whole backlog seven days after publication and keeps newer or unpublished work',
  capabilityTests,
  async () => {
    const outbox = controlledPublishedOutbox();
    for (let index = 0; index < 250; index++)
      await outbox.add(`old-${index}`, 'published', daysAgo(7));
    await outbox.add('recent', 'published', new Date(daysAgo(7).getTime() + 1));
    await outbox.add('stuck', 'pending', daysAgo(365));
    const deleted = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        return yield* Retention.use((retention) => retention.prune());
      }).pipe(
        Effect.provide(
          retentionLayer.pipe(
            Layer.provide(Layer.succeed(PublishedOutbox, outbox)),
            Layer.provideMerge(TestClock.layer())
          )
        )
      )
    );
    expect(deleted).toBe(250);
    expect(await outbox.remaining()).toEqual(['recent', 'stuck']);
  }
);

it(
  'reports a failed run, retries it soon and then prunes on every interval',
  drivingAdapterUnitTests,
  async () => {
    let available = false;
    let runs = 0;
    const retention = Layer.succeed(Retention, {
      prune: () =>
        Effect.suspend(() => {
          runs++;
          return available
            ? Effect.succeed(0)
            : Effect.fail(new RetentionFailure({ operation: 'prune', cause: 'offline' }));
        }),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const health = yield* RetentionHealth;
        yield* TestClock.adjust(0);
        expect([runs, yield* health.check()]).toEqual([1, false]);
        available = true;
        yield* TestClock.adjust(999);
        expect(runs).toBe(1);
        yield* TestClock.adjust(1);
        expect([runs, yield* health.check()]).toEqual([2, true]);
        yield* TestClock.adjust(59_999);
        expect(runs).toBe(2);
        yield* TestClock.adjust(1);
        expect(runs).toBe(3);
      }).pipe(
        Effect.provide(
          retentionWorkerLayer({ pollMs: 60_000, retryMs: 1000 }).pipe(
            Layer.provide(retention),
            Layer.provideMerge(TestClock.layer())
          )
        )
      )
    );
  }
);
