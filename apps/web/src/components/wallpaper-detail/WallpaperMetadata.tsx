import { routerDependencies } from '#src/dependencies/router.js';
import { notificationsDependencies } from '#src/dependencies/notifications.js';

import { Copy, Keyboard } from 'lucide-react';

import { ProfilePicture } from '#src/components/profile/profile-picture.js';
import { Badge } from '#src/components/ui/badge.js';
import { Button } from '#src/components/ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from '#src/components/ui/card.js';
import { Kbd } from '#src/components/ui/kbd.js';
import { Separator } from '#src/components/ui/separator.js';
import type { Wallpaper } from '#src/lib/graphql/types.js';
import { formatAspectRatio, formatDate, formatFileSize, truncateId } from '#src/lib/utils/wallpaper.js';
import { VariantList } from './VariantList.js';

interface WallpaperMetadataProps {
  wallpaper: Wallpaper;
  selectedVariantIndex: number;
  onVariantSelect: (index: number) => void;
}

/**
 * Displays comprehensive wallpaper metadata in a scrollable panel.
 */
export function WallpaperMetadata({
  wallpaper,
  selectedVariantIndex,
  onVariantSelect,
}: WallpaperMetadataProps) {
  const selectedVariant = wallpaper.variants[selectedVariantIndex];
  const formatName = selectedVariant.format.split('/')[1]?.toUpperCase() || 'UNKNOWN';

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(wallpaper.wallpaperId);
      notificationsDependencies.toast.success('ID copied to clipboard');
    } catch {
      notificationsDependencies.toast.error('Failed to copy ID');
    }
  };

  return (
    <div className="space-y-3">
      {/* Header */}
      <div>
        <h2 className="text-lg font-semibold">Wallpaper Details</h2>
      </div>
      <ContributorCard wallpaper={wallpaper} />
      {/* Information Card */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Information</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2.5 pt-0">
          {/* Wallpaper ID */}
          <div className="flex items-center justify-between">
            <div>
              <div className="text-sm text-muted-foreground">Wallpaper ID</div>
              <div className="font-mono text-sm">{truncateId(wallpaper.wallpaperId)}</div>
            </div>
            <Button variant="ghost" size="sm" onClick={handleCopyId} aria-label="Copy wallpaper ID">
              <Copy className="h-4 w-4" />
            </Button>
          </div>

          <Separator />

          {/* Upload Date */}
          <div>
            <div className="text-sm text-muted-foreground">Uploaded</div>
            <div className="text-sm">{formatDate(wallpaper.uploadedAt)}</div>
          </div>

          <Separator />

          {/* Updated Date */}
          <div>
            <div className="text-sm text-muted-foreground">Updated</div>
            <div className="text-sm">{formatDate(wallpaper.updatedAt)}</div>
          </div>
        </CardContent>
      </Card>

      {/* Current Display Card */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Current Display</CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="secondary">
              {selectedVariant.width}×{selectedVariant.height}
            </Badge>
            <Badge variant="secondary">{formatName}</Badge>
            <Badge variant="secondary">{formatAspectRatio(selectedVariant.aspectRatio)}</Badge>
            <Badge variant="secondary">{formatFileSize(selectedVariant.fileSizeBytes)}</Badge>
          </div>
        </CardContent>
      </Card>

      {/* Variant List */}
      <VariantList
        variants={wallpaper.variants}
        selectedIndex={selectedVariantIndex}
        onSelect={onVariantSelect}
      />

      {/* Keyboard Shortcuts */}
      <details className="group">
        <summary className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground">
          <Keyboard className="h-4 w-4" />
          <span>Keyboard shortcuts</span>
        </summary>
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Toggle panel</span>
            <Kbd>I</Kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Download</span>
            <Kbd>D</Kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Share</span>
            <Kbd>S</Kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Close panel</span>
            <Kbd>Esc</Kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Prev variant</span>
            <Kbd>←</Kbd>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Next variant</span>
            <Kbd>→</Kbd>
          </div>
        </div>
      </details>
    </div>
  );
}

function ContributorCard({ wallpaper }: { wallpaper: Wallpaper }) {
  const profile = wallpaper.profile;
  const pictureClassName =
    'flex size-12 shrink-0 items-center justify-center rounded-xl object-cover text-sm font-bold text-white';

  if (!profile) {
    const unknownProfile = {
      id: wallpaper.profileId,
      displayName: 'Unknown Profile',
      picture: null,
    };

    return (
      <Card>
        <CardContent className="flex items-center gap-3 py-4">
          <ProfilePicture profile={unknownProfile} className={pictureClassName} />
          <div className="min-w-0">
            <div className="font-medium">Unknown Profile</div>
            <div className="truncate font-mono text-xs text-muted-foreground">
              {wallpaper.profileId}
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="py-4">
        <routerDependencies.Link
          to="/profiles/@{$handle}"
          params={{ handle: profile.handle }}
          className="flex items-center gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ProfilePicture profile={profile} className={pictureClassName} />
          <div className="min-w-0">
            <div className="truncate font-medium">{profile.displayName}</div>
            <div className="truncate text-sm text-muted-foreground">@{profile.handle}</div>
          </div>
        </routerDependencies.Link>
      </CardContent>
    </Card>
  );
}
