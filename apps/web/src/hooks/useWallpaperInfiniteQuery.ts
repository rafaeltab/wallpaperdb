import { graphqlQueryOptions } from '#src/features/request-admission/adapters/graphql.js';
import { useInfiniteQuery } from '@tanstack/react-query';
import { graphqlClient } from '#src/lib/graphql/client.js';
import { SEARCH_WALLPAPERS } from '#src/lib/graphql/queries.js';
import type { WallpaperConnection, WallpaperFilter, WallpaperSort } from '#src/lib/graphql/types.js';

interface UseWallpaperInfiniteQueryOptions {
  initialCursor?: string | null;
  filter?: WallpaperFilter;
  sort?: WallpaperSort;
  pageSize?: number;
}

interface SearchWallpapersResponse {
  searchWallpapers: WallpaperConnection;
}

export function useWallpaperInfiniteQuery({
  initialCursor = null,
  filter,
  sort,
  pageSize = 20,
}: UseWallpaperInfiniteQueryOptions = {}) {
  return useInfiniteQuery({
    ...graphqlQueryOptions,
    queryKey: ['wallpapers', 'infinite', { filter, initialCursor, sort }],
    queryFn: async ({ pageParam }) => {
      const response = await graphqlClient.request<SearchWallpapersResponse>(SEARCH_WALLPAPERS, {
        filter,
        sort,
        first: pageSize,
        after: pageParam,
      });
      return response.searchWallpapers;
    },
    getNextPageParam: (lastPage) =>
      lastPage.pageInfo.hasNextPage ? lastPage.pageInfo.endCursor : undefined,
    initialPageParam: initialCursor,
  });
}

export const useWallpaperInfiniteQueryDependencies = { useWallpaperInfiniteQuery };
