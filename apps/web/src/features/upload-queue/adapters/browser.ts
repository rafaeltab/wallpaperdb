import { wallpaperApiDependencies } from '#src/lib/api/wallpaper.js';
import { browserUuid } from '#src/lib/browser-uuid.js';

import { createUploadQueue } from '../index.js';

export function createBrowserUploadQueue() {
  const keys = new WeakMap<File, string>();
  return createUploadQueue<File>({
    upload(file) {
      const controller = new AbortController();
      return {
        result: wallpaperApiDependencies.uploadWallpaperWithDetails(
          file,
          keys.get(file) ??
            (() => {
              const key = browserUuid();
              keys.set(file, key);
              return key;
            })(),
          controller.signal
        ),
        cancel: () => controller.abort(),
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
