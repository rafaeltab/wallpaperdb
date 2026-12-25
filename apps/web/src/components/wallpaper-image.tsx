import { Button } from '@/components/ui/button';
import type { WallpaperImageDelivery } from '@/features/wallpaper-delivery/adapters/react';
import { cn } from '@/lib/utils';

interface WallpaperImageProps {
  delivery: WallpaperImageDelivery;
  alt: string;
  /** The width it is shown at, as in the `sizes` attribute. */
  sizes: string;
  lazy?: boolean;
  className?: string;
}

export function WallpaperImage({ delivery, alt, sizes, lazy, className }: WallpaperImageProps) {
  const { attempt, source, ready, trouble, onLoad, onError } = delivery;
  return (
    <img
      key={attempt}
      {...source}
      sizes={source.srcSet && sizes}
      alt={alt}
      width={delivery.width}
      height={delivery.height}
      // The browser never loads a hidden image that is lazy.
      loading={lazy && !trouble ? 'lazy' : 'eager'}
      hidden={trouble !== undefined}
      className={cn('transition-opacity duration-300', !ready && 'opacity-0', className)}
      onLoad={onLoad}
      onError={onError}
    />
  );
}

const messages: Record<NonNullable<WallpaperImageDelivery['trouble']>, string> = {
  pending: 'This image is still being checked.',
  unavailable: 'This image is temporarily unavailable.',
  uninspectable: "This image can't be read.",
  failed: 'Processing this image failed.',
  unsupported: "This image can't be delivered.",
  missing: 'This image is no longer available.',
  undisplayable: "This browser can't show this image.",
};

/** Phrasing content only, because a Biography shows it inside a paragraph. */
export function WallpaperImageNotice({ delivery }: { delivery: WallpaperImageDelivery }) {
  const { trouble, retrying, retry } = delivery;
  if (!trouble) return null;
  return (
    <span
      role="alert"
      className="flex flex-wrap items-center justify-center gap-3 p-4 text-sm text-muted-foreground"
    >
      {messages[trouble]}
      {(trouble === 'pending' || trouble === 'unavailable') && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Try image again"
          disabled={retrying}
          onClick={retry}
        >
          Try again
        </Button>
      )}
    </span>
  );
}
