import { useWallpaperActions } from '@/features/wallpaper-details/adapters/react';
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Eye, Download, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

import type { GridItemRendererProps } from './types';

/** Shows the item at the size it is laid out, behind a skeleton until it has loaded. */
function CardImage({ item, width }: Pick<GridItemRendererProps, 'item' | 'width'>) {
  const [loaded, setLoaded] = useState<{ srcSet?: string; width: number } | null>(null);
  const [failedWidth, setFailedWidth] = useState<number | null>(null);

  // A new layout width is a new chance to sharpen.
  if (failedWidth !== null && failedWidth !== width) setFailedWidth(null);

  // Once loaded, only a larger layout may fetch again: shrinking, late Variants, and a failed
  // sharper image all keep the picture already on screen.
  const srcSet = loaded ? loaded.srcSet : item.srcSet;
  const wantedWidth = loaded && failedWidth === width ? 0 : width;
  const imageWidth = Math.max(loaded?.width ?? 0, wantedWidth);

  return (
    <>
      {/* Skeleton shown while image is loading */}
      {!loaded && <Skeleton className="absolute inset-0 rounded-lg" />}
      <img
        loading="lazy"
        sizes={srcSet && `${Math.ceil(imageWidth)}px`}
        srcSet={srcSet}
        src={item.src}
        alt={`Wallpaper ${item.id}`}
        className={`
            w-full h-full object-cover
            transition-opacity duration-300
            ${loaded ? 'opacity-100' : 'opacity-0'}
          `}
        draggable={false}
        onLoad={() => setLoaded({ srcSet, width: imageWidth })}
        onError={() => {
          if (loaded) setFailedWidth(width);
        }}
      />
    </>
  );
}

/**
 * Default renderer for wallpaper items in the grid.
 *
 * This component is responsible for rendering a single wallpaper.
 * It can be replaced with a custom renderer via the ItemRenderer prop on the grid.
 * When the item has `isSkeleton: true`, renders a skeleton placeholder instead.
 * Shows a skeleton overlay while the actual image is loading.
 *
 * When expanded, displays an overlay menu with actions:
 * - View details (opens in new tab)
 * - Download original quality
 * - Share wallpaper URL
 */
export function WallpaperCard({
  item,
  isExpanded,
  width,
  onClick,
  onMouseEnter,
  onMouseLeave,
}: GridItemRendererProps) {
  // Extract wallpaper from metadata
  const wallpaper = item.metadata?.wallpaper;
  const { share, download } = useWallpaperActions(wallpaper?.wallpaperId);

  // Render skeleton placeholder for loading items
  if (item.isSkeleton) {
    return <Skeleton className="w-full h-full rounded-lg" />;
  }

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();

    if (!wallpaper?.variants[0]) {
      toast.error('No wallpaper available to download');
      return;
    }

    await download(wallpaper.variants[0]);
  };

  const handleShare = async (e: React.MouseEvent) => {
    e.stopPropagation();

    if (!wallpaper) {
      toast.error('Cannot share this wallpaper');
      return;
    }

    await share();
  };

  return (
    <fieldset
      className="relative m-0 min-w-0 border-0 p-0 w-full h-full"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <button
        type="button"
        className={`
          relative overflow-hidden rounded-lg cursor-pointer
          transition-shadow duration-200 w-full h-full
          hover:shadow-lg
          ${isExpanded ? 'ring-2 ring-blue-500 shadow-xl' : 'shadow'}
        `}
        onClick={onClick}
        aria-expanded={isExpanded}
        aria-label={`Wallpaper ${item.id}`}
      >
        <CardImage item={item} width={width} />
      </button>

      {/* Overlay menu - only show when expanded and not skeleton */}
      {isExpanded && wallpaper && (
        <div className="absolute bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1 px-2 py-1.5 bg-black/60 rounded-lg animate-in fade-in duration-200">
          {/* Eye Icon - View Details */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Link
                aria-label="View details"
                to="/wallpapers/$wallpaperId"
                params={{ wallpaperId: wallpaper.wallpaperId }}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="inline-flex items-center justify-center size-8 rounded-[min(var(--radius-md),10px)] text-white hover:text-white hover:bg-white/20 transition-all"
              >
                <Eye className="h-4 w-4" />
              </Link>
            </TooltipTrigger>
            <TooltipContent>View details</TooltipContent>
          </Tooltip>

          {/* Download Icon */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                aria-label="Download original"
                onClick={handleDownload}
                className="inline-flex items-center justify-center size-8 rounded-[min(var(--radius-md),10px)] text-white hover:text-white hover:bg-white/20 transition-all"
                type="button"
              >
                <Download className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Download original</TooltipContent>
          </Tooltip>

          {/* Share Icon */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                aria-label="Share"
                onClick={handleShare}
                className="inline-flex items-center justify-center size-8 rounded-[min(var(--radius-md),10px)] text-white hover:text-white hover:bg-white/20 transition-all"
                type="button"
              >
                <Share2 className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Share</TooltipContent>
          </Tooltip>
        </div>
      )}
    </fieldset>
  );
}
