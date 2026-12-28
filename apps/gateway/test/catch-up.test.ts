import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { Tally } from './dsl/protocols/change-signal.js';
import { drivingAdapterIntegrationTests } from './tags.js';

describe('Live projection catch-up', drivingAdapterIntegrationTests, () => {
  const broker = gatewayDsl.nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  /** Handles a deletion only once the test releases its Profile. */
  function consume(projectionVersion: number) {
    const project = gatewayDsl.nats.controlledProjection();
    const release = project.holdProfileDeletions();
    const live = broker.startLiveProjection(project, { projectionVersion });
    return {
      started: () =>
        project.changes.map((change) => change._tag === 'ProfileDeleted' && change.profileId),
      waitUntilStarted: (count: number) => project.waitForChanges(count),
      release,
      catchUp: live.catchUp,
      ready: live.ready,
    };
  }

  function publishDeletion(id: string) {
    return broker.publish('profile.deleted', {
      eventId: id,
      eventType: 'profile.deleted',
      timestamp: DEFAULT_TIMESTAMP,
      profile: { id, version: 2 },
    });
  }

  it('waits for earlier events but not for later ones', async () => {
    const live = consume(11);
    await live.ready();
    await publishDeletion('earlier');
    await live.waitUntilStarted(1);
    expect(live.started()).toEqual(['earlier']);

    const inspections = new Tally('consumer inspections');
    const connection = await broker.connection();
    connection.subscribe('$JS.API.CONSUMER.INFO.PROFILE.gateway-profiles-v11', {
      callback: () => inspections.add(),
    });
    await connection.flush();

    let caughtUp = false;
    const catchingUp = live.catchUp().finally(() => {
      caughtUp = true;
    });
    // A third inspection means that the first two found the event unfinished.
    await inspections.waitFor(3);
    expect(caughtUp).toBe(false);

    await publishDeletion('later');
    live.release('earlier');
    await live.waitUntilStarted(2);
    expect(live.started()).toEqual(['earlier', 'later']);
    await catchingUp;
    live.release('later');
  });

  it('is immediate when no event concerns the catalogue', async () => {
    const live = consume(12);
    await live.ready();
    await broker.publish('wallpaper.unrelated', '{}');
    await expect(live.catchUp()).resolves.toBeUndefined();
    expect(live.started()).toEqual([]);
  });

  it('includes events from before the consumers were attached', async () => {
    await publishDeletion('retained');
    const live = consume(13);
    await live.ready();
    live.release('retained');
    await live.catchUp();
    expect(live.started()).toEqual(['retained']);
  });
});
