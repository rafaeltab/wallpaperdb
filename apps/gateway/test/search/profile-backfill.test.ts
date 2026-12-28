import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/index.js';
import {
  serveEmptyOwners,
  slowNetwork,
  startUserApplication,
} from '../dsl/protocols/owner-applications.js';
import { serviceCompositionTests } from '../tags.js';

const waiting = { timeout: 20_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new Profile index from User', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealStack({ app: false });
  const database = new PostgresTester().withPostgres();
  let user: Awaited<ReturnType<typeof startUserApplication>>;

  beforeAll(async () => {
    await Promise.all([stack.setup(), database.setup()]);
    user = await startUserApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: stack.nats.config.endpoints.fromHost,
      token: gatewayDsl.backfillToken,
    });
  }, gatewayDsl.openSearch.setupTimeout);

  afterAll(async () => {
    await user?.stop();
    await Promise.all([database.destroy(), stack.destroy()]);
  });

  it('matches User after Profiles changed, appeared and were erased behind a stale page', async () => {
    const manager = await (await stack.nats.getConnection()).jetstreamManager();
    const published = async () => (await manager.streams.info('PROFILE')).state.last_seq;

    const erased = await user.ensure('user_erased');
    const stale = await user.ensure('user_changed');
    const { version } = await user.ensure('user_steady');
    const steady = await user.changeHandle('user_steady', 'steady-address', version);
    await expect.poll(published, waiting).toBe(4);
    // The events have expired: only User still knows these Profiles.
    await manager.streams.purge('PROFILE');

    const network = await slowNetwork(user.url);
    const others = await serveEmptyOwners();
    const gateway = await stack.startGateway({
      ...stack.getGatewayConfig(),
      projectionVersion: 2,
      userServiceUrl: network.origin,
      wallpaperServiceUrl: others.origin,
      colorExtractorServiceUrl: others.origin,
      assetPrivateUrl: others.origin,
      backfillServiceToken: Redacted.make(gatewayDsl.backfillToken),
    });
    try {
      await network.answers.waitFor(1, waiting.timeout);
      const changed = await user.changeDetails('user_changed', 'Newer', stale.version);
      const appeared = await user.ensure('user_appeared');
      await user.erase('user_erased');
      const consumer = 'gateway-profiles-v2';
      await stack.waitForAcknowledgements('PROFILE', consumer, 3, waiting.timeout);
      expect(await manager.consumers.info('PROFILE', consumer)).toMatchObject({
        delivered: { consumer_seq: 3 },
        num_pending: 0,
        num_ack_pending: 0,
      });
      await gateway.expectNotReady();

      network.deliver();
      await gateway.expectEventuallyReady(waiting.timeout);

      for (const profile of [steady, changed, appeared]) {
        await gateway.expectProfileVisible(profile.id, profile);
      }
      await gateway.expectProfileAbsent('user_erased');
      await gateway.expectHandleUnknown(erased.handle);

      await gateway.expectHandleResolvesTo('name-of-user-steady', {
        isAlias: true,
        canonicalHandle: 'steady-address',
      });
    } finally {
      network.deliver();
      await gateway.close();
      await Promise.all([network.close(), others.close()]);
    }
  });
});
