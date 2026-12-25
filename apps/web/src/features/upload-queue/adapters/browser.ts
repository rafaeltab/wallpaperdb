import { browserUuid } from '@/lib/browser-uuid';
import { uploadWallpaperWithDetails } from '@/lib/api/wallpaper';
import { browserCreationBatch } from '@/features/wallpaper-creation/adapters/http';
import { createUploadQueue, type UploadResult } from '../index';

/** Most of an upload is waiting for the services, so files overlap that wait. */
const MAX_ACTIVE_UPLOADS = 12;
/** Asset keeps a source candidate for 24 hours. */
const UNUSED_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Asset can give up on a Wallpaper without reporting it. This is just longer than the queue keeps
 * retrying by itself, so usually only a later retry replaces Wallpapers that are still not ready. */
const LONGEST_PREPARATION_MS = 5 * 60 * 1000;

interface Creation {
  readonly key: string;
  readonly order: number;
  readonly createdAt: number;
  readonly reused: boolean;
}

/** Creations that ended without sending an image. Any next file continues one of these before it
 * asks for a new Wallpaper, so interrupted and cleared files do not leave more and more behind. */
function unusedCreations() {
  let unused: Creation[] = [];
  let created = 0;
  let newestSent = 0;
  return {
    take(): Creation {
      const now = Date.now();
      unused = unused.filter(({ createdAt }) => now - createdAt < UNUSED_LIFETIME_MS);
      const creation = unused.shift();
      if (creation) return { ...creation, reused: true };
      return { key: browserUuid(), order: ++created, createdAt: now, reused: false };
    },
    giveBack(creation: Creation) {
      unused.push(creation);
    },
    sent({ order }: Creation) {
      newestSent = Math.max(newestSent, order);
    },
    giveBackNotReady(creation: Creation) {
      // Asset was ready for a later Wallpaper, so it is not just slow.
      const isStuck = creation.order < newestSent;
      if (!isStuck && Date.now() - creation.createdAt < LONGEST_PREPARATION_MS)
        unused.push(creation);
    },
  };
}

/** Asset did not prepare the Wallpaper in time. No image was sent, so there is nothing to confirm. */
const isNotReady = (result: UploadResult) =>
  result.pending === true && result.response?.assetId === null;
const isTemporary = ({ error }: UploadResult) =>
  error?.type === 'unavailable' || error?.type === 'rate_limit';
const NOT_READY: UploadResult = {
  success: false,
  isDuplicate: false,
  error: {
    type: 'unavailable',
    message: 'The upload service is not ready for this image yet. Try again with the same file.',
  },
};
const NOT_CONFIRMED: UploadResult = {
  success: false,
  isDuplicate: false,
  error: {
    type: 'unavailable',
    message:
      'The upload service has not confirmed this Wallpaper yet. Try again with the same file.',
  },
};

export function createBrowserUploadQueue() {
  /** The Wallpaper that a file's image may have reached, or that failed for good. */
  const ownKeys = new WeakMap<File, string>();
  const creations = unusedCreations();
  let batch = browserCreationBatch();
  let active = 0;
  return createUploadQueue<File>({
    maxActiveUploads: MAX_ACTIVE_UPLOADS,
    upload(file) {
      const controller = new AbortController();
      // A new batch reads the current upload policy.
      if (active === 0) batch = browserCreationBatch();
      active++;
      let sending = false;
      let unsent: Creation | undefined;
      const keep = ({ key }: Creation) => {
        ownKeys.set(file, key);
        unsent = undefined;
      };
      const api = batch({
        creationKey() {
          const ownKey = ownKeys.get(file);
          if (ownKey) return ownKey;
          unsent = creations.take();
          return unsent.key;
        },
        onTransfer() {
          sending = true;
          if (!unsent) return;
          creations.sent(unsent);
          keep(unsent);
        },
      });
      const begin: typeof api.begin = async (key, signal) => {
        const wallpaper = await api.begin(key, signal);
        const isFinal = wallpaper.state === 'failed' || wallpaper.state === 'published';
        // Something else ended this creation before this file's image was sent.
        return isFinal && unsent?.reused ? begin(key, signal) : wallpaper;
      };
      const settle = (result: UploadResult) => {
        if (isNotReady(result)) {
          if (unsent) creations.giveBackNotReady(unsent);
          return NOT_READY;
        }
        // Only an interrupted creation before transfer is known to accept another file.
        const interrupted = controller.signal.aborted || isTemporary(result);
        if (unsent && interrupted) creations.giveBack(unsent);
        else if (unsent) keep(unsent);
        return result.pending ? NOT_CONFIRMED : result;
      };
      return {
        // The batch asks for the key once this file may create its Wallpaper.
        result: uploadWallpaperWithDetails(file, '', controller.signal, { ...api, begin })
          .then(settle)
          .finally(() => {
            api.finish();
            active--;
          }),
        cancel: () => controller.abort(),
        hasStartedSending: () => sending,
      };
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
