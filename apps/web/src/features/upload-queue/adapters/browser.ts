import { browserUuid } from '@/lib/browser-uuid';
import { uploadWallpaperWithDetails } from '@/lib/api/wallpaper';
import { browserCreationBatch } from '@/features/wallpaper-creation/adapters/http';
import { createUploadQueue } from '../index';

/** Most of an upload is waiting for the services, so files overlap that wait. */
const MAX_ACTIVE_UPLOADS = 12;
/** Asset lets an unused creation expire after a day. */
const SPARE_KEY_LIFETIME_MS = 60 * 60 * 1000;

export function createBrowserUploadQueue() {
  const keys = new WeakMap<File, string>();
  /** Until when another file can take over a creation, or 0 once its image may have been sent.
   * Clearing the queue again and again then does not leave more and more empty Wallpapers. */
  const reusableUntil = new Map<string, number>();
  let spareKeys: string[] = [];
  const isReusable = (key: string) => (reusableUntil.get(key) ?? 0) > Date.now();
  const takenOver = new Set<string>();
  function takeSpareKey() {
    const key = spareKeys.shift();
    if (key) takenOver.add(key);
    return key;
  }
  let batch = browserCreationBatch();
  let active = 0;
  return createUploadQueue<File>({
    maxActiveUploads: MAX_ACTIVE_UPLOADS,
    upload(file) {
      const controller = new AbortController();
      spareKeys = spareKeys.filter(isReusable);
      let key = keys.get(file) ?? takeSpareKey() ?? browserUuid();
      keys.set(file, key);
      // A new batch reads the current upload policy.
      if (active === 0) batch = browserCreationBatch();
      active++;
      let sending = false;
      const api = batch({
        onCreate: () => {
          if (!reusableUntil.has(key)) reusableUntil.set(key, Date.now() + SPARE_KEY_LIFETIME_MS);
        },
        onTransfer: () => {
          sending = true;
          reusableUntil.set(key, 0);
        },
      });
      const begin: typeof api.begin = async (_key, signal) => {
        const wallpaper = await api.begin(key, signal);
        const isFinal = wallpaper.state === 'failed' || wallpaper.state === 'published';
        if (!isFinal || !takenOver.has(key) || !isReusable(key)) return wallpaper;
        // Something else ended this creation before this file's image was sent.
        key = browserUuid();
        keys.set(file, key);
        return api.begin(key, signal);
      };
      return {
        result: uploadWallpaperWithDetails(file, key, controller.signal, { ...api, begin })
          .then((result) => {
            // Only an interrupted creation is known to accept another file.
            const interrupted =
              controller.signal.aborted ||
              result.error?.type === 'unavailable' ||
              result.error?.type === 'rate_limit';
            if (!interrupted) reusableUntil.set(key, 0);
            return result;
          })
          .finally(() => {
            api.finish();
            active--;
          }),
        cancel: () => controller.abort(),
        hasStartedSending: () => sending,
      };
    },
    discard(file) {
      const key = keys.get(file);
      if (!key || !isReusable(key)) return;
      keys.delete(file);
      spareKeys.push(key);
    },
    isOnline: () => navigator.onLine !== false,
    clock: {
      now: () => Date.now(),
      schedule(delayMs, callback) {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
    },
  });
}
