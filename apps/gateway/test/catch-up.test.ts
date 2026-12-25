import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Deferred, Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { natsProjectionLayer } from '../src/adapters/events/index.js';
import { LiveProjection } from '../src/capabilities/backfill/index.js';
import { ProjectCatalogue } from '../src/capabilities/projection/index.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

describe('Live projection catch-up', drivingAdapterIntegrationTests, () => {
  const Tester = createDefaultTesterBuilder()
    .with(DockerTesterBuilder)
    .with(NatsTesterBuilder)
    .build();
  const tester = new Tester()
    .withNats((nats) => nats.withJetstream())
    .withStream('WALLPAPER')
    .withStream('PROFILE')
    .withStream('ASSET');
  const runtimes: ManagedRuntime.ManagedRuntime<LiveProjection, unknown>[] = [];
  beforeAll(() => tester.setup());
  afterAll(() => tester.destroy());
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    await tester.nats.purgeAllStreams();
  });

  /** Handles a deletion only once the test releases its Profile. */
  function consume(projectionVersion: number) {
    const releases = new Map<string, Deferred.Deferred<void>>();
    const started: string[] = [];
    const released = (id: string) => {
      const release = releases.get(id) ?? Deferred.makeUnsafe<void>();
      releases.set(id, release);
      return release;
    };
    const runtime = ManagedRuntime.make(
      natsProjectionLayer({
        url: tester.nats.config.endpoints.fromHost,
        projectionVersion,
        shutdownTimeoutMs: 100,
      }).pipe(
        Layer.provide(
          Layer.succeed(ProjectCatalogue, {
            record: (change) =>
              Effect.gen(function* () {
                if (change._tag !== 'ProfileDeleted') return { _tag: 'Ignored' };
                started.push(change.profileId);
                yield* Deferred.await(released(change.profileId));
                return { _tag: 'Completed' };
              }),
          })
        )
      )
    );
    runtimes.push(runtime);
    return {
      started,
      release: (id: string) => Effect.runSync(Deferred.succeed(released(id), undefined)),
      catchUp: () => runtime.runFork(LiveProjection.use((live) => live.catchUp())),
      ready: () => runtime.runPromise(LiveProjection),
    };
  }
  async function publishDeletion(id: string) {
    const js = await tester.nats.getJsClient();
    await js.publish(
      'profile.deleted',
      JSON.stringify({
        eventId: id,
        eventType: 'profile.deleted',
        timestamp: '2026-01-01T00:00:00.000Z',
        profile: { id, version: 2 },
      })
    );
  }

  it('waits for earlier events but not for later ones', async () => {
    const live = consume(11);
    await live.ready();
    await publishDeletion('earlier');
    await expect.poll(() => live.started).toEqual(['earlier']);
    const inspected = await tester.nats.getConnection().then((it) => it.jetstreamManager());
    const catchingUp = live.catchUp();
    // Two later inspections of the consumer still find the unfinished event.
    for (let checks = 0; checks < 2; checks++) {
      const { num_ack_pending } = await inspected.consumers.info('PROFILE', 'gateway-profiles-v11');
      expect(num_ack_pending).toBe(1);
      await Effect.runPromise(Effect.sleep('300 millis'));
      expect(catchingUp.pollUnsafe()).toBeUndefined();
    }
    await publishDeletion('later');
    live.release('earlier');
    await expect.poll(() => live.started).toEqual(['earlier', 'later']);
    await Effect.runPromise(Fiber.join(catchingUp));
    live.release('later');
  });

  it('is immediate when no event concerns the catalogue', async () => {
    const live = consume(12);
    await live.ready();
    const js = await tester.nats.getJsClient();
    await js.publish('wallpaper.unrelated', '{}');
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
