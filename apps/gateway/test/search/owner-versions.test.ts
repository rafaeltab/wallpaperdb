import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import { originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import prototype from '../dsl/domain/color-reference.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('Versions of the owners of a Wallpaper', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const publication = (id: string, version: number, profileId = `owner-${version}`) =>
    buildWallpaperPublished(id, { version, profileId });
  const colors = (id: string, revision: number, name = revision === 1 ? 'red' : 'dark-red') =>
    buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { name, revision });
  const delivery = (id: string, revision: string, facts = originalOnlyDelivery) =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, revision, facts);
  /** Each owner's facts, first in an older and then in a newer version. */
  const history = (id: string) => ({
    older: [publication(id, 1), delivery(id, '9'), colors(id, 1)],
    newer: [publication(id, 2), delivery(id, '10', qualifiedDelivery), colors(id, 2)],
  });
  const newest = ({ aliases }: AliasedOpenSearchDsl, id: string) => ({
    wallpaperId: aliases.wallpaper(id),
    userId: aliases.profile('owner-2'),
    wpVer: 2,
    asset: { assetId: aliases.asset(`asset-${id}`), revision: '10', deliverable: true },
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
  ])('keeps the newest facts of every owner when they arrive %s', async (_order, arrivals) => {
    const scope = store.scoped();
    const id = 'kept';
    await scope.recordAll(arrivals(id));
    expect(await scope.readWallpaperSource(id)).toMatchObject(newest(scope, id));
    await scope.expectWallpaperVisible(id, {
      profileId: 'owner-2',
      asset: { capabilities: [{ kind: 'qualified' }, { kind: 'original-only' }] },
    });
  });

  it('keeps the newest facts of every owner when all arrive together', async () => {
    const scope = store.scoped();
    const id = 'together';
    const { older, newer } = history(id);
    await Promise.all(older.map((change) => scope.record(change)));
    await Promise.all([...newer, ...older].map((change) => scope.record(change)));
    expect(await scope.readWallpaperSource(id)).toMatchObject(newest(scope, id));
  });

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

  it('ranks a Wallpaper by its newest colors', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const [changed, steady] = ['changed', 'steady'];
    for (const id of [changed, steady]) {
      await scope.recordAll([publication(id, 1, owner), delivery(id, '1'), colors(id, 1, 'red')]);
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

    await scope.expectRankedWallpapers([changed, steady], colorQuery);
    await scope.record(colors(changed, 2, 'dark-red'));
    await scope.expectRankedWallpapers([steady, changed], colorQuery);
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

  it('counts facts stored before their owners had versions as the first version', async () => {
    const scope = store.scoped();
    const id = 'unversioned';
    await scope.recordAll(history(id).older);
    const { wpVer, colorVer, ...unversioned } = (await scope.readWallpaperSource(id)) ?? {};
    expect([wpVer, colorVer]).toEqual([1, 1]);
    await scope.indexWallpaperDocument(id, unversioned);
    expect(await store.removeAssetColorRevision(scope.aliases.asset(`asset-${id}`))).toBe(1);

    for (const change of [publication(id, 1, 'someone-else'), colors(id, 1, 'dark-red')]) {
      await scope.expectRecordedIgnored(change);
    }
    expect(await scope.readWallpaperSource(id)).toEqual(unversioned);

    for (const change of history(id).newer) {
      await scope.expectRecordedCompleted(change);
    }
    expect(await scope.readWallpaperSource(id)).toMatchObject(newest(scope, id));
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
    const scope = store.scoped();
    const id = 'ended';
    await scope.recordAll([...history(id).older, end(id)]);
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    await scope.expectTombstonedWallpaper(id);

    const late = [
      ...history(id).older,
      ...history(id).newer,
      publication(id, 100),
      delivery(id, '100'),
      colors(id, 100),
    ];
    await scope.recordAll(late);
    await scope.expectTombstonedWallpaper(id);

    // The sweep removes the tombstone after 14 days.
    await scope.deleteWallpaperDocument(id);
    await scope.recordAll(late);
    await scope.expectWallpaperSourceAbsent(id);
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    await scope.expectWallpaperAbsent(id);
  });
});
