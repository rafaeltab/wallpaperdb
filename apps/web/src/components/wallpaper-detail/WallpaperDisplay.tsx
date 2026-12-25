import { Skeleton } from '@/components/ui/skeleton';
import { WallpaperImage, WallpaperImageNotice } from '@/components/wallpaper-image';
import { useWallpaperImage } from '@/features/wallpaper-delivery/adapters/react';
import type { WallpaperAsset } from '@/lib/graphql/types';

/** The page is at most as wide as this, in the pixels of a sharp 4K screen. */
const largestWidth = 3840;

/**
 * Displays a wallpaper at maximum size.
 */
export function WallpaperDisplay({ asset }: { asset: WallpaperAsset }) {
  const delivery = useWallpaperImage(asset, largestWidth);
  const { width, height, ready, trouble } = delivery;

  return (
    <div
      className="relative h-full w-full flex items-center justify-center"
      data-testid="wallpaper-container"
    >
      {!ready && !trouble && (
        <Skeleton className="absolute inset-0 w-full h-full" data-testid="wallpaper-skeleton" />
      )}
      <WallpaperImage
        delivery={delivery}
        alt={`Wallpaper ${width}×${height}`}
        sizes={`min(100vw, ${Math.ceil((100 * width) / height)}vh, ${width}px)`}
        className="max-h-full max-w-full object-contain"
      />
      <WallpaperImageNotice delivery={delivery} />
    </div>
  );
}
