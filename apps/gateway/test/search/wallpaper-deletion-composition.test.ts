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
      const contributor = 'user_gateway_deletion';

      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_deleted',
        profileId: contributor,
      });
      await gateway.app.expectWallpaperEventuallyVisible('wlpr_deleted', {
        wallpaperId: 'wlpr_deleted',
      });
      await gateway.app.expectEventuallyVisibleWallpapers(['wlpr_deleted'], {
        profileId: contributor,
      });

      await gateway.deleteWallpaper({ wallpaperId: 'wlpr_deleted', version: 2 });
      await gateway.app.expectWallpaperEventuallyAbsent('wlpr_deleted');
      await gateway.app.expectEventuallyVisibleWallpapers([], { profileId: contributor });

      // Publications are handled in order, so the last one shows that the redelivery was handled too.
      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_deleted',
        profileId: contributor,
        eventId: 'evt_redelivered',
      });
      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_kept',
        profileId: contributor,
      });
      await gateway.app.expectEventuallyVisibleWallpapers(['wlpr_kept'], {
        profileId: contributor,
      });
      await gateway.app.expectWallpaperEventuallyAbsent('wlpr_deleted');
    }
  );
});
