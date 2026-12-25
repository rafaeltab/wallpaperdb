import { Effect } from 'effect';
import type { Catalog, Variant, Wallpaper } from '../../src/capabilities/delivery/index.js';

/** Delivery catalog that keeps remembered geometry across every composition it is provided to. */
export function controlledDeliveryCatalog(
  originals: readonly Wallpaper[],
  renditions: ReadonlyArray<Variant & { readonly wallpaperId: string }> = []
) {
  const wallpapers = new Map(originals.map((wallpaper) => [wallpaper.id, wallpaper]));
  const variants = new Map(renditions.map((variant) => [variant.id, variant]));
  const port: Catalog = {
    findWallpaper: (id) => Effect.sync(() => wallpapers.get(id) ?? null),
    findSmallestVariant: (id, minWidth, minHeight) =>
      Effect.sync(
        () =>
          [...variants.values()]
            .filter((v) => v.wallpaperId === id && v.width >= minWidth && v.height >= minHeight)
            .sort((a, b) => a.width * a.height - b.width * b.height)[0] ?? null
      ),
    rememberGeometry: (target, inspectedGeometry) =>
      Effect.sync(() => {
        const names = (entry?: Wallpaper | Variant) =>
          entry?.storageBucket === target.storageBucket && entry.storageKey === target.storageKey;
        const wallpaper = wallpapers.get(target.id);
        const variant = variants.get(target.id);
        if (target.source === 'original' && wallpaper && names(wallpaper))
          wallpapers.set(target.id, { ...wallpaper, inspectedGeometry });
        if (target.source === 'variant' && variant && names(variant))
          variants.set(target.id, { ...variant, inspectedGeometry });
      }),
    findCurrentPicture: () => Effect.succeed(null),
  };
  return { port, removeWallpaper: (id: string) => wallpapers.delete(id) };
}
