import { gatewayDependencies } from '#src/lib/graphql/client.js';
import { graphqlQueryOptions } from '#src/features/request-admission/adapters/graphql.js';
import { useQuery } from '@tanstack/react-query';

import { GET_WALLPAPER } from '#src/lib/graphql/queries.js';
import type { Wallpaper } from '#src/lib/graphql/types.js';

interface GetWallpaperResponse {
  getWallpaper: Wallpaper | null;
}

/**
 * TanStack Query hook to fetch a single wallpaper by ID.
 *
 * @param wallpaperId - Wallpaper ID (format: wlpr_<ulid>)
 * @returns Query result with wallpaper data, loading state, and error
 */
export function useWallpaperQuery(wallpaperId: string, options: { staleTime?: number } = {}) {
  return useQuery({
    ...graphqlQueryOptions,
    queryKey: ['wallpaper', wallpaperId],
    queryFn: async () => {
      const data = await gatewayDependencies.request<GetWallpaperResponse>(GET_WALLPAPER, {
        wallpaperId,
      });
      return data.getWallpaper;
    },
    staleTime: options.staleTime ?? 5 * 60 * 1000, // 5 minutes
    gcTime: 10 * 60 * 1000, // 10 minutes
  });
}
