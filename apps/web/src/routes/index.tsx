import { feedPresentation } from '@/features/browse';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { ArrowLeft, ImageOff, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useBrowseFilterPanel } from '@/components/browse-filter-panel-context';
import { ColorFilter } from '@/components/color-filter';
import { FilterChoice } from '@/components/filter-choice';
import { GraphQLError } from '@/components/graphql-error';
import { WallpaperGridSkeleton } from '@/components/grid';
import { LoadMoreTrigger } from '@/components/LoadMoreTrigger';
import { ProfileFilter } from '@/components/profile/profile-filter';
import { RenditionFilter } from '@/components/rendition-filter';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { WallpaperGrid } from '@/components/WallpaperGrid';
import { useWallpaperInfiniteQuery } from '@/hooks/useWallpaperInfiniteQuery';
import type { ListedWallpaper } from '@/lib/graphql/types';
import {
  BROWSE_ASPECT_RATIO_OPTIONS,
  type BrowseAspectRatioPresetValue,
  type BrowseSearchState,
  buildWallpaperFilter,
  buildWallpaperSort,
  getAspectRatioBadgeLabel,
  getAspectRatioFilterValue,
  getAspectRatioLabel,
  hasBrowseFilters,
  parseBrowseSearch,
  renditionBadgeLabels,
  updateBrowseSearch,
  resolveClosestAspectRatioPreset,
} from '@/features/browse';
import {
  type ColorPreference,
  colorPreferenceAppearance,
  colorPreferenceLabel,
} from '@/features/browse';

export const Route = createFileRoute('/')({
  component: HomePage,
  validateSearch: parseBrowseSearch,
});

type BrowseFilterChanges = Parameters<typeof updateBrowseSearch>[1];

export function HomePage() {
  const search = Route.useSearch();
  const { after, color, colors, aspectRatio } = search;
  const navigate = useNavigate();
  const { isOpen, homeNavigationVersion } = useBrowseFilterPanel();
  const deviceAspectRatioPreset = useDeviceAspectRatioPreset();
  const preferences = useMemo<readonly ColorPreference[]>(
    () => colors ?? (color ? [{ color: color.toUpperCase(), quality: 'FAVORITE' }] : []),
    [colors, color]
  );

  const {
    data,
    isLoading,
    isFetchingNextPage,
    isFetchNextPageError,
    error: queryError,
    failureReason,
    isFetching,
    refetch,
    hasNextPage,
    fetchNextPage,
  } = useWallpaperInfiniteQuery({
    initialCursor: after ?? null,
    filter: buildWallpaperFilter(
      search,
      getAspectRatioFilterValue(aspectRatio, deviceAspectRatioPreset)
    ),
    sort: buildWallpaperSort(colors ?? color),
  });

  const handleLoadMore = useCallback(() => {
    fetchNextPage();
  }, [fetchNextPage]);

  const handleFilterChange = useCallback(
    (changes: BrowseFilterChanges) => {
      void navigate({
        to: '/',
        search: (previous: BrowseSearchState) => updateBrowseSearch(previous, changes),
      });
    },
    [navigate]
  );
  const handleClearFilters = useCallback(() => {
    void navigate({ to: '/', search: {} });
  }, [navigate]);
  const wallpapers = data?.pages.flatMap((page) => page.edges.map((edge) => edge.node)) ?? [];
  const feed = feedPresentation({
    error: queryError,
    failureReason,
    itemCount: wallpapers.length,
    isLoading,
    isFetchNextPageError,
    isFetchingNextPage,
  });
  return (
    <div>
      <BrowseFilterPanel
        key={homeNavigationVersion}
        isOpen={isOpen}
        search={search}
        preferences={preferences}
        deviceAspectRatioPreset={deviceAspectRatioPreset}
        onChange={handleFilterChange}
        onClear={handleClearFilters}
      />
      <WallpaperFeed
        feed={feed}
        wallpapers={wallpapers}
        hasCursor={Boolean(after)}
        hasFilters={hasBrowseFilters(search)}
        isLoading={isLoading}
        isFetchingNextPage={isFetchingNextPage}
        isFetching={isFetching}
        hasNextPage={hasNextPage}
        refetch={refetch}
        fetchNextPage={fetchNextPage}
        handleLoadMore={handleLoadMore}
      />
    </div>
  );
}

type WallpaperQuery = ReturnType<typeof useWallpaperInfiniteQuery>;

function WallpaperFeed({
  feed,
  wallpapers,
  hasCursor,
  hasFilters,
  isLoading,
  isFetchingNextPage,
  isFetching,
  hasNextPage,
  refetch,
  fetchNextPage,
  handleLoadMore,
}: Pick<
  WallpaperQuery,
  'isLoading' | 'isFetchingNextPage' | 'isFetching' | 'hasNextPage' | 'refetch' | 'fetchNextPage'
> & {
  feed: ReturnType<typeof feedPresentation<Error>>;
  wallpapers: ListedWallpaper[];
  hasCursor: boolean;
  hasFilters: boolean;
  handleLoadMore: () => void;
}) {
  const { error } = feed;
  return feed.initialError ? (
    <div className="max-w-2xl mx-auto px-4 py-12">
      <GraphQLError
        error={error}
        retry={refetch}
        retrying={isFetching}
        title="Failed to load wallpapers"
      />
    </div>
  ) : isLoading ? (
    <LoadingState />
  ) : wallpapers.length === 0 ? (
    <EmptyState hasCursor={hasCursor} hasFilters={hasFilters} />
  ) : (
    <>
      <WallpaperGrid wallpapers={wallpapers} isLoadingMore={isFetchingNextPage} />
      {error ? (
        <div className="max-w-2xl mx-auto px-4 py-6">
          <GraphQLError
            error={error}
            retry={feed.retryTarget === 'next-page' ? fetchNextPage : refetch}
            retrying={isFetching}
            title="Could not load more wallpapers"
          />
        </div>
      ) : (
        <LoadMoreTrigger
          onLoadMore={handleLoadMore}
          hasMore={hasNextPage ?? false}
          isLoading={isFetchingNextPage}
        />
      )}
    </>
  );
}

function BrowseFilterPanel({
  isOpen,
  search,
  preferences,
  deviceAspectRatioPreset,
  onChange,
  onClear,
}: {
  isOpen: boolean;
  search: BrowseSearchState;
  preferences: readonly ColorPreference[];
  deviceAspectRatioPreset: BrowseAspectRatioPresetValue;
  onChange: (changes: BrowseFilterChanges) => void;
  onClear: () => void;
}) {
  const { aspectRatio, profileId } = search;
  return (
    <section className="border-b bg-muted/20 px-4 py-3">
      <div className="mx-auto flex max-w-6xl flex-col gap-3">
        {isOpen || profileId ? (
          <ProfileFilter
            profileId={profileId}
            onChange={(next) => onChange({ profileId: next })}
            collapsed={!isOpen}
          />
        ) : null}
        {isOpen ? (
          <div className="flex flex-col gap-4">
            <ColorFilter value={preferences} onChange={(colors) => onChange({ colors })} />
            <RenditionFilter value={search} onChange={onChange} />
            <FilterChoice
              label="Aspect ratio"
              options={BROWSE_ASPECT_RATIO_OPTIONS.map(({ value }) => ({
                value,
                label: getAspectRatioLabel(value, deviceAspectRatioPreset),
              }))}
              value={aspectRatio}
              onChange={(next) => onChange({ aspectRatio: next })}
            />
          </div>
        ) : null}

        {isOpen ? null : (
          <div className="flex flex-wrap gap-2 empty:hidden">
            {preferences.map((target, index) => (
              <Badge key={target.color ?? target.name} variant="outline">
                <span
                  data-testid={index === 0 ? 'active-color-dot' : undefined}
                  aria-hidden="true"
                  className="size-2 rounded-full border border-black/10"
                  style={{ background: colorPreferenceAppearance(target) }}
                />
                Color: {colorPreferenceLabel(target)}
                {target.percent !== undefined && ` · ${target.percent}%`}
              </Badge>
            ))}
            {renditionBadgeLabels(search).map((label) => (
              <Badge key={label} variant="outline">
                {label}
              </Badge>
            ))}
            {aspectRatio ? (
              <Badge variant="outline">
                {getAspectRatioBadgeLabel(aspectRatio, deviceAspectRatioPreset)}
              </Badge>
            ) : null}
          </div>
        )}
        {hasBrowseFilters(search) ? (
          <Button type="button" variant="ghost" size="sm" className="self-start" onClick={onClear}>
            Clear all filters
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function useDeviceAspectRatioPreset(): BrowseAspectRatioPresetValue {
  const [deviceAspectRatioPreset, setDeviceAspectRatioPreset] =
    useState<BrowseAspectRatioPresetValue>(() => getDeviceAspectRatioPreset());

  useEffect(() => {
    const syncDeviceAspectRatioPreset = () => {
      setDeviceAspectRatioPreset(getDeviceAspectRatioPreset());
    };

    syncDeviceAspectRatioPreset();

    const intervalId = window.setInterval(syncDeviceAspectRatioPreset, 1000);
    window.addEventListener('resize', syncDeviceAspectRatioPreset);
    window.addEventListener('orientationchange', syncDeviceAspectRatioPreset);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('resize', syncDeviceAspectRatioPreset);
      window.removeEventListener('orientationchange', syncDeviceAspectRatioPreset);
    };
  }, []);

  return deviceAspectRatioPreset;
}

function getDeviceAspectRatioPreset(): BrowseAspectRatioPresetValue {
  const width = window.screen?.width;
  const height = window.screen?.height;

  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    return '16-9';
  }

  return resolveClosestAspectRatioPreset(width / height);
}

function LoadingState() {
  return <WallpaperGridSkeleton count={12} baseSize={375} gap={16} />;
}

function EmptyState({ hasCursor, hasFilters }: { hasCursor: boolean; hasFilters: boolean }) {
  return (
    <div className="max-w-md mx-auto px-4 py-12">
      <Card>
        <CardContent className="pt-6 text-center">
          <ImageOff className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
          {hasCursor ? (
            <>
              <p className="text-muted-foreground mb-4">No wallpapers found from this point</p>
              <Button asChild>
                <Link to="/" search={(previous) => ({ ...previous, after: undefined })}>
                  <ArrowLeft className="mr-2 h-4 w-4" />
                  Go to beginning
                </Link>
              </Button>
            </>
          ) : hasFilters ? (
            <>
              <p className="mb-2 font-medium">No wallpapers match these filters.</p>
              <p className="text-sm text-muted-foreground">
                Try another Profile or clear a filter to see more wallpapers.
              </p>
            </>
          ) : (
            <>
              <p className="text-muted-foreground mb-4">
                No wallpapers found. Upload your first one!
              </p>
              <Button asChild>
                <Link to="/upload">
                  <Upload className="mr-2 h-4 w-4" />
                  Upload wallpaper
                </Link>
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
