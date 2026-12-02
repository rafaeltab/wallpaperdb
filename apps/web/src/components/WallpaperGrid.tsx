import { wallpaperGridPartsDependencies } from '#src/components/grid/index.js';
import type { Wallpaper } from '#src/lib/graphql/types.js';
import { MuuriGrid, wallpapersToGridItems } from './grid/index.js';

interface WallpaperGridProps {
  wallpapers: Wallpaper[];
  /** Whether the initial results are being loaded */
  isLoading?: boolean;
  /** Whether more items are being loaded */
  isLoadingMore?: boolean;
}

export function WallpaperGrid({
  wallpapers,
  isLoading = false,
  isLoadingMore = false,
}: WallpaperGridProps) {
  if (isLoading) return <wallpaperGridPartsDependencies.WallpaperGridSkeleton />;
  const items = wallpapersToGridItems(wallpapers);

  return (
    <>
      <MuuriGrid
        items={items}
        baseSize={375}
        gap={16}
        onItemClick={(item) => {
          if (!item.isSkeleton) {
            console.log('Clicked:', item.id);
          }
        }}
      />
      {isLoadingMore && (
        <output className="block py-6 text-center text-sm text-muted-foreground">
          Loading more wallpapers…
        </output>
      )}
    </>
  );
}

export const wallpaperGridDependencies = { WallpaperGrid };
