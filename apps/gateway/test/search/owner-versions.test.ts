import { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import { announced, originalOnly, published, qualified } from '../helpers/capabilities.js';
import prototype from '../helpers/color-reference.js';
import { measuredAsset } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

const time = '2026-01-01T00:00:00.000Z';

describe('Versions of the owners of a Wallpaper', drivenAdapterIntegrationTests, () => {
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
  const read = (id: string) => Effect.runPromise(fixture.adapter.read.wallpaper(id));
  const publication = (id: string, version: number, profileId = `owner-${version}`) => ({
    ...published(id, time, version),
    profileId,
  });
  const colors = (id: string, revision: number, name = revision === 1 ? 'red' : 'dark-red') =>
    measuredAsset(`asset-${id}`, `source-${id}`, time, name, revision);
  const delivery = (id: string, revision: string, facts = originalOnly) =>
    announced(`asset-${id}`, revision, facts);
  /** Reads every index by ID, because no query returns the colors or the versions. */
  async function stored(index: string, id: string) {
    const { body } = await client.mget({ index, body: { ids: [id] } });
    return (body.docs[0] as { _source?: Record<string, unknown> })._source;
  }
  const document = (id: string) => stored(search.options.wallpaperIndex, id);
  async function colorRecords(id: string) {
    await client.indices.refresh({ index: search.options.assetColorsIndex });
    const { body } = await client.count({
      index: search.options.assetColorsIndex,
      body: { query: { term: { assetId: `asset-${id}` } } },
    });
    return body.count;
  }
  /** Each owner's facts, first in an older and then in a newer version. */
  const history = (id: string) => ({
    older: [publication(id, 1), delivery(id, '9'), colors(id, 1)],
    newer: [publication(id, 2), delivery(id, '10', qualified), colors(id, 2)],
  });
  const newest = (id: string) => ({
    wallpaperId: id,
    userId: 'owner-2',
    wpVer: 2,
    asset: { assetId: `asset-${id}`, revision: '10', deliverable: true },
    colorVer: 2,
    colorSnapshot: { descriptor: colors(id, 2).descriptor },
  });

  it.each<[string, (id: string) => ProjectionChange[]]>([
    ['older-first', (id) => [...history(id).older, ...history(id).newer]],
    ['newer-first', (id) => [...history(id).newer, ...history(id).older]],
    ['reversed', (id) => [...history(id).older, ...history(id).newer].reverse()],
    [
      'one-owner-ahead',
      (id) => {
        const { older, newer } = history(id);
        return [newer[2], older[1], older[0], newer[1], older[2], newer[0]];
      },
    ],
  ])('keeps the newest facts of every owner when they arrive %s', async (id, arrivals) => {
    for (const change of arrivals(id)) await record(change);
    expect(await document(id)).toMatchObject(newest(id));
    expect(await read(id)).toMatchObject({
      profileId: 'owner-2',
      asset: { capabilities: [{ kind: 'qualified' }, { kind: 'original-only' }] },
    });
  });

  it('keeps the newest facts of every owner when all arrive together', async () => {
    const id = 'together';
    const { older, newer } = history(id);
    await Promise.all(older.map(record));
    await Promise.all([...newer, ...older].map(record));
    expect(await document(id)).toMatchObject(newest(id));
  });

  it('replaces only the facts of the owner that has a newer version', async () => {
    const id = 'own-slice';
    for (const change of history(id).older) await record(change);
    const before = await document(id);
    expect(await record(colors(id, 7))).toEqual({ _tag: 'Completed' });
    expect(await document(id)).toEqual({
      ...before,
      colorVer: 7,
      colorOrder: expect.any(String),
      colorSnapshot: expect.objectContaining({ descriptor: colors(id, 7).descriptor }),
    });
    const measured = await document(id);
    expect(await record(publication(id, 2))).toEqual({ _tag: 'Completed' });
    expect(await document(id)).toEqual({ ...measured, userId: 'owner-2', wpVer: 2 });
  });

  it('ranks a Wallpaper by its newest colors', async () => {
    const [changed, steady] = ['ranked-changed', 'ranked-steady'];
    for (const id of [changed, steady]) {
      await record(publication(id, 1, 'ranked-owner'));
      await record(delivery(id, '1'));
      await record(colors(id, 1, 'red'));
    }
    const [red, darkRed] = ['red', 'dark-red'].map(
      (name) => prototype.cases.find((value) => value.name === name)?.utilities ?? {}
    );
    const key = Object.keys(red).find((name) => red[name] > darkRed[name] && darkRed[name] > 0);
    if (!key) throw new Error('Expected a utility that ranks red first');
    const ranked = async () => {
      const { entries } = await Effect.runPromise(
        fixture.adapter.read.search({
          size: 10,
          sortOrder: 'desc',
          profileId: 'ranked-owner',
          color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
        })
      );
      return entries.map(({ wallpaper }) => wallpaper.wallpaperId);
    };
    expect(await ranked()).toEqual([changed, steady]);
    await record(colors(changed, 2, 'dark-red'));
    expect(await ranked()).toEqual([steady, changed]);
  });

  it('completes an interrupted join with the newest colors when older ones are redelivered', async () => {
    const id = 'interrupted';
    for (const change of history(id).older) await record(change);
    const before = await document(id);
    await record(colors(id, 2));
    await client.index({
      index: search.options.wallpaperIndex,
      id,
      body: before ?? {},
      refresh: true,
    });
    expect(await record(colors(id, 1))).toEqual({ _tag: 'Completed' });
    expect(await document(id)).toMatchObject({
      colorVer: 2,
      colorSnapshot: newest(id).colorSnapshot,
    });
  });

  it('ignores other facts under a version that is already stored', async () => {
    const id = 'equal';
    for (const change of history(id).newer) await record(change);
    const before = await document(id);
    for (const change of [
      publication(id, 2, 'someone-else'),
      delivery(id, '10', originalOnly),
      colors(id, 2, 'red'),
    ])
      expect(await record(change)).toEqual({ _tag: 'Ignored' });
    expect(await document(id)).toEqual(before);
  });

  it('counts facts stored before their owners had versions as the first version', async () => {
    const id = 'unversioned';
    for (const change of history(id).older) await record(change);
    const { wpVer, colorVer, ...unversioned } = (await document(id)) ?? {};
    expect([wpVer, colorVer]).toEqual([1, 1]);
    await client.index({
      index: search.options.wallpaperIndex,
      id,
      body: unversioned,
      refresh: true,
    });
    await client.indices.refresh({ index: search.options.assetColorsIndex });
    const { body } = await client.updateByQuery({
      index: search.options.assetColorsIndex,
      body: {
        query: { term: { assetId: `asset-${id}` } },
        script: { source: 'ctx._source.measured.remove("revision")' },
      },
      refresh: true,
    });
    expect(body.updated).toBe(1);
    for (const change of [publication(id, 1, 'someone-else'), colors(id, 1, 'dark-red')])
      expect(await record(change)).toEqual({ _tag: 'Ignored' });
    expect(await document(id)).toEqual(unversioned);
    for (const change of history(id).newer)
      expect(await record(change)).toEqual({ _tag: 'Completed' });
    expect(await document(id)).toMatchObject(newest(id));
  });

  it.each<[string, (id: string) => ProjectionChange]>([
    [
      'deleted-wallpaper',
      (id) => ({
        _tag: 'WallpaperDeleted',
        wallpaperId: id,
        assetId: `asset-${id}`,
        occurrence: {
          source: 'https://wallpaperdb/wallpaper',
          id: `deleted-${id}`,
          occurredAt: time,
        },
      }),
    ],
    ['ended-asset', (id) => announced(`asset-${id}`, '11', 'terminal')],
    ['ended-asset-at-the-same-revision', (id) => announced(`asset-${id}`, '9', 'terminal')],
    ['ended-asset-at-an-older-revision', (id) => announced(`asset-${id}`, '8', 'terminal')],
  ])('leaves and restores nothing after a %s, whatever its version', async (id, end) => {
    for (const change of history(id).older) await record(change);
    await record(end(id));
    expect(await colorRecords(id)).toBe(0);
    const remains = { wallpaperId: id, deleted: true, deletedAt: expect.any(String) };
    expect(await document(id)).toEqual(remains);
    const late = [
      ...history(id).older,
      ...history(id).newer,
      publication(id, 100),
      delivery(id, '100'),
      colors(id, 100),
    ];
    for (const change of late) await record(change);
    expect(await document(id)).toEqual(remains);
    // The sweep removes the tombstone after 14 days.
    await client.delete({ index: search.options.wallpaperIndex, id, refresh: true });
    for (const change of late) await record(change);
    expect(await document(id)).toBeUndefined();
    expect(await colorRecords(id)).toBe(0);
    expect(await read(id)).toBeNull();
  });
});
