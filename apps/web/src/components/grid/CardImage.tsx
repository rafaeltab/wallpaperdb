import { useEffect, useRef, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import type { GridItemRendererProps } from './types';

/** How long to wait before asking again for an image that Asset may be too busy to make. */
const retryDelays = [1000, 3000];

export function CardImage({
  item,
  displayWidth,
}: Pick<GridItemRendererProps, 'item' | 'displayWidth'>) {
  const [isLoaded, setIsLoaded] = useState(false);
  const [failures, setFailures] = useState(0);
  const retry = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(retry.current), []);

  const showsFallback = failures > retryDelays.length;
  const image = showsFallback ? { src: item.fallbackSrc } : { src: item.src, srcSet: item.srcSet };

  const handleLoad = () => {
    clearTimeout(retry.current);
    setIsLoaded(true);
  };
  const handleError = () => {
    clearTimeout(retry.current);
    setIsLoaded(false);
    if (!item.fallbackSrc || showsFallback) return;
    retry.current = setTimeout(() => setFailures(failures + 1), retryDelays[failures] ?? 0);
  };

  return (
    <>
      {!isLoaded && <Skeleton className="absolute inset-0 rounded-lg" />}
      <img
        key={failures}
        {...image}
        sizes={image.srcSet && `${Math.ceil(displayWidth)}px`}
        alt={`Wallpaper ${item.id}`}
        className={`
          w-full h-full object-cover
          transition-opacity duration-300
          ${isLoaded ? 'opacity-100' : 'opacity-0'}
        `}
        loading="lazy"
        draggable={false}
        onLoad={handleLoad}
        onError={handleError}
      />
    </>
  );
}
