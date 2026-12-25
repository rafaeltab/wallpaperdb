import type { UploadResult } from '@/features/upload-queue';
import {
  type CreationApi,
  ServiceUnavailableError,
  uploadFirstSource,
} from '@/features/wallpaper-creation';
export type { UploadResult } from '@/features/upload-queue';
/** The queue owns the stable request key and the originating session lifetime. */
export async function uploadWallpaperWithDetails(
  file: File,
  key: string | { readonly wallpaperId: string },
  signal: AbortSignal,
  api: CreationApi<File>
): Promise<UploadResult> {
  try {
    const result = await uploadFirstSource(api, { value: file, size: file.size }, key, signal);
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
        ...(error instanceof ServiceUnavailableError
          ? {
              type: error.rateLimited ? ('rate_limit' as const) : ('unavailable' as const),
              retryAfter: error.retryAfter,
            }
          : { type: 'server' as const }),
        message:
          error instanceof Error ? error.message : 'The upload could not be confirmed. Try again.',
      },
    };
  }
}
