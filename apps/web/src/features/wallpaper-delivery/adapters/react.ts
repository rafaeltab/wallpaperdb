import { useQuery } from '@tanstack/react-query';
import { type SyntheticEvent, useEffect, useReducer, useRef } from 'react';
import type { WallpaperAsset } from '@/lib/graphql/types';
import {
  type DeliveryProblem,
  imageRetryDelay,
  nextImageLoad,
  startImageLoad,
  wallpaperImage,
} from '..';
import { checkDelivery, OriginalFactsUnavailable, readOriginalFacts } from './http';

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

const problemOf = (error: Error | null): DeliveryProblem | undefined =>
  error instanceof OriginalFactsUnavailable ? error.problem : undefined;
const waitSeconds = (error: Error) => {
  const problem = problemOf(error);
  return problem && 'retryAfterSeconds' in problem ? (problem.retryAfterSeconds ?? 0) : 0;
};

export function useOriginalFacts(assetId: string) {
  const query = useQuery({
    queryKey: ['original-facts', assetId],
    queryFn: ({ signal }) => readOriginalFacts(assetId, signal),
    retry: (failures, error) =>
      failures < 3 && ['pending', 'unavailable'].includes(problemOf(error)?.kind ?? ''),
    retryDelay: (attempt, error) => Math.max(3 ** attempt, waitSeconds(error)) * 1000,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  return {
    facts: query.data,
    problem: query.data ? undefined : problemOf(query.failureReason ?? query.error)?.kind,
    retrying: query.isFetching,
    retry: () => void query.refetch(),
  };
}
