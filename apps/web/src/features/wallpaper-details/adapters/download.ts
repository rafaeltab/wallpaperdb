import { downloadOriginal, downloadWallpaper } from '..';
import type { ListedWallpaper, WallpaperAsset } from '@/lib/graphql/types';

type StoredVariant = ListedWallpaper['variants'][number];

function save(payload: Blob, filename: string) {
  const url = URL.createObjectURL(payload);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
export function downloadAsset({ url }: Pick<WallpaperAsset, 'url'>): Promise<void> {
  return downloadOriginal<Blob>(url, {
    async fetchOriginal(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Failed to fetch original: ${response.status}`);
      return {
        payload: await response.blob(),
        disposition: response.headers.get('Content-Disposition'),
      };
    },
    save,
  });
}
export function downloadVariant(variant: StoredVariant): Promise<void> {
  return downloadWallpaper<Blob>(variant, {
    async openCache() {
      const cache = await caches.open('wallpaper-variants');
      return {
        async read(url) {
          const response = await cache.match(url);
          return response?.blob();
        },
        async write(url, payload) {
          await cache.put(url, new Response(payload.slice()));
        },
      };
    },
    async fetchPayload(url) {
      const response = await fetch(url);
      if (!response.ok)
        throw new Error(`Failed to fetch variant: ${response.status} ${response.statusText}`);
      return response.blob();
    },
    save,
  });
}
