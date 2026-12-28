import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import { originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

const time = '2026-01-01T00:00:00.000Z';
const later = '2026-02-01T00:00:00.000Z';
type Step = readonly [name: string, change: (id: string) => ProjectionChange];

function orders<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    orders([...values.slice(0, index), ...values.slice(index + 1)]).map((rest) => [value, ...rest])
  );
}
const named = (steps: readonly Step[]) =>
  orders(steps).map((order) => [order.map(([name]) => name).join('-'), order] as const);

/** What each owner's backfill read before the events below. */
const pages: readonly Step[] = [
  ['wallpaper', (id) => buildWallpaperPublished(id, { occurredAt: time })],
  ['asset', (id) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '9', originalOnlyDelivery)],
  ['colors', (id) => buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { occurredAt: time })],
];

describe('The three backfills of a Wallpaper', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  it.each(
    named([
      ...pages,
      [
        'newer-asset-event',
        (id) =>
          buildAssetCapabilitiesAnnounced(`asset-${id}`, '10', qualifiedDelivery, {
            occurredAt: later,
          }),
      ],
    ])
  )('complete one Wallpaper with its newest facts in the order %s', async (_name, order) => {
    const scope = store.scoped();
    const id = 'kept';
    for (const [, change] of order) await scope.record(change(id));
    expect(await scope.readWallpaperSource(id)).toMatchObject({
      userId: scope.aliases.profile(`owner-${id}`),
      uploadedAt: time,
      updatedAt: later,
      wpVer: 1,
      asset: { revision: '10', deliverable: true, snapshot: { limits: qualifiedDelivery.limits } },
      colorVer: 1,
      colorSnapshot: { original: { assetId: scope.aliases.asset(`asset-${id}`) } },
    });
  });

  it.each(
    [
      ['wallpaper-deletion', (id: string) => buildWallpaperDeleted(id)] as Step,
      [
        'asset-end',
        (id: string) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '10', 'terminal'),
      ] as Step,
    ].flatMap((end) => named([...pages, end]))
  )('never complete a deleted Wallpaper in the order %s', async (_name, order) => {
    const scope = store.scoped();
    const id = 'deleted';
    for (const [, change] of order) await scope.record(change(id));
    // The rest of what one owner knows can arrive once more, from a repeated run.
    for (const [, change] of pages) await scope.record(change(id));
    const stored = await scope.readWallpaperSource(id);
    if (stored !== undefined) {
      await scope.expectTombstonedWallpaper(id);
    }
    await scope.expectWallpaperAbsent(id);
  });
});
