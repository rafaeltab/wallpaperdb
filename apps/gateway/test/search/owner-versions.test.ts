import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import type { AliasScope } from '../dsl/domain/aliases.js';
import { originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import prototype from '../dsl/domain/color-reference.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('Versions of the owners of a Wallpaper', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const publication = (
    ids: AliasScope,
    id: string,
    version: number,
    profileId = ids.profile(`owner-${version}`)
  ) => buildWallpaperPublished(id, { version, profileId });
  const colors = (id: string, revision: number, name = revision === 1 ? 'red' : 'dark-red') =>
    buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { name, revision });
  const delivery = (id: string, revision: string, facts = originalOnlyDelivery) =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, revision, facts);
  /** Each owner's facts, first in an older and then in a newer version. */
  const history = (ids: AliasScope, id: string) => ({
    older: [publication(ids, id, 1), delivery(id, '9'), colors(id, 1)],
    newer: [publication(ids, id, 2), delivery(id, '10', qualifiedDelivery), colors(id, 2)],
  });
  const newest = (ids: AliasScope, id: string) => ({
    wallpaperId: id,
    userId: ids.profile('owner-2'),
    wpVer: 2,
    asset: { assetId: `asset-${id}`, revision: '10', deliverable: true },
    colorVer: 2,
    colorSnapshot: { descriptor: colors(id, 2).descriptor },
  });

  it.each<[string, (ids: AliasScope, id: string) => ProjectionChange[]]>([
    ['older-first', (ids, id) => [...history(ids, id).older, ...history(ids, id).newer]],
    ['newer-first', (ids, id) => [...history(ids, id).newer, ...history(ids, id).older]],
    ['reversed', (ids, id) => [...history(ids, id).older, ...history(ids, id).newer].reverse()],
    [
      'one-owner-ahead',
      (ids, id) => {
        const { older, newer } = history(ids, id);
        return [newer[2], older[1], older[0], newer[1], older[2], newer[0]];
      },
    ],
  ])('keeps the newest facts of every owner when they arrive %s', async (_order, arrivals) => {
    const ids = store.aliases();
    const id = ids.wallpaper('kept');
    await store.recordAll(arrivals(ids, id));
    expect(await store.readWallpaperSource(id)).toMatchObject(newest(ids, id));
    await store.expectWallpaperVisible(id, {
      profileId: ids.profile('owner-2'),
      asset: { capabilities: [{ kind: 'qualified' }, { kind: 'original-only' }] },
    });
  });

  it('keeps the newest facts of every owner when all arrive together', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('together');
    const { older, newer } = history(ids, id);
    await Promise.all(older.map((change) => store.record(change)));
    await Promise.all([...newer, ...older].map((change) => store.record(change)));
    expect(await store.readWallpaperSource(id)).toMatchObject(newest(ids, id));
  });

  it('replaces only the facts of the owner that has a newer version', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('own-slice');
    await store.recordAll(history(ids, id).older);
    const before = await store.readWallpaperSource(id);

    await store.expectRecordedCompleted(colors(id, 7));
    expect(await store.readWallpaperSource(id)).toEqual({
      ...before,
      colorVer: 7,
      colorOrder: expect.any(String),
      colorSnapshot: expect.objectContaining({ descriptor: colors(id, 7).descriptor }),
    });

    const measured = await store.readWallpaperSource(id);
    await store.expectRecordedCompleted(publication(ids, id, 2));
    expect(await store.readWallpaperSource(id)).toEqual({
      ...measured,
      userId: ids.profile('owner-2'),
      wpVer: 2,
    });
  });

  it('ranks a Wallpaper by its newest colors', async () => {
    const ids = store.aliases();
    const owner = ids.profile('owner');
    const [changed, steady] = [ids.wallpaper('changed'), ids.wallpaper('steady')];
    for (const id of [changed, steady]) {
      await store.recordAll([
        publication(ids, id, 1, owner),
        delivery(id, '1'),
        colors(id, 1, 'red'),
      ]);
    }
    const [red, darkRed] = ['red', 'dark-red'].map(
      (name) => prototype.cases.find((value) => value.name === name)?.utilities ?? {}
    );
    const key = Object.keys(red).find((name) => red[name] > darkRed[name] && darkRed[name] > 0);
    if (!key) throw new Error('Expected a utility that ranks red first');

    const colorQuery = {
      profileId: owner,
      color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
    };

    await store.expectRankedWallpapers([changed, steady], colorQuery);
    await store.record(colors(changed, 2, 'dark-red'));
    await store.expectRankedWallpapers([steady, changed], colorQuery);
  });

  it('completes an interrupted join with the newest colors when older ones are redelivered', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('interrupted');
    await store.recordAll(history(ids, id).older);
    const before = await store.readWallpaperSource(id);
    await store.record(colors(id, 2));
    await store.indexDocument(store.options.wallpaperIndex, id, before ?? {});

    await store.expectRecordedCompleted(colors(id, 1));
    expect(await store.readWallpaperSource(id)).toMatchObject({
      colorVer: 2,
      colorSnapshot: newest(ids, id).colorSnapshot,
    });
  });

  it('ignores other facts under a version that is already stored', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('equal');
    await store.recordAll(history(ids, id).newer);
    const before = await store.readWallpaperSource(id);
    for (const change of [
      publication(ids, id, 2, ids.profile('someone-else')),
      delivery(id, '10', originalOnlyDelivery),
      colors(id, 2, 'red'),
    ]) {
      await store.expectRecordedIgnored(change);
    }
    expect(await store.readWallpaperSource(id)).toEqual(before);
  });

  it('counts facts stored before their owners had versions as the first version', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('unversioned');
    await store.recordAll(history(ids, id).older);
    const { wpVer, colorVer, ...unversioned } = (await store.readWallpaperSource(id)) ?? {};
    expect([wpVer, colorVer]).toEqual([1, 1]);
    await store.indexDocument(store.options.wallpaperIndex, id, unversioned);
    expect(await store.removeAssetColorRevision(`asset-${id}`)).toBe(1);

    for (const change of [
      publication(ids, id, 1, ids.profile('someone-else')),
      colors(id, 1, 'dark-red'),
    ]) {
      await store.expectRecordedIgnored(change);
    }
    expect(await store.readWallpaperSource(id)).toEqual(unversioned);

    for (const change of history(ids, id).newer) {
      await store.expectRecordedCompleted(change);
    }
    expect(await store.readWallpaperSource(id)).toMatchObject(newest(ids, id));
  });

  it.each<[string, (id: string) => ProjectionChange]>([
    ['deleted-wallpaper', (id) => buildWallpaperDeleted(id)],
    ['ended-asset', (id) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '11', 'terminal')],
    [
      'ended-asset-at-the-same-revision',
      (id) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '9', 'terminal'),
    ],
    [
      'ended-asset-at-an-older-revision',
      (id) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '8', 'terminal'),
    ],
  ])('leaves and restores nothing after a %s, whatever its version', async (_label, end) => {
    const ids = store.aliases();
    const id = ids.wallpaper('ended');
    await store.recordAll([...history(ids, id).older, end(id)]);
    await store.expectColorRecordCount(`asset-${id}`, 0);
    await store.expectTombstonedWallpaper(id);

    const late = [
      ...history(ids, id).older,
      ...history(ids, id).newer,
      publication(ids, id, 100),
      delivery(id, '100'),
      colors(id, 100),
    ];
    await store.recordAll(late);
    await store.expectTombstonedWallpaper(id);

    // The sweep removes the tombstone after 14 days.
    await store.deleteDocument(store.options.wallpaperIndex, id);
    await store.recordAll(late);
    await store.expectWallpaperSourceAbsent(id);
    await store.expectColorRecordCount(`asset-${id}`, 0);
    await store.expectWallpaperAbsent(id);
  });
});
