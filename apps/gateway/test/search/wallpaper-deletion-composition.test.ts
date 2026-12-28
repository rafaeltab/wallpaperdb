import { afterAll, beforeAll, describe, it } from 'vitest';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

describe('Wallpaper deletion with real adapters', () => {
  const gateway = gatewayDsl.withRealStack();
  beforeAll(() => gateway.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => gateway.destroy());

  it(
    'removes a deleted wallpaper from GraphQL and keeps it out when its publication is redelivered',
    serviceCompositionTests,
    async () => {
      const scope = gateway.scoped();

      await scope.publishDeliverableWallpaper('deleted', { profileId: 'owner' });
      await scope.expectWallpaperVisible('deleted', { wallpaperId: 'deleted' });
      await scope.expectVisibleWallpapers(['deleted'], { profileId: 'owner' });

      await scope.deleteWallpaper('deleted');
      await scope.expectWallpaperAbsent('deleted');
      await scope.expectVisibleWallpapers([], { profileId: 'owner' });

      await scope.publishDeliverableWallpaper('deleted', {
        profileId: 'owner',
        eventId: 'redelivered',
      });
      await scope.expectWallpaperAbsent('deleted');
      await scope.publishDeliverableWallpaper('kept', { profileId: 'owner' });
      await scope.expectVisibleWallpapers(['kept'], { profileId: 'owner' });
    }
  );
});
