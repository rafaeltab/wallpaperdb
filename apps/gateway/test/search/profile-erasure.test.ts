import { afterAll, beforeAll, describe, it } from 'vitest';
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
    await gateway.app.expectHandleEventuallyResolvesTo(erased.handle, {
      profile: { id: 'erased' },
    });

    await gateway.publishLegacyProfileEvent(
      'profile.deleted',
      { id: 'erased', version: 2 },
      { eventId: 'deleted' }
    );
    await gateway.app.expectHandleEventuallyUnknown(erased.handle);
  });

  it('sweeps expired tombstones when it starts', async () => {
    const index = gateway.search.options.profileIndex;
    const id = 'long-erased';
    await gateway.indexDocument(index, id, { id, version: 2, deletedAt: DEFAULT_TIMESTAMP });
    const restarted = await gateway.startGateway();
    try {
      await gateway.expectDocumentEventuallyAbsent(index, id);
    } finally {
      await restarted.close();
    }
  });
});
