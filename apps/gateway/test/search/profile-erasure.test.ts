import { Client } from '@opensearch-project/opensearch';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const timestamp = '2026-01-01T00:00:00.000Z';

describe('Profile erasure through Gateway', serviceCompositionTests, () => {
  const tester = createGatewayTester();
  beforeAll(() => tester.setup(), searchSetupTimeout);
  afterAll(() => tester.destroy());

  async function profileByHandle(handle: string) {
    const response = await tester.getApp().inject({
      method: 'POST',
      url: '/graphql',
      payload: { query: `{ profileByHandle(handle: "${handle}") { profile { id } } }` },
    });
    return response.json();
  }

  it('stops serving a Profile after its deletion is published', async () => {
    const js = await tester.nats.getJsClient();
    const event = { eventId: 'created', eventType: 'profile.created', timestamp };
    const profile = {
      id: 'erased',
      displayName: 'Erased',
      handle: 'erased-handle',
      claimGeneration: 1,
      biographyMarkdown: '',
      pictureAssetId: null,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await js.publish('profile.created', JSON.stringify({ ...event, profile }));
    await expect
      .poll(() => profileByHandle(profile.handle), { timeout: 10_000 })
      .toEqual({ data: { profileByHandle: { profile: { id: 'erased' } } } });
    await js.publish(
      'profile.deleted',
      JSON.stringify({
        ...event,
        eventId: 'deleted',
        eventType: 'profile.deleted',
        profile: { id: 'erased', version: 2 },
      })
    );
    await expect
      .poll(() => profileByHandle(profile.handle), { timeout: 10_000 })
      .toEqual({ data: { profileByHandle: null } });
  });

  it('sweeps expired tombstones when it starts', async () => {
    const { url, profileIndex: index } = tester.search.options;
    const client = new Client({ node: url });
    const id = 'long-erased';
    await client.index({
      index,
      id,
      body: { id, version: 2, deletedAt: timestamp },
      refresh: true,
    });
    const restarted = await createApp(tester.getGatewayConfig(), {
      logger: false,
      enableOtel: false,
    });
    try {
      await expect
        .poll(async () => (await client.exists({ index, id })).body, { timeout: 10_000 })
        .toBe(false);
    } finally {
      await restarted.close();
      await client.close();
    }
  });
});
