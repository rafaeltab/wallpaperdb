import { expect, it } from 'vitest';
import { originalOnlyDelivery, qualifiedDelivery } from '../domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../domain/events.js';
import type { AliasedOpenSearchDsl, LiveOpenSearchDsl } from '../opensearch-dsl.js';

export const publication = (id: string, version: number, profileId = `owner-${version}`) =>
  buildWallpaperPublished(id, { version, profileId });
export const colors = (id: string, revision: number, name = revision === 1 ? 'red' : 'dark-red') =>
  buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { name, revision });
export const delivery = (id: string, revision: string, facts = originalOnlyDelivery) =>
  buildAssetCapabilitiesAnnounced(`asset-${id}`, revision, facts);
/** Each owner's facts, first in an older and then in a newer version. */
export const history = (id: string) => ({
  older: [publication(id, 1), delivery(id, '9'), colors(id, 1)],
  newer: [publication(id, 2), delivery(id, '10', qualifiedDelivery), colors(id, 2)],
});
export const newest = ({ aliases }: AliasedOpenSearchDsl, id: string) => ({
  wallpaperId: aliases.wallpaper(id),
  userId: aliases.profile('owner-2'),
  wpVer: 2,
  asset: { assetId: aliases.asset(`asset-${id}`), revision: '10', deliverable: true },
  colorVer: 2,
  colorSnapshot: { descriptor: colors(id, 2).descriptor },
});

const arrivals = {
  'older-first': (id: string) => [...history(id).older, ...history(id).newer],
  'newer-first': (id: string) => [...history(id).newer, ...history(id).older],
  reversed: (id: string) => [...history(id).older, ...history(id).newer].reverse(),
  'one-owner-ahead': (id: string) => {
    const { older, newer } = history(id);
    return [newer[2], older[1], older[0], newer[1], older[2], newer[0]];
  },
};
const ends = {
  'deleted-wallpaper': (id: string) => buildWallpaperDeleted(id),
  'ended-asset': (id: string) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '11', 'terminal'),
  'ended-asset-at-the-same-revision': (id: string) =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, '9', 'terminal'),
  'ended-asset-at-an-older-revision': (id: string) =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, '8', 'terminal'),
};
type Selected<Cases> = ReadonlyArray<keyof Cases>;
const select = <Cases extends object>(
  cases: Cases,
  names: Selected<Cases> = Object.keys(cases) as Array<keyof Cases>
) => names.map((name) => [name, cases[name]] as const);

/** Without a selection, every case runs. */
export function ownerVersionsContract(
  store: LiveOpenSearchDsl,
  selected: {
    readonly arrivals?: Selected<typeof arrivals>;
    readonly ends?: Selected<typeof ends>;
  } = {}
) {
  it.each(select(arrivals, selected.arrivals))(
    'keeps the newest facts of every owner when they arrive %s',
    async (_order, arriving) => {
      const scope = store.scoped();
      const id = 'kept';
      await scope.recordAll(arriving(id));
      expect(await scope.readWallpaperSource(id)).toMatchObject(newest(scope, id));
      await scope.expectWallpaperVisible(id, {
        profileId: 'owner-2',
        asset: { capabilities: [{ kind: 'qualified' }, { kind: 'original-only' }] },
      });
    }
  );

  it('keeps the newest facts of every owner when all arrive together', async () => {
    const scope = store.scoped();
    const id = 'together';
    const { older, newer } = history(id);
    await Promise.all(older.map((change) => scope.record(change)));
    await Promise.all([...newer, ...older].map((change) => scope.record(change)));
    expect(await scope.readWallpaperSource(id)).toMatchObject(newest(scope, id));
  });

  it.each(select(ends, selected.ends))(
    'leaves and restores nothing after a %s, whatever its version',
    async (_label, end) => {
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
    }
  );
}
