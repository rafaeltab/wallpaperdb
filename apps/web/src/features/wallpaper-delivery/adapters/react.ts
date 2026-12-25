import { useQuery } from '@tanstack/react-query';
import { type SyntheticEvent, useEffect, useReducer, useRef } from 'react';
import type { WallpaperAsset } from '@/lib/graphql/types';
import { imageRetryDelay, nextImageLoad, startImageLoad, wallpaperImage } from '..';
import { checkDelivery, type OriginalFactsOutcome, readOriginalFacts } from './http';

/** Loads one Wallpaper's picture, and recovers from Asset's delivery failures. Give the component
 * that calls this the Asset's URL as its key. */
export function useWallpaperImage(asset: WallpaperAsset, largestWidth?: number) {
  const image = wallpaperImage(asset, largestWidth);
  const [load, dispatch] = useReducer(nextImageLoad, image.srcSet !== undefined, startImageLoad);
  const check = useRef<AbortController>(undefined);
  useEffect(() => () => check.current?.abort(), []);

  const delay = imageRetryDelay(load);
  useEffect(() => {
    if (delay === undefined) return;
    const timeout = window.setTimeout(() => dispatch({ kind: 'retry-due' }), delay);
    return () => window.clearTimeout(timeout);
  }, [delay]);

  const { attempt, source, phase, trouble } = load;
  return {
    /** Another attempt needs a new image element. */
    attempt,
    source: source === 'rendition' ? { src: image.src, srcSet: image.srcSet } : { src: asset.url },
    width: image.width,
    height: image.height,
    ready: phase === 'ready',
    trouble,
    retrying: phase === 'loading' || phase === 'checking',
    retry: () => dispatch({ kind: 'retry-asked' }),
    onLoad: () => dispatch({ kind: 'loaded' }),
    onError: ({ currentTarget: { currentSrc, src } }: SyntheticEvent<HTMLImageElement>) => {
      check.current?.abort();
      const controller = new AbortController();
      const { signal } = controller;
      check.current = controller;
      dispatch({ kind: 'errored' });
      void checkDelivery(currentSrc || src, signal).then((problem) => {
        if (!signal.aborted) dispatch({ kind: 'checked', attempt, problem });
      });
    },
  };
}
export type WallpaperImageDelivery = ReturnType<typeof useWallpaperImage>;

/** Milliseconds until facts that are temporarily unavailable are read again, at most three times. */
function factsRetryDelay(outcome: OriginalFactsOutcome | undefined, reads: number) {
  const problem = outcome?.problem;
  if (reads > 3 || (problem?.kind !== 'pending' && problem?.kind !== 'unavailable')) return false;
  return Math.max(3 ** (reads - 1), problem.retryAfterSeconds ?? 0) * 1000;
}

export function useOriginalFacts(assetId: string) {
  const query = useQuery({
    queryKey: ['original-facts', assetId],
    queryFn: ({ signal }) => readOriginalFacts(assetId, signal),
    refetchInterval: ({ state }) => factsRetryDelay(state.data, state.dataUpdateCount),
    // Known facts are never read again, so an outage can't erase them.
    staleTime: ({ state }) => (state.data?.facts ? Number.POSITIVE_INFINITY : 0),
    refetchOnWindowFocus: false,
  });
  return {
    /** Undefined until the first read has ended. */
    outcome: query.data,
    retrying: query.isFetching,
    retry: () => void query.refetch(),
  };
}
