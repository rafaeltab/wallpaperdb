import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildVersionedProfile as profile } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

describe('Gateway versions side by side', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealStack({ app: false });
  beforeAll(() => stack.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => stack.destroy());
  afterEach(async () => {
    await stack.closeManagedApps();
    // Durable consumers outlive their Gateway, so later projectionVersion 1 cases would replay prior events.
    await stack.nats.purgeAllStreams();
  });

  it('opens a new version once it is complete and rolls back without restoring erased Profiles', async () => {
    const ids = stack.aliases();
    const kept = ids.profile('kept');
    const erased = ids.profile('erased');
    const fresh = ids.profile('new');

    const v1 = await stack.startGateway(stack.versionConfig(1, ids.index('old')), {
      backfills: [],
    });
    await v1.expectEventuallyReady();
    await stack.publishLegacyProfileEvent('profile.created', profile(kept, 1));
    await stack.publishLegacyProfileEvent('profile.created', profile(erased, 1));
    await v1.expectProfileEventuallyVisible(kept);
    await v1.expectProfileEventuallyVisible(erased);
    // The events have expired: only the owning service still knows both Profiles.
    await stack.nats.purgeAllStreams();

    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const owner = await stack.serveProfileBackfillOwner(
      new Map([
        [erased, 1],
        [kept, 1],
      ]),
      () => answered
    );
    const v2Config = stack.versionConfig(2, ids.index('new'));
    const v2 = await stack.startGateway(v2Config, { backfills: [owner.collection] });
    await expect.poll(owner.reads, { timeout: 10_000 }).toBe(1);

    await v2.expectNotReady('The catalogue backfill has not completed');
    await v1.expectReady();

    // The owner has read `erased` for its answer; the deletion overtakes that answer.
    await stack.publishLegacyProfileEvent('profile.deleted', { id: erased, version: 2 });
    await v1.expectProfileEventuallyAbsent(erased);
    const manager = await (await stack.nats.getConnection()).jetstreamManager();
    await expect
      .poll(
        async () => {
          const consumer = await manager.consumers.info('PROFILE', 'gateway-profiles-v2');
          return [consumer.num_pending, consumer.num_ack_pending, consumer.delivered.consumer_seq];
        },
        { timeout: 10_000 }
      )
      .toEqual([0, 0, 1]);
    answer();

    await v2.expectEventuallyReady();
    await v2.expectProfileVisible(kept);
    await v2.expectProfileAbsent(erased);
    await v2.expectBackfillStatus({
      projectionVersion: 2,
      catalogue: 'complete',
      backfills: [{ source: 'profiles', required: true, state: 'completed', pages: 1, facts: 2 }],
    });

    // Both versions kept receiving events, so traffic can go back to version 1.
    await stack.publishLegacyProfileEvent('profile.created', profile(fresh, 1));
    for (const gateway of [v1, v2]) {
      await gateway.expectProfileEventuallyVisible(fresh);
    }
    await v1.expectReady();
    await v1.expectProfileVisible(kept);
    await v1.expectProfileAbsent(erased);

    await v2.close();
    const restarted = await stack.startGateway(v2Config, { backfills: [owner.collection] });
    await restarted.expectEventuallyReady(10_000);
    expect(owner.reads()).toBe(1);
  });

  it('opens a new version without backfills only after it handled the retained events', async () => {
    const ids = stack.aliases();
    const retained = Array.from({ length: 20 }, (_, index) => ids.profile(`retained-${index}`));
    await Promise.all(
      retained.map((id) => stack.publishLegacyProfileEvent('profile.created', profile(id, 1)))
    );
    const gateway = await stack.startGateway(stack.versionConfig(3, ids.index('no-backfills')), {
      backfills: [],
    });
    await gateway.expectEventuallyReady(15_000, 10);
    for (const id of retained.slice(-5)) await gateway.expectProfileVisible(id, undefined, id);
  });

  it('opens a fresh first version without an operator', async () => {
    const ids = stack.aliases();
    const { collection } = await stack.serveProfileBackfillOwner(new Map());
    const gateway = await stack.startGateway(stack.versionConfig(1, ids.index('fresh')), {
      backfills: [collection],
    });
    await gateway.expectEventuallyReady();
  });

  it('stays ready when a backfill is registered for its existing index', async () => {
    const ids = stack.aliases();
    const missed = ids.profile('missed');
    const config = stack.versionConfig(1, ids.index('existing'));
    const first = await stack.startGateway(config, { backfills: [] });
    await first.expectEventuallyReady();
    await first.close();

    const { collection, reads } = await stack.serveProfileBackfillOwner(new Map([[missed, 1]]));
    const gateway = await stack.startGateway(config, { backfills: [collection] });
    await gateway.expectReady();
    expect(reads()).toBe(0);
    await gateway.expectProfileAbsent(missed);

    expect((await gateway.operateBackfills('POST', '/profiles')).statusCode).toBe(202);
    await gateway.expectProfileEventuallyVisible(missed);
    await gateway.expectReady();
  });
});
