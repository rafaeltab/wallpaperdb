import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import { originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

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
  const store = openSearchDsl.live();
  beforeAll(() => store.connect(), openSearchDsl.setupTimeout);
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
  )('complete one Wallpaper with its newest facts in the order %s', async (id, order) => {
    for (const [, change] of order) await store.record(change(id));
    expect(await store.readWallpaperSource(id)).toMatchObject({
      userId: `owner-${id}`,
      uploadedAt: time,
      updatedAt: later,
      wpVer: 1,
      asset: { revision: '10', deliverable: true, snapshot: { limits: qualifiedDelivery.limits } },
      colorVer: 1,
      colorSnapshot: { original: { assetId: `asset-${id}` } },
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
  )('never complete a deleted Wallpaper in the order %s', async (id, order) => {
    for (const [, change] of order) await store.record(change(id));
    // The rest of what one owner knows can arrive once more, from a repeated run.
    for (const [, change] of pages) await store.record(change(id));
    const stored = await store.readWallpaperSource(id);
    if (stored !== undefined) {
      expect(stored).toEqual({ wallpaperId: id, deleted: true, deletedAt: expect.any(String) });
    }
    expect(await store.readWallpaper(id)).toBeNull();
  });
});
