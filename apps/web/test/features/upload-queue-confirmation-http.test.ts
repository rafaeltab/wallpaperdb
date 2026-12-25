import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserUploadQueue } from '@/features/upload-queue/adapters/browser';
import { clearTokenProvider, setTokenProvider } from '@/lib/auth/token-provider';
import { drivenAdapterUnitTests } from '../helpers/tags';

const policy = { policy: { admission: { maxBytes: 100, maxPixels: 100, maxAxis: 10 } } };
const image = () => [new File(['image'], '0.jpg', { type: 'image/jpeg' })];

function delayedPublication(isPublished: () => boolean) {
  const keys: string[] = [];
  const held: { asset: string; release: () => void }[] = [];
  const accepted = new Set<string>();
  const wallpaper = (id: string, state: string, sourceId: string | null = null) =>
    Response.json({ wallpaperId: id, createdAt: '2026-01-01', assetId: id, sourceId, state });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    const id = url.split('/')[3];
    if (url.endsWith('/policy')) return Response.json(policy);
    if (url === '/wallpaper/wallpapers') {
      const key = new Headers(init.headers).get('Idempotency-Key') ?? '';
      keys.push(key);
      if (accepted.has(key))
        return wallpaper(
          key,
          isPublished() ? 'published' : 'accepting-source',
          isPublished() ? key : null
        );
      return wallpaper(key, 'awaiting-source');
    }
    if (url.endsWith('/bytes'))
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        held.push({
          asset: id,
          release: () => resolve(Response.json({ candidateId: id, status: 'ready' })),
        });
      });
    if (url.endsWith('/accept')) {
      accepted.add(id);
      return Response.json({ candidateId: id, status: 'accepted' });
    }
    if (url.endsWith('/source-candidates'))
      return Response.json({
        candidateId: id,
        status: accepted.has(id) ? 'accepted' : 'awaiting-bytes',
      });
    if (url.endsWith('/first-source')) return Response.json({});
    return wallpaper(
      id,
      isPublished() ? 'published' : 'accepting-source',
      isPublished() ? id : null
    );
  });
  return { keys, held };
}

beforeEach(() => {
  vi.useFakeTimers();
  setTokenProvider(async () => 'owner-token');
});
afterEach(() => {
  vi.useRealTimers();
  clearTokenProvider();
  vi.unstubAllGlobals();
});

describe('delayed Wallpaper publication confirmation', drivenAdapterUnitTests, () => {
  it('retries confirmation automatically once publication lands without re-uploading bytes', async () => {
    let published = false;
    const { keys, held } = delayedPublication(() => published);
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(image());
    await vi.advanceTimersByTimeAsync(0);
    held[0].release();
    // Publication arrives 31 s after accept, just past the first 30-poll window.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(queue.getSnapshot().counts).toMatchObject({ pending: 1, confirming: 0, failed: 0 });
    published = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 1, confirming: 0, failed: 0 });
    expect(held).toHaveLength(1);
    expect(new Set(keys).size).toBe(1);
  });

  it('fails after a long confirmation outage and confirms on one retry without re-uploading', async () => {
    let published = false;
    const { keys, held } = delayedPublication(() => published);
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(image());
    await vi.advanceTimersByTimeAsync(0);
    held[0].release();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(queue.getSnapshot()).toMatchObject({
      counts: { failed: 1, confirming: 0 },
      state: {
        isProcessing: false,
        isPaused: false,
        files: [{ error: { message: expect.stringContaining('not confirmed') } }],
      },
    });
    published = true;
    queue.retryFailed();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 1, confirming: 0, failed: 0 });
    expect(held).toHaveLength(1);
    expect(new Set(keys).size).toBe(1);
  });
});
