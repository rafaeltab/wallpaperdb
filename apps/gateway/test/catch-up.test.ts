import { Deferred, Effect, Fiber } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

describe('Live projection catch-up', drivingAdapterIntegrationTests, () => {
  const broker = gatewayDsl.nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  /** Handles a deletion only once the test releases its Profile. */
  function consume(projectionVersion: number) {
    const releases = new Map<string, Deferred.Deferred<void>>();
    const started: string[] = [];
    const released = (id: string) => {
      const release = releases.get(id) ?? Deferred.makeUnsafe<void>();
      releases.set(id, release);
      return release;
    };
    const live = broker.startLiveProjection(
      {
        record: (change) =>
          Effect.gen(function* () {
            if (change._tag !== 'ProfileDeleted') return { _tag: 'Ignored' };
            started.push(change.profileId);
            yield* Deferred.await(released(change.profileId));
            return { _tag: 'Completed' };
          }),
      },
      { projectionVersion }
    );
    return {
      started,
      release: (id: string) => Effect.runSync(Deferred.succeed(released(id), undefined)),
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
    await expect.poll(() => live.started).toEqual(['earlier']);

    let inspections = 0;
    const connection = await broker.connection();
    connection.subscribe('$JS.API.CONSUMER.INFO.PROFILE.gateway-profiles-v11', {
      callback: () => {
        inspections++;
      },
    });
    await connection.flush();

    const catchingUp = live.catchUp();
    // A third inspection means that the first two found the event unfinished.
    await expect.poll(() => inspections).toBeGreaterThanOrEqual(3);
    expect(catchingUp.pollUnsafe()).toBeUndefined();

    await publishDeletion('later');
    live.release('earlier');
    await expect.poll(() => live.started).toEqual(['earlier', 'later']);
    await Effect.runPromise(Fiber.join(catchingUp));
    live.release('later');
  });

  it('is immediate when no event concerns the catalogue', async () => {
    const live = consume(12);
    await live.ready();
    await broker.publish('wallpaper.unrelated', '{}');
    await expect(Effect.runPromise(Fiber.join(live.catchUp()))).resolves.toBeUndefined();
    expect(live.started).toEqual([]);
  });

  it('includes events from before the consumers were attached', async () => {
    await publishDeletion('retained');
    const live = consume(13);
    await live.ready();
    live.release('retained');
    await Effect.runPromise(Fiber.join(live.catchUp()));
    expect(live.started).toEqual(['retained']);
  });
});
