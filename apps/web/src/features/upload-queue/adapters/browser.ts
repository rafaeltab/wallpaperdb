import { browserUuid } from '@/lib/browser-uuid';
import { uploadWallpaperWithDetails } from '@/lib/api/wallpaper';
import { browserCreationBatch } from '@/features/wallpaper-creation/adapters/http';
import { createUploadQueue } from '../index';

/** Most of an upload is waiting for the services, so files overlap that wait. */
const MAX_ACTIVE_UPLOADS = 12;

export function createBrowserUploadQueue() {
  const keys = new WeakMap<File, string>();
  let batch = browserCreationBatch();
  let active = 0;
  return createUploadQueue<File>({
    maxActiveUploads: MAX_ACTIVE_UPLOADS,
    upload(file) {
      const controller = new AbortController();
      const key = keys.get(file) ?? browserUuid();
      keys.set(file, key);
      // A new batch reads the current upload policy.
      if (active === 0) batch = browserCreationBatch();
      active++;
      let sending = false;
      const api = batch(() => {
        sending = true;
      });
      return {
        result: uploadWallpaperWithDetails(file, key, controller.signal, api).finally(() => {
          active--;
        }),
        cancel: () => controller.abort(),
        hasStartedSending: () => sending,
      };
    },
    clock: {
      now: () => Date.now(),
      schedule(delayMs, callback) {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
    },
  });
}
