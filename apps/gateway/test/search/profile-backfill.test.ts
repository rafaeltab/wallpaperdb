import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startUserApplication } from '../helpers/user-application.js';

const waiting = { timeout: 20_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new Profile index from User', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  const database = new PostgresTester().withPostgres();
  let user: Awaited<ReturnType<typeof startUserApplication>>;

  beforeAll(async () => {
    await Promise.all([stack.setup(), database.setup()]);
    user = await startUserApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: stack.nats.config.endpoints.fromHost,
      token: gatewayDsl.backfillToken,
    });
  }, openSearchDsl.setupTimeout);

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
      await expect.poll(network.answers, waiting).toBe(1);
      const changed = await user.changeDetails('user_changed', 'Newer', stale.version);
      const appeared = await user.ensure('user_appeared');
      await user.erase('user_erased');
      await expect
        .poll(async () => {
          const consumer = await manager.consumers.info('PROFILE', 'gateway-profiles-v2');
          return [consumer.delivered.consumer_seq, consumer.num_pending, consumer.num_ack_pending];
        }, waiting)
        .toEqual([3, 0, 0]);
      expect((await gateway.ready()).statusCode).toBe(503);

      network.deliver();
      await gateway.expectEventuallyReady(waiting.timeout);

      for (const profile of [steady, changed, appeared]) {
        const result = await gateway.query(
          `{ profile(id: "${profile.id}") { id handle displayName biographyMarkdown version createdAt updatedAt } }`
        );
        expect(result.body.data).toEqual({ profile });
      }
      const erasedResult = await gateway.query(
        `{ profile(id: "user_erased") { id } profileByHandle(handle: "${erased.handle}") { profile { id } } }`
      );
      expect(erasedResult.body.data).toEqual({ profile: null, profileByHandle: null });

      const aliasResult = await gateway.profileByHandle(
        'name-of-user-steady',
        'isAlias canonicalHandle'
      );
      expect(aliasResult.data).toEqual({
        profileByHandle: { isAlias: true, canonicalHandle: 'steady-address' },
      });
    } finally {
      network.deliver();
      await gateway.close();
      await Promise.all([network.close(), others.close()]);
    }
  });
});
