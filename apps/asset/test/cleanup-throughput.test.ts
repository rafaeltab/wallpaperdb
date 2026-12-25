import { Effect, Layer, ManagedRuntime } from 'effect';
import type { connect } from 'nats';
import { afterEach, expect, it, vi } from 'vitest';
import { CleanupHealth, cleanupWorkerLayer } from '../src/adapters/cleanup/index.js';
import {
  CleanupBytes,
  CleanupFailure,
  cleanupLayer,
  CleanupStore,
  type CleanupWork,
} from '../src/capabilities/cleanup/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

afterEach(() => vi.useRealTimers());

const pollMs = 1000;

async function withCleanup(
  dependencies: {
    reclaim?: () => Effect.Effect<void, CleanupFailure>;
    quarantined?: string[];
    publish?: () => Promise<unknown>;
    expire?: () => Effect.Effect<number, CleanupFailure>;
  },
  run: (fixture: {
    completed: string[];
    claims: () => number;
    dispose: () => Promise<void>;
  }) => Promise<void>
) {
  const {
    reclaim = () => Effect.void,
    quarantined = [],
    publish = async () => {},
    expire = () => Effect.succeed(0),
  } = dependencies;
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const due = ['first', 'second', 'third'].map(
    (id): CleanupWork => ({
      id,
      assetId: `asset-${id}`,
      target: { kind: 'candidate', candidateId: id },
      leaseId: `lease-${id}`,
      attempts: 1,
    })
  );
  const completed: string[] = [];
  const claim = vi.fn((limit: number) => Effect.sync(() => due.splice(0, limit)));
  const store = Layer.succeed(CleanupStore, {
    claim,
    completed: (work) => Effect.sync(() => void completed.push(work.id)),
    failed: (work) => Effect.sync(() => void due.unshift(work)),
    materialized: () => Effect.succeed([]),
    forgetMaterialized: () => Effect.void,
    pendingAlerts: () =>
      Effect.sync(() =>
        quarantined.map((id) => ({
          id,
          assetId: `asset-${id}`,
          target: { kind: 'candidate' as const, candidateId: id },
          attempts: 3,
          applicationId: 'wallpaper',
          notificationId: `notification-${id}`,
        }))
      ),
    alerted: (id) => Effect.sync(() => void quarantined.splice(quarantined.indexOf(id), 1)),
    recover: () => Effect.succeed(false),
    expireCommands: expire,
    expireOwnerFences: () => Effect.succeed(0),
  });
  const bytes = Layer.succeed(CleanupBytes, {
    reclaim,
    reclaimMaterialized: () => Effect.void,
  });
  const connection = {
    jetstream: () => ({ publish }),
    drain: async () => {},
    close: async () => {},
    isClosed: () => false,
  } as unknown as Awaited<ReturnType<typeof connect>>;
  const runtime = ManagedRuntime.make(
    cleanupWorkerLayer(
      {
        url: 'nats://controlled.test:4222',
        credential: { password: 'test' },
        applications: { wallpaper: { id: 'wallpaper', serviceUser: 'test' } },
        pollMs,
        shutdownTimeoutMs: 1000,
      },
      async () => connection
    ).pipe(Layer.provide(cleanupLayer), Layer.provide(Layer.merge(store, bytes)))
  );
  try {
    const started = runtime.runPromise(CleanupHealth);
    await vi.advanceTimersByTimeAsync(0);
    await started;
    await run({
      completed,
      claims: () => claim.mock.calls.length,
      dispose: () => runtime.dispose(),
    });
  } finally {
    const disposing = runtime.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    await disposing;
  }
}

it(
  'reclaims a backlog without waiting for the poll interval and then waits while idle',
  drivingAdapterUnitTests,
  () =>
    withCleanup({}, async ({ completed, claims }) => {
      expect(completed).toEqual(['first', 'second', 'third']);
      expect(claims()).toBe(4);
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(claims()).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(claims()).toBe(5);
    })
);

it('waits for the poll interval after a failed reclamation', drivingAdapterUnitTests, () => {
  let unavailable = true;
  return withCleanup(
    {
      reclaim: () =>
        Effect.suspend(() =>
          unavailable
            ? Effect.fail(new CleanupFailure({ operation: 'reclaim', cause: 'storage offline' }))
            : Effect.void
        ),
    },
    async ({ completed, claims }) => {
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(claims()).toBe(1);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(completed).toEqual(['first', 'second', 'third']);
    }
  );
});

it('waits for the poll interval after a failed command expiry', drivingAdapterUnitTests, () => {
  let unavailable = true;
  return withCleanup(
    {
      expire: () =>
        Effect.suspend(() =>
          unavailable
            ? Effect.fail(new CleanupFailure({ operation: 'expire', cause: 'database offline' }))
            : Effect.succeed(0)
        ),
    },
    async ({ completed }) => {
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(completed).toEqual(['first']);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(completed).toEqual(['first', 'second', 'third']);
    }
  );
});

it(
  'waits for the poll interval while a quarantine alert cannot be published',
  drivingAdapterUnitTests,
  () => {
    let unavailable = true;
    return withCleanup(
      {
        quarantined: ['exhausted'],
        publish: async () => {
          if (unavailable) throw new Error('Injected broker outage');
        },
      },
      async ({ completed, claims }) => {
        await vi.advanceTimersByTimeAsync(pollMs - 1);
        expect(claims()).toBe(1);
        unavailable = false;
        await vi.advanceTimersByTimeAsync(1);
        expect(completed).toEqual(['first', 'second', 'third']);
      }
    );
  }
);

it(
  'finishes the item in progress and claims no other when stopped during a backlog',
  drivingAdapterUnitTests,
  () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return withCleanup(
      { reclaim: () => Effect.promise(() => held) },
      async ({ completed, claims, dispose }) => {
        const disposing = dispose();
        await vi.advanceTimersByTimeAsync(0);
        release();
        await vi.advanceTimersByTimeAsync(0);
        await disposing;
        expect(completed).toEqual(['first']);
        expect(claims()).toBe(1);
      }
    );
  }
);
