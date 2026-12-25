import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachmentBrokerLayer } from '../src/adapters/picture-attachments/index.js';
import {
  AttachmentDelivery,
  AttachmentFailure,
  AttachmentHealth,
  PictureAttachments,
  type AttachmentPublication,
} from '../src/capabilities/picture-attachments/index.js';
import { noErasureResults } from './helpers/erasures.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const pollMs = 1000;
const ids = ['first', 'second', 'third'];
const unexpected = () => Effect.die('Unexpected attachment operation');

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Work = 'confirmation' | 'publication' | 'operator alert';

/** Queues three pieces of one kind of work and records every effect in order. */
function startWorker(
  work: Work,
  { failures = 0, claimSize = 1, onEffect = (_effect: string): void => {} } = {}
) {
  const effects: string[] = [];
  const failsNow = () => failures > 0 && failures-- > 0;
  const publications: AttachmentPublication[] = (work === 'publication' ? ids : []).map((id) => ({
    id,
    attachmentId: id,
    destination: 'asset-create',
    event: { id },
    leaseId: `lease-${id}`,
    attempts: 0,
  }));
  const confirmations = work === 'confirmation' ? [...ids] : [];
  const alerts = work === 'operator alert' ? [...ids] : [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, request: { body: string }) => {
      if (failsNow()) return new Response(null, { status: 503 });
      effects.push(`notified ${JSON.parse(request.body).recoveryId}`);
      return new Response(null, { status: 200 });
    })
  );
  const next = vi.fn(async () => {
    const id = confirmations[0];
    if (!id) return null;
    return {
      subject: 'asset.results.user',
      data: new TextEncoder().encode(
        JSON.stringify({
          specversion: '1.0',
          id: `result-${id}`,
          source: 'https://wallpaperdb/asset',
          type: 'asset.command.result',
          time: '2026-12-25T00:00:00.000Z',
          datacontenttype: 'application/json',
          causationsource: 'https://wallpaperdb/user',
          causationid: `create-${id}`,
          data: {
            commandId: `command-${id}`,
            applicationReference: id,
            outcome: 'created',
            assetId: `asset-${id}`,
          },
        })
      ),
      info: { redeliveryCount: 0, deliveryCount: 1, consumer: 'results_user' },
      ack: () => {
        confirmations.shift();
        effects.push(`acknowledged ${id}`);
      },
      nak: (delay: number) => effects.push(`redeliver ${id} after ${delay}`),
    };
  });
  const claim = vi.fn(() => Effect.sync(() => publications.splice(0, claimSize)));
  const connectToBroker = vi.fn().mockResolvedValue({
    jetstream: () => ({
      consumers: { get: async () => ({ next }) },
      publish: async (_subject: string, _body: string, options: { msgID: string }) => {
        if (failsNow()) throw new Error('Injected publish failure');
        effects.push(`published ${options.msgID.replace('https://wallpaperdb/user#', '')}`);
      },
    }),
    drain: async () => {},
    close: async () => {},
    isClosed: () => false,
  });
  const runtime = ManagedRuntime.make(
    attachmentBrokerLayer(
      {
        natsUrl: 'nats://controlled.test:4222',
        credential: { user: 'test', password: 'test' },
        operatorNotification: { url: 'https://controlled.test/events', token: 'test' },
        maxAttempts: 3,
        retryDelayMs: 100,
        pollMs,
        shutdownTimeoutMs: 2000,
      },
      connectToBroker
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          noErasureResults,
          Layer.succeed(PictureAttachments, {
            begin: unexpected,
            beginImport: unexpected,
            get: unexpected,
            expectSource: unexpected,
            cancel: unexpected,
            sourceAccepted: unexpected,
            assetResult: (result) =>
              Effect.suspend(() => {
                if (failsNow())
                  return Effect.fail(
                    new AttachmentFailure({ operation: 'assetResult', cause: 'injected' })
                  );
                effects.push(`stored ${result.attachmentId}`);
                onEffect(`stored ${result.attachmentId}`);
                return Effect.succeed('applied' as const);
              }),
          }),
          Layer.succeed(AttachmentDelivery, {
            claim,
            complete: (p) => Effect.sync(() => effects.push(`completed ${p.id}`)),
            failed: (p) =>
              Effect.sync(() => {
                publications.unshift(p);
                effects.push(`retry ${p.id} later`);
              }),
            alerts: () =>
              Effect.sync(() =>
                alerts
                  .slice(0, 1)
                  .map((id) => ({ id, quarantineId: id, scope: 'outbox', reason: 'exhausted' }))
              ),
            alerted: () => Effect.sync(() => effects.push(`recorded ${alerts.shift()}`)),
            quarantine: unexpected,
            recover: unexpected,
            retainedConfirmation: unexpected,
            confirmationRecovered: unexpected,
          })
        )
      )
    )
  );
  return {
    effects,
    polls: work === 'confirmation' ? next : claim,
    start: async () => {
      const started = runtime.runPromise(AttachmentHealth);
      await vi.advanceTimersByTimeAsync(0);
      await started;
    },
    stop: async () => {
      const stopped = runtime.dispose();
      await vi.advanceTimersByTimeAsync(pollMs);
      await stopped;
    },
  };
}

it.each([
  { work: 'confirmation' as const, steps: ['stored', 'acknowledged'] },
  { work: 'publication' as const, steps: ['published', 'completed'] },
  { work: 'operator alert' as const, steps: ['notified', 'recorded'] },
])(
  'handles every queued $work in order without waiting between them, then polls once per interval',
  drivingAdapterUnitTests,
  async ({ work, steps }) => {
    const worker = startWorker(work);
    try {
      await worker.start();
      expect(worker.effects).toEqual(ids.flatMap((id) => steps.map((step) => `${step} ${id}`)));
      expect(worker.polls).toHaveBeenCalledTimes(ids.length + 1);
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(worker.polls).toHaveBeenCalledTimes(ids.length + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.polls).toHaveBeenCalledTimes(ids.length + 2);
    } finally {
      await worker.stop();
    }
  }
);

it.each([
  { work: 'confirmation' as const, failure: ['redeliver first after 100'], done: 'acknowledged' },
  { work: 'publication' as const, failure: ['retry first later'], done: 'completed' },
  { work: 'operator alert' as const, failure: [], done: 'recorded' },
])(
  'waits a full interval after each failed $work instead of retrying in a hot loop',
  drivingAdapterUnitTests,
  async ({ work, failure, done }) => {
    const worker = startWorker(work, { failures: 2 });
    try {
      await worker.start();
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(worker.effects).toEqual(failure);
      expect(worker.polls).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.effects).toEqual([...failure, ...failure]);
      expect(worker.polls).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(pollMs);
      expect(worker.effects.filter((effect) => effect.startsWith(done))).toEqual(
        ids.map((id) => `${done} ${id}`)
      );
    } finally {
      await worker.stop();
    }
  }
);

it(
  'waits a full interval when only part of a claimed batch was published',
  drivingAdapterUnitTests,
  async () => {
    const worker = startWorker('publication', { failures: 1, claimSize: 2 });
    const firstBatch = ['retry first later', 'published second', 'completed second'];
    try {
      await worker.start();
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(worker.effects).toEqual(firstBatch);
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.effects.slice(firstBatch.length)).toEqual([
        'published first',
        'completed first',
        'published third',
        'completed third',
      ]);
    } finally {
      await worker.stop();
    }
  }
);

it('stops between confirmations when shut down mid-drain', drivingAdapterUnitTests, async () => {
  let shutdown: Promise<void> | undefined;
  const worker = startWorker('confirmation', {
    onEffect: (effect) => {
      if (effect === 'stored first') shutdown = worker.stop();
    },
  });
  await worker.start();
  await shutdown;
  expect(worker.effects).toEqual(['stored first', 'acknowledged first']);
});
