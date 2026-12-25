import { randomUUID } from 'node:crypto';

const envelope = (type: string) => ({
  specversion: '1.0',
  id: randomUUID(),
  source: `https://wallpaperdb/${type.split('.')[0]}`,
  type,
  time: '2026-12-24T10:00:00.000Z',
  datacontenttype: 'application/json',
});
/** Wallpaper's announcement that it deleted the published Wallpaper of this Asset. */
export const wallpaperDeleted = (assetId: string) => ({
  ...envelope('wallpaper.deleted'),
  data: { wallpaperId: `wallpaper-of-${assetId}`, assetId, version: 2 },
});
/** Asset's announcement of what it can deliver, which a terminal one ends. */
export const assetCapabilities = (assetId: string, terminal: boolean) => ({
  ...envelope('asset.capabilities'),
  data: {
    assetId,
    revision: '2',
    terminal,
    nativeCoverage: [],
    limits: [],
    capabilities: [],
  },
});
