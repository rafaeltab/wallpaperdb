import { embeddedWallpaperState, projectionRetryDelay } from '@/features/public-profile';
import { GraphQLError } from '@/components/graphql-error';
import { GatewayAdmissionError } from '@/features/request-admission/adapters/graphql';
import { WallpaperImage, WallpaperImageNotice } from '@/components/wallpaper-image';
import { useWallpaperImage } from '@/features/wallpaper-delivery/adapters/react';
import type { WallpaperAsset } from '@/lib/graphql/types';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useWallpaperQuery } from '@/hooks/useWallpaperQuery';

export function BiographyWallpaper({
  wallpaperId,
  profileId,
  alt,
}: {
  wallpaperId: string;
  profileId: string;
  alt: string;
}) {
  const query = useWallpaperQuery(wallpaperId, { staleTime: 0 });
  const [retries, setRetries] = useState(0);
  const error = query.failureReason ?? query.error;
  const admissionFailed = error instanceof GatewayAdmissionError;
  const wallpaper = query.data;
  const { asset, matches, retryable, available } = embeddedWallpaperState(
    wallpaper,
    wallpaperId,
    profileId
  );
  useEffect(() => {
    const delay = projectionRetryDelay(retries, admissionFailed);
    if (query.isPending || query.isFetching || !retryable || delay === undefined) return;
    const timeout = window.setTimeout(() => {
      setRetries((count) => count + 1);
      void query.refetch();
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [query.isPending, query.isFetching, query.refetch, admissionFailed, retryable, retries]);
  const errorDisplay = admissionFailed ? (
    <GraphQLError
      error={error}
      retry={() => query.refetch()}
      retrying={query.isFetching}
      retryLabel="Try wallpaper again"
    />
  ) : null;
  if (errorDisplay && (!matches || !asset)) return errorDisplay;
  if (query.isPending)
    return <output className="my-4 block text-sm text-muted-foreground">Loading wallpaper…</output>;
  if (!available || !asset) {
    return (
      <span className="my-4 block rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
        Wallpaper unavailable.
        {retryable && (
          <button
            type="button"
            aria-label="Try wallpaper again"
            disabled={query.isFetching}
            className="ml-2 cursor-pointer text-primary underline underline-offset-4 disabled:opacity-50"
            onClick={() => {
              setRetries(0);
              void query.refetch();
            }}
          >
            Try again
          </button>
        )}
      </span>
    );
  }
  return (
    <span className="my-4 block overflow-hidden rounded-xl border bg-muted/30">
      {errorDisplay}
      <EmbeddedWallpaper
        key={asset.url}
        asset={asset}
        wallpaperId={wallpaperId}
        alt={alt || 'Wallpaper'}
      />
    </span>
  );
}

/** The height that `max-h-96` allows. */
const tallest = 384;

function EmbeddedWallpaper({
  asset,
  wallpaperId,
  alt,
}: {
  asset: WallpaperAsset;
  wallpaperId: string;
  alt: string;
}) {
  const delivery = useWallpaperImage(asset);
  const { width, height } = delivery;
  return (
    <>
      <WallpaperImageNotice delivery={delivery} />
      <Link
        to="/wallpapers/$wallpaperId"
        params={{ wallpaperId }}
        className="block outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <WallpaperImage
          delivery={delivery}
          alt={alt}
          sizes={`min(100vw, ${Math.ceil((tallest * width) / height)}px)`}
          lazy
          className="max-h-96 w-full object-contain"
        />
        <span className="block px-3 py-2 text-sm font-medium text-primary">View wallpaper</span>
      </Link>
    </>
  );
}
