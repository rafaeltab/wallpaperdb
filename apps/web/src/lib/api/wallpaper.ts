import type { UploadResult } from '#src/features/upload-queue/index.js';
import { uploadFirstSource } from '#src/features/wallpaper-creation/index.js';
import { browserCreationApi } from '#src/features/wallpaper-creation/adapters/http.js';
export type { UploadResult } from '#src/features/upload-queue/index.js';
/** The queue owns the stable request key and the originating session lifetime. */
export async function uploadWallpaperWithDetails(
  file: File,
  key: string | { readonly wallpaperId: string },
  signal: AbortSignal
): Promise<UploadResult> {
  try {
    const result = await uploadFirstSource(
      browserCreationApi(),
      { value: file, size: file.size },
      key,
      signal
    );
    return {
      success: result.kind === 'published',
      pending: result.kind === 'pending',
      isDuplicate: false,
      response: {
        wallpaperId: result.wallpaper.wallpaperId,
        uploadState: result.wallpaper.state,
        assetId: result.wallpaper.assetId,
        sourceId: result.wallpaper.sourceId,
      },
    };
  } catch (error) {
    return {
      success: false,
      isDuplicate: false,
      error: {
        type: 'server',
        message:
          error instanceof Error
            ? error.message
            : 'The upload could not be confirmed. Try again.',
      },
    };
  }
}

export const wallpaperApiDependencies = { uploadWallpaperWithDetails };
