import { afterAll, beforeAll, describe, it } from 'vitest';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

describe('Profile erasure through Gateway', serviceCompositionTests, () => {
  const gateway = gatewayDsl.withRealStack();
  beforeAll(() => gateway.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => gateway.destroy());

  it('stops serving a Profile after its deletion is published', async () => {
    const ids = gateway.aliases();
    const erased = buildProfile(ids.profile('erased'), ids.handle('erased'), {
      displayName: 'Erased',
    });
    await gateway.publishLegacyProfileEvent('profile.created', erased, {
      eventId: ids.event('created'),
    });
    await gateway.app.expectHandleEventuallyResolvesTo(erased.handle, {
      profile: { id: erased.id },
    });

    await gateway.publishLegacyProfileEvent(
      'profile.deleted',
      { id: erased.id, version: 2 },
      { eventId: ids.event('deleted') }
    );
    await gateway.app.expectHandleEventuallyUnknown(erased.handle);
  });

  it('sweeps expired tombstones when it starts', async () => {
    const ids = gateway.aliases();
    const index = gateway.search.options.profileIndex;
    const id = ids.profile('long-erased');
    await gateway.indexDocument(index, id, { id, version: 2, deletedAt: DEFAULT_TIMESTAMP });
    const restarted = await gateway.startGateway();
    try {
      await gateway.expectDocumentEventuallyAbsent(index, id);
    } finally {
      await restarted.close();
    }
  });
});
