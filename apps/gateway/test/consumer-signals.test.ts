import type { Msg, NatsConnection } from 'nats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { ConsumerSignals } from './dsl/protocols/consumer-signals.js';
import { drivingAdapterIntegrationTests, functionalDetailTests } from './tags.js';

const consumer = 'gateway-wallpaper-published-v1';
const published = JSON.stringify({
  eventId: 'published',
  eventType: 'wallpaper.published',
  timestamp: '2026-09-15T12:00:00.000Z',
  wallpaperId: 'wallpaper',
  contributorId: 'profile',
  assetId: 'asset',
  firstSourceId: 'source',
  initialAnalysisSourceId: 'source',
});

describe('Waiting for a published event', drivingAdapterIntegrationTests, () => {
  const broker = gatewayDsl.nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  it('ends once the consumer has projected and acknowledged the event', async () => {
    const project = gatewayDsl.nats.controlledProjection();
    const release = project.holdAll();
    await broker.startConsumer(project);
    let ended = false;
    const waiting = broker.signals
      .publishProjected('wallpaper.published', published, [consumer])
      .finally(() => {
        ended = true;
      });
    await project.waitForChanges(1);
    // A round trip to the broker gives a premature acknowledgement the time to arrive.
    expect(await broker.consumerPending('WALLPAPER', consumer)).toEqual({
      waiting: 0,
      unacknowledged: 1,
    });
    expect(ended).toBe(false);
    release();
    await waiting;
    expect(await broker.consumerPending('WALLPAPER', consumer)).toEqual({
      waiting: 0,
      unacknowledged: 0,
    });
  });

  it('fails at once when the consumer quarantines the event', async () => {
    const project = gatewayDsl.nats.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    await expect(
      broker.signals.publishProjected('wallpaper.published', published, [consumer])
    ).rejects.toThrow(
      /^gateway-wallpaper-published-v1 quarantined wallpaper\.published \(WALLPAPER sequence \d+\) with outcome Rejected/
    );
  });

  it('names the consumer that did not acknowledge the event in time', async () => {
    const project = gatewayDsl.nats.controlledProjection();
    project.holdAll();
    await broker.startConsumer(project, { shutdownTimeoutMs: 30 });
    await expect(
      broker.signals.publishProjected('wallpaper.published', published, [consumer], 50)
    ).rejects.toThrow(
      /^Timed out waiting for gateway-wallpaper-published-v1 to acknowledge wallpaper\.published \(WALLPAPER sequence \d+\)$/
    );
  });
});

function createFakeNatsConnection() {
  const callbacks = new Map<string, (error: unknown, message: Msg) => void>();
  const connection = {
    subscribe(subject: string, options?: { callback?: (error: unknown, message: Msg) => void }) {
      if (options?.callback) callbacks.set(subject, options.callback);
      return {};
    },
    publish(_subject: string, data?: Uint8Array, options?: { reply?: string }) {
      if (!options?.reply) return;
      for (const [pattern, callback] of callbacks) {
        if (pattern.endsWith('.*') && options.reply.startsWith(pattern.slice(0, -1))) {
          callback(null, { subject: options.reply, data: data ?? new Uint8Array() } as Msg);
        }
      }
    },
    flush: async () => undefined,
  } as unknown as NatsConnection;

  const emitAck = (subject: string, payload: string) => {
    const callback = callbacks.get('$JS.ACK.>');
    if (!callback) throw new Error('Expected $JS.ACK.> subscription');
    const data = new TextEncoder().encode(payload);
    callback(null, { subject, data, string: () => payload } as Msg);
  };

  return { connection, emitAck };
}

describe('Waiting for broker state', functionalDetailTests, () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves when broker state flips without a $JS.ACK.> signal', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { connection } = createFakeNatsConnection();
    const signals = await ConsumerSignals.observe(connection);
    let ready = false;
    let checks = 0;
    let resolveFirstCheck: (() => void) | undefined;
    const firstCheckDone = new Promise<void>((resolve) => {
      resolveFirstCheck = resolve;
    });

    const waiting = signals.waitForBrokerState(
      async () => {
        checks++;
        if (checks === 1) {
          resolveFirstCheck?.();
          return false;
        }
        return ready;
      },
      () => 'pull prefetch state without acknowledgement',
      5_000,
      25
    );
    await firstCheckDone;
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    ready = true;
    await vi.advanceTimersByTimeAsync(25);
    await waiting;
    expect(checks).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes immediately on a $JS.ACK.> signal without waiting for periodic re-checks', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { connection, emitAck } = createFakeNatsConnection();
    const signals = await ConsumerSignals.observe(connection);
    let ready = false;
    let checks = 0;
    let resolveFirstCheck: (() => void) | undefined;
    const firstCheckDone = new Promise<void>((resolve) => {
      resolveFirstCheck = resolve;
    });

    const waiting = signals.waitForBrokerState(
      async () => {
        checks++;
        if (checks === 1) {
          resolveFirstCheck?.();
          return false;
        }
        return ready;
      },
      () => 'ack-driven broker state',
      5_000,
      30_000
    );
    await firstCheckDone;
    await Promise.resolve();
    ready = true;
    emitAck('$JS.ACK.WALLPAPER.gateway-wallpaper-published-v1.1.1.1.1700000000000000000.0', '+ACK');
    await waiting;
    expect(checks).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out with the described reason when state never holds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { connection } = createFakeNatsConnection();
    const signals = await ConsumerSignals.observe(connection);

    await expect(
      signals.waitForBrokerState(
        async () => false,
        () => 'broker state that never holds',
        50,
        25
      )
    ).rejects.toThrow('Timed out waiting for broker state that never holds');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops polling when the broker state check rejects', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { connection } = createFakeNatsConnection();
    const signals = await ConsumerSignals.observe(connection);
    let checks = 0;
    let resolveFirstCheck: (() => void) | undefined;
    const firstCheckDone = new Promise<void>((resolve) => {
      resolveFirstCheck = resolve;
    });

    const waiting = signals.waitForBrokerState(
      async () => {
        checks++;
        if (checks === 1) {
          resolveFirstCheck?.();
          return false;
        }
        throw new Error('broker query failed');
      },
      () => 'failing broker state check',
      5_000,
      25
    );
    const outcome = waiting.catch((error: unknown) => error);
    await firstCheckDone;
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(25);
    expect(await outcome).toEqual(new Error('broker query failed'));
    expect(vi.getTimerCount()).toBe(0);
  });
});
