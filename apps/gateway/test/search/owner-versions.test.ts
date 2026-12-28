import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  colors,
  delivery,
  history,
  newest,
  ownerVersionsContract,
  publication,
} from '../dsl/contracts/owner-versions-contract.js';
import prototype from '../dsl/domain/color-reference.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('Versions of the owners of a Wallpaper', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  ownerVersionsContract(store, {
    arrivals: ['one-owner-ahead'],
    ends: ['deleted-wallpaper', 'ended-asset'],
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
});
