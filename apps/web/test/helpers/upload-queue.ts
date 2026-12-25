import { createUploadQueue, type UploadResult } from '@/features/upload-queue';

const response = {
  wallpaperId: 'wallpaper-1',
  userId: 'user-1',
  uploadState: 'processing',
  fileType: 'image',
  mimeType: 'image/jpeg',
  fileSizeBytes: 100,
  width: 10,
  height: 10,
  aspectRatio: 1,
  uploadedAt: '2026-10-03T00:00:00Z',
};
export const success: UploadResult = { success: true, isDuplicate: false, response };

export function setupUploadQueue(maxActiveUploads = 1) {
  let now = 0;
  const timers = new Set<{ at: number; callback: () => void }>();
  const clock = {
    now: () => now,
    schedule(delay: number, callback: () => void) {
      const timer = { at: now + delay, callback };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
  };
  function advance(ms: number) {
    now += ms;
    for (const timer of [...timers]) {
      if (timer.at <= now && timers.delete(timer)) timer.callback();
    }
  }
  const uploads: {
    file: string;
    resolve: (result: UploadResult) => void;
    reject: (error: unknown) => void;
    cancelled: boolean;
    sending: boolean;
  }[] = [];
  const network = { online: true };
  const discarded: string[] = [];
  const queue = createUploadQueue<string>({
    maxActiveUploads,
    discard: (file) => {
      discarded.push(file);
    },
    isOnline: () => network.online,
    upload(file) {
      let resolve!: (result: UploadResult) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<UploadResult>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      const request = { file, resolve, reject, cancelled: false, sending: true };
      uploads.push(request);
      return {
        result,
        cancel: () => {
          request.cancelled = true;
        },
        hasStartedSending: () => request.sending,
      };
    },
    clock,
  });
  const deactivate = queue.activate();
  return { queue, uploads, advance, timers, deactivate, network, discarded };
}

export async function complete(
  request: ReturnType<typeof setupUploadQueue>['uploads'][number],
  result = success
) {
  request.resolve(result);
  await Promise.resolve();
}

export const rateLimited: UploadResult = {
  success: false,
  isDuplicate: false,
  error: { type: 'rate_limit', message: 'Slow down', retryAfter: 5 },
};
export const unavailable: UploadResult = {
  success: false,
  isDuplicate: false,
  error: { type: 'unavailable', message: 'Unreachable' },
};
export const failed: UploadResult = {
  success: false,
  isDuplicate: false,
  error: { type: 'validation', message: 'Invalid image' },
};
