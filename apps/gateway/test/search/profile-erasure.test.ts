import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serviceCompositionTests } from '../helpers/tags.js';

describe('Profile erasure through Gateway', serviceCompositionTests, () => {
  const gateway = gatewayDsl.withRealAdapters();
  beforeAll(() => gateway.setup(), openSearchDsl.setupTimeout);
  afterAll(() => gateway.destroy());

  it('stops serving a Profile after its deletion is published', async () => {
    const erased = buildProfile('erased', 'erased-handle', { displayName: 'Erased' });
    await gateway.publishLegacyProfileEvent('profile.created', erased, { eventId: 'created' });
    await expect
      .poll(() => gateway.app.profileByHandle(erased.handle), { timeout: 10_000 })
      .toEqual({ data: { profileByHandle: { profile: { id: 'erased' } } } });

    await gateway.publishLegacyProfileEvent(
      'profile.deleted',
      { id: 'erased', version: 2 },
      { eventId: 'deleted' }
    );
    await expect
      .poll(() => gateway.app.profileByHandle(erased.handle), { timeout: 10_000 })
      .toEqual({ data: { profileByHandle: null } });
  });

  it('sweeps expired tombstones when it starts', async () => {
    const client = gateway.searchClient();
    const index = gateway.search.options.profileIndex;
    const id = 'long-erased';
    await client.index({
      index,
      id,
      body: { id, version: 2, deletedAt: DEFAULT_TIMESTAMP },
      refresh: true,
    });
    const restarted = await gateway.startGateway();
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
