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
    const scope = stack.scoped();
    const { aliases } = scope;
    const v1 = await stack.startGateway(stack.versionConfig(1, aliases.index('old')), {
      backfills: [],
    });
    await v1.expectEventuallyReady();
    const throughV1 = stack.scoped({ gateway: v1, aliases });
    await scope.publishProfile(profile('kept', 1));
    await scope.publishProfile(profile('erased', 1));
    await throughV1.expectProfileVisible('kept');
    await throughV1.expectProfileVisible('erased');
    // The events have expired: only the owning service still knows both Profiles.
    await stack.nats.purgeAllStreams();

    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const owner = await stack.serveProfileBackfillOwner(
      new Map([
        [aliases.profile('erased'), 1],
        [aliases.profile('kept'), 1],
      ]),
      () => answered
    );
    const v2Config = stack.versionConfig(2, aliases.index('new'));
    const v2 = await stack.startGateway(v2Config, { backfills: [owner.collection] });
    const throughV2 = stack.scoped({ gateway: v2, aliases });
    await owner.reads.waitFor(1);

    await v2.expectNotReady('The catalogue backfill has not completed');
    await v1.expectReady();

    // The owner has read `erased` for its answer; the deletion overtakes that answer.
    await scope.eraseProfile('erased', 2);
    await throughV1.expectProfileAbsent('erased');
    const manager = await (await stack.nats.getConnection()).jetstreamManager();
    expect(await manager.consumers.info('PROFILE', 'gateway-profiles-v2')).toMatchObject({
      num_pending: 0,
      num_ack_pending: 0,
      delivered: { consumer_seq: 1 },
    });
    answer();

    await v2.expectEventuallyReady();
    await throughV2.expectProfileVisible('kept');
    await throughV2.expectProfileAbsent('erased');
    await v2.expectBackfillStatus({
      projectionVersion: 2,
      catalogue: 'complete',
      backfills: [{ source: 'profiles', required: true, state: 'completed', pages: 1, facts: 2 }],
    });

    // Both versions kept receiving events, so traffic can go back to version 1.
    await scope.publishProfile(profile('new', 1));
    for (const gateway of [throughV1, throughV2]) {
      await gateway.expectProfileVisible('new');
    }
    await v1.expectReady();
    await throughV1.expectProfileVisible('kept');
    await throughV1.expectProfileAbsent('erased');

    await v2.close();
    const restarted = await stack.startGateway(v2Config, { backfills: [owner.collection] });
    await restarted.expectEventuallyReady(10_000);
    expect(owner.reads.value).toBe(1);
  });

  it('opens a new version without backfills only after it handled the retained events', async () => {
    const { aliases } = stack.scoped();
    const retained = Array.from({ length: 20 }, (_, index) => `retained-${index}`);
    await Promise.all(
      retained.map((id) =>
        stack.publishLegacyProfileEvent('profile.created', profile(aliases.profile(id), 1), {
          awaitProjection: false,
        })
      )
    );
    const gateway = await stack.startGateway(
      stack.versionConfig(3, aliases.index('no-backfills')),
      {
        backfills: [],
      }
    );
    await gateway.expectEventuallyReady(15_000, 10);
    const scope = stack.scoped({ gateway, aliases });
    for (const id of retained.slice(-5)) await scope.expectProfileVisible(id);
  });

  it('opens a fresh first version without an operator', async () => {
    const { aliases } = stack.scoped();
    const { collection } = await stack.serveProfileBackfillOwner(new Map());
    const gateway = await stack.startGateway(stack.versionConfig(1, aliases.index('fresh')), {
      backfills: [collection],
    });
    await gateway.expectEventuallyReady();
  });

  it('stays ready when a backfill is registered for its existing index', async () => {
    const { aliases } = stack.scoped();
    const missed = aliases.profile('missed');
    const config = stack.versionConfig(1, aliases.index('existing'));
    const first = await stack.startGateway(config, { backfills: [] });
    await first.expectEventuallyReady();
    await first.close();

    const { collection, reads } = await stack.serveProfileBackfillOwner(new Map([[missed, 1]]));
    const gateway = await stack.startGateway(config, { backfills: [collection] });
    await gateway.expectReady();
    expect(reads.value).toBe(0);
    await stack.scoped({ gateway, aliases }).expectProfileAbsent('missed');

    expect((await gateway.operateBackfills('POST', '/profiles')).statusCode).toBe(202);
    await gateway.expectProfileEventuallyVisible(missed);
    await gateway.expectReady();
  });
});
