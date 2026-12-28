import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  colors,
  delivery,
  history,
  newest,
  ownerVersionsContract,
  publication,
} from './dsl/contracts/owner-versions-contract.js';
import { originalOnlyDelivery } from './dsl/domain/assets.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterIntegrationTests } from './tags.js';

describe(
  'Versions of the owners of a Wallpaper (controlled server)',
  drivenAdapterIntegrationTests,
  () => {
    const store = gatewayDsl.openSearch.controlled();
    beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
    afterAll(() => store.disconnect());

    ownerVersionsContract(store);

    it('replaces only the facts of the owner that has a newer version', async () => {
      const scope = store.scoped();
      const id = 'own-slice';
      await scope.recordAll(history(id).older);
      const before = await scope.readWallpaperSource(id);

      await scope.expectRecordedCompleted(colors(id, 7));
      expect(await scope.readWallpaperSource(id)).toEqual({
        ...before,
        colorVer: 7,
        colorOrder: expect.any(String),
        colorSnapshot: expect.objectContaining({ descriptor: colors(id, 7).descriptor }),
      });

      const measured = await scope.readWallpaperSource(id);
      await scope.expectRecordedCompleted(publication(id, 2));
      expect(await scope.readWallpaperSource(id)).toEqual({
        ...measured,
        userId: scope.aliases.profile('owner-2'),
        wpVer: 2,
      });
    });

    it('completes an interrupted join with the newest colors when older ones are redelivered', async () => {
      const scope = store.scoped();
      const id = 'interrupted';
      await scope.recordAll(history(id).older);
      const before = await scope.readWallpaperSource(id);
      await scope.record(colors(id, 2));
      await scope.indexWallpaperDocument(id, before ?? {});

      await scope.expectRecordedCompleted(colors(id, 1));
      expect(await scope.readWallpaperSource(id)).toMatchObject({
        colorVer: 2,
        colorSnapshot: newest(scope, id).colorSnapshot,
      });
    });

    it('ignores other facts under a version that is already stored', async () => {
      const scope = store.scoped();
      const id = 'equal';
      await scope.recordAll(history(id).newer);
      const before = await scope.readWallpaperSource(id);
      for (const change of [
        publication(id, 2, 'someone-else'),
        delivery(id, '10', originalOnlyDelivery),
        colors(id, 2, 'red'),
      ]) {
        await scope.expectRecordedIgnored(change);
      }
      expect(await scope.readWallpaperSource(id)).toEqual(before);
    });
  }
);
