import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { wallpaperDownloadDependencies } from '#src/features/wallpaper-details/adapters/download.js';
import { wallpaperShareDependencies } from '#src/features/wallpaper-details/adapters/share.js';
import { useCallback, useLayoutEffect, useMemo } from 'react';

import type { Variant } from '#src/lib/graphql/types.js';

export function useWallpaperActions(wallpaperId: string | undefined) {
  const lifetime = useMemo(() => ({ wallpaperId, active: false, generation: 0 }), [wallpaperId]);
  // End feedback ownership during commit, before a queued completion can reach replacement UI.
  useLayoutEffect(() => {
    lifetime.active = true;
    // A replayed setup must not revive requests accepted before its cleanup.
    lifetime.generation++;
    return () => {
      lifetime.active = false;
    };
  }, [lifetime]);

  const share = useCallback(async () => {
    if (!lifetime.wallpaperId) return;
    const generation = lifetime.generation;
    const result = await wallpaperShareDependencies.shareWallpaper(lifetime.wallpaperId);
    if (!lifetime.active || lifetime.generation !== generation) return;
    if (result === 'copied') notificationsDependencies.toast.success('Link copied to clipboard');
    if (result === 'failed') notificationsDependencies.toast.error('Failed to copy link');
  }, [lifetime]);

  const download = useCallback(
    async (variant: Variant) => {
      const generation = lifetime.generation;
      try {
        await wallpaperDownloadDependencies.downloadVariant(variant);
      } catch {
        if (lifetime.active && lifetime.generation === generation)
          notificationsDependencies.toast.error('Failed to download wallpaper');
      }
    },
    [lifetime]
  );

  return { share, download };
}
