import type { ListedWallpaper } from '@/lib/graphql/types';
import { MuuriGrid, WallpaperGridSkeleton, wallpapersToGridItems } from './grid';

interface WallpaperGridProps {
  wallpapers: ListedWallpaper[];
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
  if (isLoading) return <WallpaperGridSkeleton />;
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
