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
      const ids = gateway.aliases();
      const contributor = ids.profile('owner');
      const deleted = ids.wallpaper('deleted');
      const kept = ids.wallpaper('kept');

      await gateway.publishDeliverableWallpaper({
        wallpaperId: deleted,
        profileId: contributor,
      });
      await gateway.app.expectWallpaperEventuallyVisible(deleted, {
        wallpaperId: deleted,
      });
      await gateway.app.expectEventuallyVisibleWallpapers([deleted], {
        profileId: contributor,
      });

      await gateway.deleteWallpaper({ wallpaperId: deleted, version: 2 });
      await gateway.app.expectWallpaperEventuallyAbsent(deleted);
      await gateway.app.expectEventuallyVisibleWallpapers([], { profileId: contributor });

      // Publications are handled in order, so the last one shows that the redelivery was handled too.
      await gateway.publishDeliverableWallpaper({
        wallpaperId: deleted,
        profileId: contributor,
        eventId: ids.event('redelivered'),
      });
      await gateway.publishDeliverableWallpaper({
        wallpaperId: kept,
        profileId: contributor,
      });
      await gateway.app.expectEventuallyVisibleWallpapers([kept], {
        profileId: contributor,
      });
      await gateway.app.expectWallpaperEventuallyAbsent(deleted);
    }
  );
});
