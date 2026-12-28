import { it } from 'vitest';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../domain/events.js';
import type { AliasedOpenSearchDsl, LiveOpenSearchDsl } from '../opensearch-dsl.js';

export const time = '2026-01-01T00:00:00.000Z';
export const later = '2026-02-01T00:00:00.000Z';

export const reference = (id: string) => buildWallpaperPublished(id);
export const deleted = (id: string) => buildWallpaperDeleted(id);
export const colors = (id: string, name = 'red', occurredAt = time, sourceId = `source-${id}`) =>
  buildAssetColorsMeasured(`asset-${id}`, sourceId, { occurredAt, name });
export const terminal = (id: string) =>
  buildAssetCapabilitiesAnnounced(`asset-${id}`, '9', 'terminal');
export const snapshot = ({ aliases }: AliasedOpenSearchDsl, id: string, name = 'red') => ({
  colorReady: 'linked-3-linear-10-v1',
  colorSnapshot: {
    descriptor: colors(id, name).descriptor,
    provenance: colors(id, name).provenance,
    original: {
      owner: 'asset',
      assetId: aliases.asset(`asset-${id}`),
      sourceId: aliases.source(`source-${id}`),
    },
  },
});

/**
 * A deletion finds color records by query, but they are written without a refresh. The records
 * arrive before their publication, because joining them takes long enough for the server to refresh
 * by itself.
 */
export function removesUnsearchableColorsContract(store: LiveOpenSearchDsl) {
  it('removes color records that no search could find yet when their Wallpaper is deleted', async () => {
    const scope = store.scoped();
    const wallpapers = Array.from({ length: 10 }, (_, index) => `unsearchable-${index}`);
    for (const id of wallpapers) {
      await scope.record(colors(id));
      await scope.expectRecordedCompleted(deleted(id));
    }
    for (const id of wallpapers) await scope.expectColorRecordCount(`asset-${id}`, 0);
  });
}
