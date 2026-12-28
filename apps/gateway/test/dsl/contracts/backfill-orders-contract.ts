import { afterAll, beforeAll, expect, it } from 'vitest';
import type { CatalogueDomainDsl } from '../catalogue-dsl.js';
import {
  type BackfillOrders,
  backfillPages,
  everyBackfillOrder,
  newerEventAt,
  pagesReadAt,
} from '../domain/arrival-orders.js';
import { qualifiedDelivery } from '../domain/assets.js';
import { gatewayDsl } from '../index.js';
import type { LiveOpenSearchDsl } from '../opensearch-dsl.js';

/** Which facts the production adapter stores, whatever the order they arrive in. */
export function storedBackfillOrdersContract(store: LiveOpenSearchDsl, orders: BackfillOrders) {
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  it.each(orders.completing)(
    'complete one Wallpaper with its newest facts in the order %s',
    async (_name, order) => {
      const scope = store.scoped();
      const id = 'kept';
      for (const [, change] of order) await scope.record(change(id));
      expect(await scope.readWallpaperSource(id)).toMatchObject({
        userId: scope.aliases.profile(`owner-${id}`),
        uploadedAt: pagesReadAt,
        updatedAt: newerEventAt,
        wpVer: 1,
        asset: {
          revision: '10',
          deliverable: true,
          snapshot: { limits: qualifiedDelivery.limits },
        },
        colorVer: 1,
        colorSnapshot: { original: { assetId: scope.aliases.asset(`asset-${id}`) } },
      });
    }
  );

  it.each(orders.ending)(
    'never complete a deleted Wallpaper in the order %s',
    async (_name, order) => {
      const scope = store.scoped();
      const id = 'deleted';
      for (const [, change] of order) await scope.record(change(id));
      // The rest of what one owner knows can arrive once more, from a repeated run.
      for (const [, change] of backfillPages) await scope.record(change(id));
      const stored = await scope.readWallpaperSource(id);
      if (stored !== undefined) {
        await scope.expectTombstonedWallpaper(id);
      }
      await scope.expectWallpaperAbsent(id);
    }
  );
}

/** What visitors find in the Catalogue, whatever the order the facts arrive in. */
export function catalogueBackfillOrdersContract(acquire: () => Promise<CatalogueDomainDsl>) {
  const byColor = (id: string) => ({
    profileId: `owner-${id}`,
    color: { targets: [{ color: '#ff0000' }] },
  });

  it.each(everyBackfillOrder.completing)(
    'complete one Wallpaper with its newest facts in the order %s',
    async (_name, order) => {
      const catalogue = await acquire();
      const id = 'kept';
      for (const [, change] of order) await catalogue.record(change(id));
      await catalogue.expectWallpaperVisible(id, {
        profileId: `owner-${id}`,
        uploadedAt: pagesReadAt,
        updatedAt: newerEventAt,
        asset: { capabilities: [{ kind: 'qualified' }, { kind: 'original-only' }] },
      });
      await catalogue.expectVisibleWallpapers([id], byColor(id));
    }
  );

  it.each(everyBackfillOrder.ending)(
    'never complete a deleted Wallpaper in the order %s',
    async (_name, order) => {
      const catalogue = await acquire();
      const id = 'deleted';
      for (const [, change] of [...order, ...backfillPages]) await catalogue.record(change(id));
      await catalogue.expectWallpaperAbsent(id);
      await catalogue.expectVisibleWallpapers([], byColor(id));
    }
  );
}
