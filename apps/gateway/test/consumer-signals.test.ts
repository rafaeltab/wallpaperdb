import { Deferred, Effect } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionOutcome } from '../src/capabilities/projection/index.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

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
    const release = Deferred.makeUnsafe<ProjectionOutcome>();
    project.respond = () => Deferred.await(release);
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
    await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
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
    project.respond = () => Effect.never;
    await broker.startConsumer(project, { shutdownTimeoutMs: 30 });
    await expect(
      broker.signals.publishProjected('wallpaper.published', published, [consumer], 50)
    ).rejects.toThrow(
      /^Timed out after 50 ms waiting for gateway-wallpaper-published-v1 to acknowledge wallpaper\.published \(WALLPAPER sequence \d+\)$/
    );
  });
});
