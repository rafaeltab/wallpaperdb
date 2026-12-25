import { type BackfillEntity, registerBackfillRoute } from '@wallpaperdb/backfill';
import { Redacted } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type CatalogueBackfill, createApp } from '../../src/app.js';
import type { Config } from '../../src/config.js';
import { profile, published } from '../helpers/profile-tombstone-contract.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const operatorToken = 'gateway-operator-token-of-more-than-32-characters';
const timestamp = '2026-01-01T00:00:00.000Z';

describe('Gateway versions side by side', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const running: FastifyInstance[] = [];
  beforeAll(() => tester.setup(), searchSetupTimeout);
  afterAll(() => tester.destroy());
  afterEach(async () => {
    await Promise.all(running.splice(0).map((app) => app.close()));
    // Consumers outlive their Gateway, so a later one of the same version would replay these events.
    await tester.nats.purgeAllStreams();
  });

  /** The service that owns Profiles, reduced to its backfill route. */
  async function serveOwner(
    profiles: ReadonlyMap<string, number>,
    beforeAnswer: () => Promise<void> = async () => {}
  ) {
    const owner = Fastify();
    running.push(owner);
    let reads = 0;
    registerBackfillRoute(owner, {
      collection: 'profiles',
      token,
      read: async ({ after, limit }) => {
        reads++;
        const entities: BackfillEntity[] = [...profiles]
          .filter(([id]) => after === undefined || id > after)
          .slice(0, limit)
          .map(([id, revision]) => ({ id, revision, snapshot: {} }));
        await beforeAnswer();
        const next = entities.length === limit ? entities.at(-1)?.id : undefined;
        return { entities, ...(next === undefined ? {} : { nextCursor: next }) };
      },
    });
    const origin = await owner.listen({ port: 0, host: '127.0.0.1' });
    const collection: CatalogueBackfill = {
      index: 'profiles',
      collection: 'profiles',
      origin,
      toChange: ({ id, revision }) => published(profile(id, Number(revision))),
    };
    return { owner, collection, reads: () => reads };
  }

  async function start(config: Config, backfills: readonly CatalogueBackfill[] = []) {
    const app = await createApp(config, { logger: false, enableOtel: false, backfills });
    running.push(app);
    return {
      app,
      ready: () => app.inject({ url: '/ready' }),
      found: async (id: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/graphql',
          payload: { query: `{ profile(id: "${id}") { id } }` },
        });
        return response.json().data.profile !== null;
      },
      operate: (method: 'GET' | 'POST', path = '') =>
        app.inject({
          method,
          url: `/internal/backfills${path}`,
          headers: { authorization: `Bearer ${operatorToken}` },
        }),
    };
  }
  function version(projectionVersion: number, name: string): Config {
    return {
      ...tester.getGatewayConfig(),
      projectionVersion,
      opensearchIndex: tester.search.index(`wallpapers_${name}`),
      opensearchProfileIndex: tester.search.index(`profiles_${name}`),
      opensearchAssetColorsIndex: tester.search.index(`asset-colors_${name}`),
      opensearchAssetCapabilitiesIndex: tester.search.index(`asset-capabilities_${name}`),
      backfillServiceToken: Redacted.make(token),
      operatorToken: Redacted.make(operatorToken),
    };
  }
  async function publish(eventType: 'profile.created' | 'profile.deleted', body: object) {
    const js = await tester.nats.getJsClient();
    const eventId = `${eventType}-${JSON.stringify(body).length}-${crypto.randomUUID()}`;
    await js.publish(eventType, JSON.stringify({ eventId, eventType, timestamp, profile: body }));
  }

  it('opens a new version once it is complete and rolls back without restoring erased Profiles', async () => {
    const v1 = await start(version(1, 'old'));
    await expect.poll(async () => (await v1.ready()).statusCode, { timeout: 15_000 }).toBe(200);
    await publish('profile.created', profile('kept', 1));
    await publish('profile.created', profile('erased', 1));
    await expect.poll(() => v1.found('kept'), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => v1.found('erased'), { timeout: 10_000 }).toBe(true);
    // The events have expired: only the owning service still knows both Profiles.
    await tester.nats.purgeAllStreams();

    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const owner = await serveOwner(
      new Map([
        ['erased', 1],
        ['kept', 1],
      ]),
      () => answered
    );
    const v2Config = version(2, 'new');
    const v2 = await start(v2Config, [owner.collection]);
    await expect.poll(owner.reads, { timeout: 10_000 }).toBe(1);
    const waiting = await v2.ready();
    expect(waiting.statusCode).toBe(503);
    expect(waiting.json().reason).toBe('The catalogue backfill has not completed');
    expect((await v1.ready()).statusCode).toBe(200);

    // The owner has read `erased` for its answer; the deletion overtakes that answer.
    await publish('profile.deleted', { id: 'erased', version: 2 });
    await expect.poll(() => v1.found('erased'), { timeout: 10_000 }).toBe(false);
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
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

    await expect.poll(async () => (await v2.ready()).statusCode, { timeout: 15_000 }).toBe(200);
    expect(await v2.found('kept')).toBe(true);
    expect(await v2.found('erased')).toBe(false);
    expect((await v2.operate('GET')).json()).toMatchObject({
      projectionVersion: 2,
      catalogue: 'complete',
      backfills: [{ source: 'profiles', required: true, state: 'completed', pages: 1, facts: 2 }],
    });

    // Both versions kept receiving events, so traffic can go back to version 1.
    await publish('profile.created', profile('new', 1));
    for (const gateway of [v1, v2])
      await expect.poll(() => gateway.found('new'), { timeout: 10_000 }).toBe(true);
    expect((await v1.ready()).statusCode).toBe(200);
    expect(await v1.found('kept')).toBe(true);
    expect(await v1.found('erased')).toBe(false);

    await v2.app.close();
    const restarted = await start(v2Config, [owner.collection]);
    await expect
      .poll(async () => (await restarted.ready()).statusCode, { timeout: 10_000 })
      .toBe(200);
    expect(owner.reads()).toBe(1);
  });

  it('opens a new version without backfills only after it handled the retained events', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `retained-${index}`);
    await Promise.all(ids.map((id) => publish('profile.created', profile(id, 1))));
    const gateway = await start(version(3, 'no_backfills'));
    await expect
      .poll(async () => (await gateway.ready()).statusCode, { timeout: 15_000, interval: 10 })
      .toBe(200);
    for (const id of ids.slice(-5)) expect(await gateway.found(id), id).toBe(true);
  });

  it('opens a fresh first version without an operator', async () => {
    const { collection } = await serveOwner(new Map());
    const gateway = await start(version(1, 'fresh'), [collection]);
    await expect
      .poll(async () => (await gateway.ready()).statusCode, { timeout: 15_000 })
      .toBe(200);
  });

  it('stays ready when a backfill is registered for its existing index', async () => {
    const config = version(1, 'existing');
    const first = await start(config);
    await expect.poll(async () => (await first.ready()).statusCode, { timeout: 15_000 }).toBe(200);
    await first.app.close();
    const profiles = new Map([['missed', 1]]);
    const { collection, reads } = await serveOwner(profiles);
    const gateway = await start(config, [collection]);
    expect((await gateway.ready()).statusCode).toBe(200);
    expect(reads()).toBe(0);
    expect(await gateway.found('missed')).toBe(false);

    expect((await gateway.operate('POST', '/profiles')).statusCode).toBe(202);
    await expect.poll(() => gateway.found('missed'), { timeout: 10_000 }).toBe(true);
    expect((await gateway.ready()).statusCode).toBe(200);
  });
});
