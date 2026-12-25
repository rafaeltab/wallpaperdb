import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startUserApplication } from '../helpers/user-application.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const waiting = { timeout: 20_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new Profile index from User', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const database = new PostgresTester().withPostgres();
  let user: Awaited<ReturnType<typeof startUserApplication>>;
  beforeAll(async () => {
    await Promise.all([tester.setup(), database.setup()]);
    user = await startUserApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: tester.nats.config.endpoints.fromHost,
      token,
    });
  }, searchSetupTimeout);
  afterAll(async () => {
    await user?.stop();
    await Promise.all([database.destroy(), tester.destroy()]);
  });

  /** Holds User's answers back after User produced them, like a slow network. */
  async function slowNetwork() {
    const network = Fastify();
    let deliver = () => {};
    const delivered = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    let answers = 0;
    network.post('/internal/backfill/profiles', async (request, reply) => {
      const answer = await fetch(`${user.url}${request.url}`, {
        method: 'POST',
        headers: {
          authorization: request.headers.authorization ?? '',
          'content-type': 'application/json',
        },
        body: JSON.stringify(request.body),
      });
      const body = await answer.text();
      answers++;
      await delivered;
      return reply.code(answer.status).type('application/json').send(body);
    });
    const origin = await network.listen({ port: 0, host: '127.0.0.1' });
    return { origin, deliver, answers: () => answers, close: () => network.close() };
  }
  async function query(gateway: FastifyInstance, body: string) {
    const response = await gateway.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query: `{ ${body} }` },
    });
    return response.json().data;
  }

  it('matches User after Profiles changed, appeared and were erased behind a stale page', async () => {
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const published = async () => (await manager.streams.info('PROFILE')).state.last_seq;

    const erased = await user.ensure('user_erased');
    const stale = await user.ensure('user_changed');
    const { version } = await user.ensure('user_steady');
    const steady = await user.changeHandle('user_steady', 'steady-address', version);
    await expect.poll(published, waiting).toBe(4);
    // The events have expired: only User still knows these Profiles.
    await manager.streams.purge('PROFILE');

    const network = await slowNetwork();
    const gateway = await createApp(
      {
        ...tester.getGatewayConfig(),
        projectionVersion: 2,
        userServiceUrl: network.origin,
        backfillServiceToken: Redacted.make(token),
      },
      { logger: false, enableOtel: false }
    );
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
      expect((await gateway.inject({ url: '/ready' })).statusCode).toBe(503);

      network.deliver();
      await expect
        .poll(async () => (await gateway.inject({ url: '/ready' })).statusCode, waiting)
        .toBe(200);

      for (const profile of [steady, changed, appeared])
        expect(
          await query(
            gateway,
            `profile(id: "${profile.id}") { id handle displayName biographyMarkdown version createdAt updatedAt }`
          )
        ).toEqual({ profile });
      expect(
        await query(
          gateway,
          `profile(id: "user_erased") { id }
           profileByHandle(handle: "${erased.handle}") { profile { id } }`
        )
      ).toEqual({ profile: null, profileByHandle: null });
      expect(
        await query(
          gateway,
          'profileByHandle(handle: "name-of-user-steady") { isAlias canonicalHandle }'
        )
      ).toEqual({ profileByHandle: { isAlias: true, canonicalHandle: 'steady-address' } });
    } finally {
      network.deliver();
      await gateway.close();
      await network.close();
    }
  });
});
