import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

describe('Profile erasure through Gateway', serviceCompositionTests, () => {
  const gateway = gatewayDsl.withRealStack();
  beforeAll(() => gateway.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => gateway.destroy());

  it('stops serving a Profile after its deletion is published', async () => {
    const erased = buildProfile('erased', 'erased-handle', { displayName: 'Erased' });
    await gateway.publishLegacyProfileEvent('profile.created', erased, { eventId: 'created' });
    await expect
      .poll(() => gateway.app.getProfileByHandle(erased.handle), { timeout: 10_000 })
      .toMatchObject({ profile: { id: 'erased' } });

    await gateway.publishLegacyProfileEvent(
      'profile.deleted',
      { id: 'erased', version: 2 },
      { eventId: 'deleted' }
    );
    await expect
      .poll(() => gateway.app.getProfileByHandle(erased.handle), { timeout: 10_000 })
      .toBeNull();
  });

  it('sweeps expired tombstones when it starts', async () => {
    const index = gateway.search.options.profileIndex;
    const id = 'long-erased';
    await gateway.indexDocument(index, id, { id, version: 2, deletedAt: DEFAULT_TIMESTAMP });
    const restarted = await gateway.startGateway();
    try {
      await expect.poll(() => gateway.documentExists(index, id), { timeout: 10_000 }).toBe(false);
    } finally {
      await restarted.close();
    }
  });
});
