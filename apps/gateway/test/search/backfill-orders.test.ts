import { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import { announced, deleted, originalOnly, published, qualified } from '../helpers/capabilities.js';
import { measuredAsset } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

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
  ['wallpaper', (id) => published(id, time)],
  ['asset', (id) => announced(`asset-${id}`, '9', originalOnly)],
  ['colors', (id) => measuredAsset(`asset-${id}`, `source-${id}`, time)],
];

describe('The three backfills of a Wallpaper', drivenAdapterIntegrationTests, () => {
  const search = createSearchFixture();
  let fixture: Awaited<ReturnType<typeof acquireSearchFixture>>;
  let client: Client;
  beforeAll(async () => {
    await search.connect();
    fixture = await acquireSearchFixture(search.options);
    client = new Client({ node: search.options.url });
  }, searchSetupTimeout);
  afterAll(async () => {
    await client?.close();
    await fixture?.dispose();
    await search.destroy();
  });

  const record = (change: ProjectionChange) => Effect.runPromise(fixture.project.record(change));
  /** Reads the index by ID, because no query returns the colors or a tombstone. */
  async function document(id: string) {
    const { body } = await client.mget({
      index: search.options.wallpaperIndex,
      body: { ids: [id] },
    });
    return (body.docs[0] as { _source?: Record<string, unknown> })._source;
  }

  it.each(
    named([
      ...pages,
      ['newer-asset-event', (id) => announced(`asset-${id}`, '10', qualified, later)],
    ])
  )('complete one Wallpaper with its newest facts in the order %s', async (id, order) => {
    for (const [, change] of order) await record(change(id));
    expect(await document(id)).toMatchObject({
      userId: `owner-${id}`,
      uploadedAt: time,
      updatedAt: later,
      wpVer: 1,
      asset: { revision: '10', deliverable: true, snapshot: { limits: qualified.limits } },
      colorVer: 1,
      colorSnapshot: { original: { assetId: `asset-${id}` } },
    });
  });

  it.each(
    [
      ['wallpaper-deletion', deleted] as Step,
      ['asset-end', (id) => announced(`asset-${id}`, '10', 'terminal')] as Step,
    ].flatMap((end) => named([...pages, end]))
  )('never complete a deleted Wallpaper in the order %s', async (id, order) => {
    for (const [, change] of order) await record(change(id));
    // The rest of what one owner knows can arrive once more, from a repeated run.
    for (const [, change] of pages) await record(change(id));
    const stored = await document(id);
    if (stored !== undefined)
      expect(stored).toEqual({ wallpaperId: id, deleted: true, deletedAt: expect.any(String) });
    expect(await Effect.runPromise(fixture.adapter.read.wallpaper(id))).toBeNull();
  });
});
