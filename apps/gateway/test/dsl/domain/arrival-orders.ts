import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { originalOnlyDelivery, qualifiedDelivery } from './assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from './events.js';

type Arrival = readonly [name: string, change: (id: string) => ProjectionChange];
type NamedOrder = readonly [name: string, order: readonly Arrival[]];

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    permutations([...values.slice(0, index), ...values.slice(index + 1)]).map((rest) => [
      value,
      ...rest,
    ])
  );
}

const named = (orders: readonly Arrival[][]) =>
  orders.map((order): NamedOrder => [order.map(([name]) => name).join('-'), order]);

const everyOrder = (arrivals: readonly Arrival[]) => named(permutations(arrivals));

/** The fewest orders in which each fact arrives once in every position. */
const everyPosition = (arrivals: readonly Arrival[]) =>
  named(arrivals.map((_, start) => [...arrivals.slice(start), ...arrivals.slice(0, start)]));

export const pagesReadAt = '2026-01-01T00:00:00.000Z';
export const newerEventAt = '2026-02-01T00:00:00.000Z';

/** What each owner's backfill read before the events below. */
export const backfillPages: readonly Arrival[] = [
  ['wallpaper', (id) => buildWallpaperPublished(id, { occurredAt: pagesReadAt })],
  ['asset', (id) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '9', originalOnlyDelivery)],
  [
    'colors',
    (id) => buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { occurredAt: pagesReadAt }),
  ],
];

const newerAssetEvent: Arrival = [
  'newer-asset-event',
  (id) =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, '10', qualifiedDelivery, {
      occurredAt: newerEventAt,
    }),
];
const ends: readonly Arrival[] = [
  ['wallpaper-deletion', (id) => buildWallpaperDeleted(id)],
  ['asset-end', (id) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '10', 'terminal')],
];

export interface BackfillOrders {
  readonly completing: readonly NamedOrder[];
  readonly ending: readonly NamedOrder[];
}

const arranged = (
  arrange: (arrivals: readonly Arrival[]) => readonly NamedOrder[]
): BackfillOrders => ({
  completing: arrange([...backfillPages, newerAssetEvent]),
  ending: ends.flatMap((end) => arrange([...backfillPages, end])),
});

export const everyBackfillOrder = arranged(everyOrder);
export const everyBackfillPosition = arranged(everyPosition);
