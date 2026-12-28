import { afterAll, beforeAll, describe, it } from 'vitest';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

describe('Profile erasure through Gateway', serviceCompositionTests, () => {
  const gateway = gatewayDsl.withRealStack();
  beforeAll(() => gateway.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => gateway.destroy());

  it('stops serving a Profile after its deletion is published', async () => {
    const scope = gateway.scoped();
    await scope.publishProfile(buildProfile('erased', 'erased', { displayName: 'Erased' }), {
      eventId: 'created',
    });
    await scope.expectHandleResolvesTo('erased', { profileId: 'erased' });

    await scope.eraseProfile('erased', 2, { eventId: 'deleted' });
    await scope.expectHandleUnknown('erased');
  });

  it('sweeps expired tombstones when it starts', async () => {
    const { aliases } = gateway.scoped();
    const index = gateway.search.options.profileIndex;
    const id = aliases.profile('long-erased');
    await gateway.indexDocument(index, id, { id, version: 2, deletedAt: DEFAULT_TIMESTAMP });
    const restarted = await gateway.startGateway();
    try {
      await gateway.expectDocumentEventuallyAbsent(index, id);
    } finally {
      await restarted.close();
    }
  });
});
