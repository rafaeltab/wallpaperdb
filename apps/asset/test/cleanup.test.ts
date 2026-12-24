import { Effect, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import {
  Cleanup,
  CleanupBytes,
  CleanupFailure,
  CleanupStore,
  cleanupLayer,
  type CleanupWork,
} from '../src/capabilities/cleanup/index.js';
import { controlledExpiry } from './fixtures/controlled-expiry.js';
import { capabilityTests } from './helpers/tags.js';

it(
  'finishes exact reclaimed identities and leaves failed responsibilities durably retryable',
  capabilityTests,
  async () => {
    const first: CleanupWork = {
      id: 'first',
      assetId: 'asset',
      leaseId: 'lease-1',
      attempts: 1,
      target: { kind: 'candidate', candidateId: 'old' },
    };
    const second: CleanupWork = {
      id: 'second',
      assetId: 'asset',
      leaseId: 'lease-2',
      attempts: 1,
      target: { kind: 'source', assetId: 'asset', sourceId: 'retired' },
    };
    const completed: string[] = [],
      failed: string[] = [];
    const runtime = ManagedRuntime.make(
      cleanupLayer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(CleanupStore, {
              claim: () => Effect.succeed([first, second]),
              materialized: () => Effect.succeed([]),
              forgetMaterialized: () => Effect.void,
              completed: (work) =>
                Effect.sync(() => {
                  completed.push(work.id);
                }),
              failed: (work) =>
                Effect.sync(() => {
                  failed.push(work.id);
                }),
              pendingAlerts: () => Effect.succeed([]),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
              expireCommands: () => Effect.succeed(0),
              expireOwnerFences: () => Effect.succeed(0),
            }),
            Layer.succeed(CleanupBytes, {
              reclaim: (target) =>
                target.kind === 'candidate'
                  ? Effect.void
                  : Effect.fail(
                      new CleanupFailure({ operation: 'reclaim', cause: 'storage offline' })
                    ),
              reclaimMaterialized: () => Effect.void,
            })
          )
        )
      )
    );
    try {
      expect(await runtime.runPromise(Cleanup.use((cleanup) => cleanup.run(10)))).toEqual({
        completed: 1,
        failed: 1,
      });
      expect(completed).toEqual(['first']);
      expect(failed).toEqual(['second']);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'fences and forgets each of a retired Source’s Materialized renditions in turn before completing it',
  capabilityTests,
  async () => {
    const source: CleanupWork = {
      id: 'source:retired',
      assetId: 'asset',
      leaseId: 'lease',
      attempts: 1,
      target: { kind: 'source', assetId: 'asset', sourceId: 'retired' },
    };
    const candidate: CleanupWork = {
      id: 'candidate:old',
      assetId: 'asset',
      leaseId: 'lease',
      attempts: 1,
      target: { kind: 'candidate', candidateId: 'old' },
    };
    const remaining = Array.from({ length: 70 }, (_, index) =>
      index.toString(16).padStart(64, '0')
    );
    // The controlled store returns pages no larger than its own bound.
    const storePage = 10;
    const steps: string[] = [],
      limits: number[] = [];
    const runtime = ManagedRuntime.make(
      cleanupLayer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(CleanupStore, {
              claim: () => Effect.succeed([candidate, source]),
              materialized: (work, limit) =>
                Effect.sync(() => {
                  limits.push(limit);
                  steps.push(`list:${work.id}`);
                  return remaining.slice(0, Math.min(limit, storePage));
                }),
              forgetMaterialized: (_, ids) =>
                Effect.sync(() => {
                  steps.push(`forget:${ids.length}`);
                  remaining.splice(0, ids.length);
                }),
              completed: (work) => Effect.sync(() => steps.push(`complete:${work.id}`)),
              failed: (work) => Effect.sync(() => steps.push(`fail:${work.id}`)),
              pendingAlerts: () => Effect.succeed([]),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
              expireCommands: () => Effect.succeed(0),
              expireOwnerFences: () => Effect.succeed(0),
            }),
            Layer.succeed(CleanupBytes, {
              reclaim: (target) => Effect.sync(() => steps.push(`reclaim:${target.kind}`)),
              reclaimMaterialized: (assetId, ids) =>
                Effect.sync(() => steps.push(`fence:${assetId}:${ids.length}`)),
            })
          )
        )
      )
    );
    try {
      expect(await runtime.runPromise(Cleanup.use((cleanup) => cleanup.run(10)))).toEqual({
        completed: 2,
        failed: 0,
      });
      expect(remaining).toEqual([]);
      expect(limits.every((limit) => limit >= storePage && limit <= 100)).toBe(true);
      expect(steps).toEqual([
        'reclaim:candidate',
        'complete:candidate:old',
        // Forgetting renews the claim, so each fence is forgotten before the next starts.
        ...Array.from({ length: 7 }, () => [
          'list:source:retired',
          ...Array.from({ length: 10 }, () => ['fence:asset:1', 'forget:1']).flat(),
        ]).flat(),
        'list:source:retired',
        'reclaim:source',
        'complete:source:retired',
      ]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'keeps Materialized rows whose fencing failed and leaves the Source responsibility retryable',
  capabilityTests,
  async () => {
    const source: CleanupWork = {
      id: 'source:retired',
      assetId: 'asset',
      leaseId: 'lease',
      attempts: 1,
      target: { kind: 'source', assetId: 'asset', sourceId: 'retired' },
    };
    const steps: string[] = [];
    const runtime = ManagedRuntime.make(
      cleanupLayer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(CleanupStore, {
              claim: () => Effect.succeed([source]),
              materialized: () => Effect.succeed(['a'.repeat(64)]),
              forgetMaterialized: () => Effect.sync(() => steps.push('forget')),
              completed: () => Effect.sync(() => steps.push('complete')),
              failed: () => Effect.sync(() => steps.push('fail')),
              pendingAlerts: () => Effect.succeed([]),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
              expireCommands: () => Effect.succeed(0),
              expireOwnerFences: () => Effect.succeed(0),
            }),
            Layer.succeed(CleanupBytes, {
              reclaim: () => Effect.sync(() => steps.push('reclaim')),
              reclaimMaterialized: () =>
                Effect.fail(new CleanupFailure({ operation: 'reclaim', cause: 'storage offline' })),
            })
          )
        )
      )
    );
    try {
      expect(await runtime.runPromise(Cleanup.use((cleanup) => cleanup.run(10)))).toEqual({
        completed: 0,
        failed: 1,
      });
      expect(steps).toEqual(['fail']);
    } finally {
      await runtime.dispose();
    }
  }
);

const recordedAt = Date.parse('2030-01-01T00:00:00.000Z');
it.each([
  {
    subject: 'commands thirty days after they completed',
    expiry: 'expireCommands' as const,
    dueAt: Date.parse('2030-01-31T00:00:00.000Z'),
  },
  {
    subject: 'erased Owners when their fence ends',
    expiry: 'expireOwnerFences' as const,
    dueAt: recordedAt,
  },
])('forgets $subject', capabilityTests, async ({ expiry, dueAt }) => {
  const records = controlledExpiry();
  await records.record('first', new Date(recordedAt));
  await records.record('second', new Date(recordedAt + 1));
  const runtime = ManagedRuntime.make(
    Layer.merge(
      TestClock.layer(),
      cleanupLayer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(CleanupStore, {
              claim: () => Effect.succeed([]),
              materialized: () => Effect.succeed([]),
              forgetMaterialized: () => Effect.void,
              completed: () => Effect.void,
              failed: () => Effect.void,
              pendingAlerts: () => Effect.succeed([]),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
              expireCommands: () => Effect.die('unexpected expiry'),
              expireOwnerFences: () => Effect.die('unexpected expiry'),
              [expiry]: records.expire,
            }),
            Layer.succeed(CleanupBytes, {
              reclaim: () => Effect.void,
              reclaimMaterialized: () => Effect.void,
            })
          )
        )
      )
    )
  );
  const expireAt = (time: number) =>
    runtime.runPromise(
      TestClock.setTime(time).pipe(Effect.andThen(Cleanup.use((cleanup) => cleanup[expiry]())))
    );
  try {
    expect(await expireAt(dueAt - 1)).toBe(0);
    expect(await records.remaining()).toEqual(['first', 'second']);
    expect(await expireAt(dueAt)).toBe(1);
    expect(await records.remaining()).toEqual(['second']);
  } finally {
    await runtime.dispose();
  }
});
