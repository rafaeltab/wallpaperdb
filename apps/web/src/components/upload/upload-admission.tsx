import { clerkDependencies } from '#src/dependencies/clerk.js';

import { useQuery } from '@tanstack/react-query';
import { uploadPolicy } from '#src/features/wallpaper-creation/adapters/http.js';
import { UploadDropZone } from './upload-drop-zone.js';
export function WallpaperUploadSelection({
  onFilesSelected,
  maxFiles,
  disabled = false,
}: {
  onFilesSelected: (files: File[]) => void;
  maxFiles?: number;
  disabled?: boolean;
}) {
  const { userId, isSignedIn } = clerkDependencies.useAuth();
  const policy = useQuery({
    queryKey: ['wallpaper-source-policy', userId],
    enabled: !!isSignedIn,
    queryFn: ({ signal }) => uploadPolicy(signal),
    refetchOnMount: 'always',
  });
  return (
    <div className="space-y-2">
      {policy.isPending && <p role="status">Getting uploads ready…</p>}
      {policy.isError && (
        <p role="alert">
          Uploads are temporarily unavailable.
        </p>
      )}
      <UploadDropZone
        onFilesSelected={onFilesSelected}
        maxFiles={maxFiles}
        maxBytes={policy.data?.maxBytes}
        disabled={disabled || !policy.data || policy.isFetching}
        description={
          policy.data
            ? `Still JPEG, PNG, and WebP images. Up to ${policy.data.maxBytes / (1024 * 1024)} MiB, ${policy.data.maxPixels.toLocaleString('en-US')} pixels total, and ${policy.data.maxAxis.toLocaleString('en-US')} pixels per axis.`
            : undefined
        }
      />
    </div>
  );
}

export const uploadAdmissionDependencies = { WallpaperUploadSelection };
