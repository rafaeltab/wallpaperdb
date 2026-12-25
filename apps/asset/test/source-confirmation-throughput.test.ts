import { Effect, Layer, ManagedRuntime } from 'effect';
import type { connect } from 'nats';
import { afterEach, expect, it, vi } from 'vitest';
import {
  SourceConfirmationHealth,
  sourceConfirmationsLayer,
} from '../src/adapters/sources/index.js';
import {
  SourceAcceptanceOutbox,
  type SourcePublication,
} from '../src/capabilities/sources/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

afterEach(() => vi.useRealTimers());

const pollMs = 1000;
const ids = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `confirmation-${from + index}`);

function publication(id: string): SourcePublication {
  return {
    id,
    leaseId: `lease-${id}`,
    attempts: 1,
    occurredAt: '2026-09-24T10:00:00.000Z',
    confirmation: {
      id,
      applicationId: 'wallpaper',
      assetId: `asset-${id}`,
      assetType: 'wallpaper',
      candidateId: `candidate-${id}`,
      sourceId: `source-${id}`,
      sourceSetRevision: '1',
      deliveryRevision: '1',
      defaultSourceId: `source-${id}`,
      initialAnalysisSourceId: `source-${id}`,
      context: { occurrence: { source: 'https://test/author', id: `accept-${id}` } },
    },
  };
}

async function withConfirmations(
  queued: number,
  publish: (id: string) => Promise<void>,
  run: (fixture: {
    published: string[];
    claims: () => number;
    dispose: () => Promise<void>;
  }) => Promise<void>
) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const pending = ids(1, queued).map(publication);
  const published: string[] = [];
  const claim = vi.fn((limit: number) => Effect.sync(() => pending.splice(0, limit)));
  const connection = {
    jetstream: () => ({
      publish: (_subject: string, _body: string, { msgID }: { msgID: string }) => publish(msgID),
    }),
    drain: async () => {},
    close: async () => {},
    isClosed: () => false,
  } as unknown as Awaited<ReturnType<typeof connect>>;
  const runtime = ManagedRuntime.make(
    sourceConfirmationsLayer(
      {
        url: 'nats://controlled.test:4222',
        credential: { password: 'test' },
        applications: { wallpaper: { id: 'wallpaper', serviceUser: 'test' } },
        retryDelayMs: 1000,
        pollMs,
        shutdownTimeoutMs: 1000,
      },
      async () => connection
    ).pipe(
      Layer.provide(
        Layer.succeed(SourceAcceptanceOutbox, {
          claim,
          published: (sent) => Effect.sync(() => void published.push(sent.id)),
          failed: (unsent) => Effect.sync(() => void pending.push(unsent)),
          pendingAlerts: () => Effect.succeed([]),
          alerted: () => Effect.void,
          recover: () => Effect.succeed(false),
        })
      )
    )
  );
  try {
    const started = runtime.runPromise(SourceConfirmationHealth);
    await vi.advanceTimersByTimeAsync(0);
    await started;
    await run({
      published,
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
  'publishes a backlog of several batches in order without waiting for the poll interval',
  drivenAdapterUnitTests,
  () =>
    withConfirmations(
      25,
      async () => {},
      async ({ published, claims }) => {
        expect(published).toEqual(ids(1, 25));
        // The partial third batch ends the backlog, so the idle worker waits for the next poll.
        expect(claims()).toBe(3);
        await vi.advanceTimersByTimeAsync(pollMs - 1);
        expect(claims()).toBe(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(claims()).toBe(4);
      }
    )
);

it(
  'waits for the poll interval after a full batch with a failed publication',
  drivenAdapterUnitTests,
  () => {
    let unavailable = true;
    return withConfirmations(
      25,
      async (id) => {
        if (unavailable && id === 'confirmation-10') throw new Error('Injected broker outage');
      },
      async ({ published, claims }) => {
        await vi.advanceTimersByTimeAsync(pollMs - 1);
        expect(claims()).toBe(1);
        expect(published).toEqual(ids(1, 9));
        unavailable = false;
        await vi.advanceTimersByTimeAsync(1);
        expect(published).toEqual([...ids(1, 9), ...ids(11, 25), 'confirmation-10']);
      }
    );
  }
);

it(
  'finishes the claimed batch and claims no other when stopped during a backlog',
  drivenAdapterUnitTests,
  () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return withConfirmations(
      25,
      (id) => (id === 'confirmation-15' ? held : Promise.resolve()),
      async ({ published, claims, dispose }) => {
        expect(published).toEqual(ids(1, 14));
        const disposing = dispose();
        await vi.advanceTimersByTimeAsync(0);
        release();
        await vi.advanceTimersByTimeAsync(0);
        await disposing;
        expect(published).toEqual(ids(1, 20));
        expect(claims()).toBe(2);
      }
    );
  }
);
