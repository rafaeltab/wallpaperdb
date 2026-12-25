import { useWallpaperActions } from '@/features/wallpaper-details/adapters/react';
import { createFileRoute, Link, useParams } from '@tanstack/react-router';
import { PanelRight, Share } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { GraphQLError } from '@/components/graphql-error';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import {
  DownloadPanel,
  WallpaperDetailSkeleton,
  WallpaperDisplay,
  WallpaperMetadata,
} from '@/components/wallpaper-detail';
import { detailShortcut } from '@/features/wallpaper-details';
import { useMediaQuery } from '@/hooks/use-media-query';
import { usePersistentState } from '@/hooks/usePersistentState';
import { useWallpaperQuery } from '@/hooks/useWallpaperQuery';

export function WallpaperDetailPage() {
  const { wallpaperId = '' } = useParams({ strict: false });
  return <WallpaperDetailContent key={wallpaperId} wallpaperId={wallpaperId} />;
}

function WallpaperDetailContent({ wallpaperId }: { wallpaperId: string }) {
  const isMobile = useMediaQuery('(max-width: 1024px)');
  const { share } = useWallpaperActions(wallpaperId);

  // Panel state (persisted to localStorage)
  const [isPanelOpen, setIsPanelOpen] = usePersistentState('wallpaper-detail-panel-open', true);
  const [isDownloadOpen, setIsDownloadOpen] = useState(false);

  // Data fetching
  const {
    data: wallpaper,
    isLoading,
    error: queryError,
    failureReason,
    refetch,
    isFetching,
  } = useWallpaperQuery(wallpaperId);
  const error = failureReason ?? queryError;
  const asset = wallpaper?.asset;

  // Auto-collapse panel on mobile
  useEffect(() => {
    if (isMobile) {
      setIsPanelOpen(false);
    }
  }, [isMobile, setIsPanelOpen]);

  // Share functionality
  const handleShare = useCallback(async () => {
    if (!wallpaper) return;
    await share();
  }, [wallpaper, share]);

  const refreshAsset = useCallback(() => void refetch(), [refetch]);

  // Keyboard shortcuts
  useEffect(() => {
    // The download panel's own controls use the same keys.
    if (isDownloadOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = detailShortcut(event.key, isTypingTarget(event.target), {
        panelOpen: isPanelOpen,
        loaded: Boolean(wallpaper),
        downloadable: Boolean(asset),
      });
      if (!command) return;
      event.preventDefault();
      switch (command.kind) {
        case 'toggle-panel':
          setIsPanelOpen((previous) => !previous);
          break;
        case 'close-panel':
          setIsPanelOpen(false);
          break;
        case 'download':
          setIsPanelOpen(false);
          setIsDownloadOpen(true);
          break;
        case 'share':
          void handleShare();
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isPanelOpen, setIsPanelOpen, isDownloadOpen, wallpaper, asset, handleShare]);

  if (error && !wallpaper) {
    return (
      <div className="flex h-screen flex-col items-center justify-center p-4">
        <div className="w-full max-w-md">
          <GraphQLError
            error={error}
            retry={refetch}
            retrying={isFetching}
            title="Error loading wallpaper"
          />
        </div>
      </div>
    );
  }

  // Loading state
  if (isLoading) {
    return <WallpaperDetailSkeleton />;
  }

  // 404 Not Found error
  if (!wallpaper) {
    return (
      <div className="flex h-screen flex-col items-center justify-center p-4">
        <Alert variant="destructive" className="max-w-md">
          <AlertTitle>Wallpaper not found</AlertTitle>
          <AlertDescription>
            The wallpaper you're looking for doesn't exist or has been removed.
          </AlertDescription>
        </Alert>
        <Link to="/" className="mt-4">
          <Button variant="outline">Back to Gallery</Button>
        </Link>
      </div>
    );
  }

  const metadataSheet = metadataSheetLayout(isMobile);
  return (
    <>
      {renderPanelToggle(isPanelOpen, () => setIsPanelOpen(!isPanelOpen))}

      {/* Main content - Simplified for debugging */}
      <div className="fixed inset-0 top-[3.5rem] bg-background p-4">
        <div className="h-full flex flex-col gap-3">
          {error ? (
            <GraphQLError
              error={error}
              retry={refetch}
              retrying={isFetching}
              title="Could not refresh wallpaper"
            />
          ) : null}
          {/* Image container - takes all available space, prevents overflow */}
          <div className="flex-1 flex items-center justify-center min-h-0 overflow-hidden">
            {asset ? (
              <WallpaperDisplay key={asset.url} asset={asset} />
            ) : (
              <p className="text-sm text-muted-foreground">This image isn't available here.</p>
            )}
          </div>

          {/* Bottom controls - should be at bottom */}
          <div className="shrink-0">
            <div className="flex justify-center gap-2">
              {asset && (
                <DownloadPanel
                  asset={asset}
                  open={isDownloadOpen}
                  onOpenChange={setIsDownloadOpen}
                  refresh={refreshAsset}
                />
              )}

              {/* Share button */}
              <Button variant="outline" onClick={handleShare}>
                <Share className="mr-2 h-4 w-4" />
                Share
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Metadata panel */}
      <Sheet open={isPanelOpen} onOpenChange={setIsPanelOpen}>
        <SheetContent side={metadataSheet.side} className={metadataSheet.className}>
          <SheetTitle className="sr-only">Wallpaper Details</SheetTitle>
          <SheetDescription className="sr-only">
            Wallpaper information, contributor, and facts about the original.
          </SheetDescription>
          <WallpaperMetadata wallpaper={wallpaper} />
        </SheetContent>
      </Sheet>
    </>
  );
}

function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  );
}

function renderPanelToggle(isPanelOpen: boolean, toggle: () => void) {
  const container = document.getElementById('wallpaper-details-header-actions');
  if (!container) return null;
  return createPortal(
    <Button
      variant="ghost"
      size="sm"
      onClick={toggle}
      aria-label={isPanelOpen ? 'Close panel' : 'Open panel'}
    >
      <PanelRight className="h-4 w-4" />
    </Button>,
    container
  );
}

function metadataSheetLayout(isMobile: boolean) {
  return isMobile
    ? ({ side: 'bottom', className: 'h-[85vh] overflow-y-auto p-6' } as const)
    : ({ side: 'right', className: 'w-full sm:max-w-md lg:max-w-lg overflow-y-auto p-6' } as const);
}

// TanStack Router file-based route registration
export const Route = createFileRoute('/wallpapers/$wallpaperId')({
  component: WallpaperDetailPage,
});
