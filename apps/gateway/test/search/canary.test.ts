import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildVersionedProfile as profile } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serviceCompositionTests } from '../tags.js';

describe('Gateway versions side by side', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  beforeAll(() => stack.setup(), openSearchDsl.setupTimeout);
  afterAll(() => stack.destroy());
  afterEach(async () => {
    await stack.closeManagedApps();
    // Consumers outlive their Gateway, so a later one of the same version would replay these events.
    await stack.nats.purgeAllStreams();
  });

  it('opens a new version once it is complete and rolls back without restoring erased Profiles', async () => {
    const v1 = await stack.startGateway(stack.versionConfig(1, 'old'), { backfills: [] });
    await v1.expectEventuallyReady();
    await stack.publishLegacyProfileEvent('profile.created', profile('kept', 1));
    await stack.publishLegacyProfileEvent('profile.created', profile('erased', 1));
    await expect.poll(() => v1.hasProfile('kept'), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => v1.hasProfile('erased'), { timeout: 10_000 }).toBe(true);
    // The events have expired: only the owning service still knows both Profiles.
    await stack.nats.purgeAllStreams();

    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const owner = await stack.serveProfileBackfillOwner(
      new Map([
        ['erased', 1],
        ['kept', 1],
      ]),
      () => answered
    );
    const v2Config = stack.versionConfig(2, 'new');
    const v2 = await stack.startGateway(v2Config, { backfills: [owner.collection] });
    await expect.poll(owner.reads, { timeout: 10_000 }).toBe(1);

    const waiting = await v2.ready();
    expect(waiting.statusCode).toBe(503);
    expect(waiting.json().reason).toBe('The catalogue backfill has not completed');
    expect((await v1.ready()).statusCode).toBe(200);

    // The owner has read `erased` for its answer; the deletion overtakes that answer.
    await stack.publishLegacyProfileEvent('profile.deleted', { id: 'erased', version: 2 });
    await expect.poll(() => v1.hasProfile('erased'), { timeout: 10_000 }).toBe(false);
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
    expect(await v2.hasProfile('kept')).toBe(true);
    expect(await v2.hasProfile('erased')).toBe(false);
    expect((await v2.operateBackfills('GET')).json()).toMatchObject({
      projectionVersion: 2,
      catalogue: 'complete',
      backfills: [{ source: 'profiles', required: true, state: 'completed', pages: 1, facts: 2 }],
    });

    // Both versions kept receiving events, so traffic can go back to version 1.
    await stack.publishLegacyProfileEvent('profile.created', profile('new', 1));
    for (const gateway of [v1, v2]) {
      await expect.poll(() => gateway.hasProfile('new'), { timeout: 10_000 }).toBe(true);
    }
    expect((await v1.ready()).statusCode).toBe(200);
    expect(await v1.hasProfile('kept')).toBe(true);
    expect(await v1.hasProfile('erased')).toBe(false);

    await v2.close();
    const restarted = await stack.startGateway(v2Config, { backfills: [owner.collection] });
    await restarted.expectEventuallyReady(10_000);
    expect(owner.reads()).toBe(1);
  });

  it('opens a new version without backfills only after it handled the retained events', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `retained-${index}`);
    await Promise.all(
      ids.map((id) => stack.publishLegacyProfileEvent('profile.created', profile(id, 1)))
    );
    const gateway = await stack.startGateway(stack.versionConfig(3, 'no_backfills'), {
      backfills: [],
    });
    await gateway.expectEventuallyReady(15_000, 10);
    for (const id of ids.slice(-5)) expect(await gateway.hasProfile(id), id).toBe(true);
  });

  it('opens a fresh first version without an operator', async () => {
    const { collection } = await stack.serveProfileBackfillOwner(new Map());
    const gateway = await stack.startGateway(stack.versionConfig(1, 'fresh'), {
      backfills: [collection],
    });
    await gateway.expectEventuallyReady();
  });

  it('stays ready when a backfill is registered for its existing index', async () => {
    const config = stack.versionConfig(1, 'existing');
    const first = await stack.startGateway(config, { backfills: [] });
    await first.expectEventuallyReady();
    await first.close();

    const { collection, reads } = await stack.serveProfileBackfillOwner(new Map([['missed', 1]]));
    const gateway = await stack.startGateway(config, { backfills: [collection] });
    expect((await gateway.ready()).statusCode).toBe(200);
    expect(reads()).toBe(0);
    expect(await gateway.hasProfile('missed')).toBe(false);

    expect((await gateway.operateBackfills('POST', '/profiles')).statusCode).toBe(202);
    await expect.poll(() => gateway.hasProfile('missed'), { timeout: 10_000 }).toBe(true);
    expect((await gateway.ready()).statusCode).toBe(200);
  });
});
