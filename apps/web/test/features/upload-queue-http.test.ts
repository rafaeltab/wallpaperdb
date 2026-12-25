import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserUploadQueue } from '@/features/upload-queue/adapters/browser';
import { clearTokenProvider, setTokenProvider } from '@/lib/auth/token-provider';
import { drivenAdapterUnitTests } from '../helpers/tags';

const policy = { policy: { admission: { maxBytes: 100, maxPixels: 100, maxAxis: 10 } } };
const images = (count: number) =>
  Array.from({ length: count }, (_, i) => new File(['image'], `${i}.jpg`, { type: 'image/jpeg' }));

/** Creates and publishes at once, but holds every image until the test releases it. */
function services() {
  const keys: string[] = [];
  const held: { asset: string; release: () => void }[] = [];
  let policies = 0;
  const wallpaper = (id: string, state: string) =>
    Response.json({ wallpaperId: id, createdAt: '2026-01-01', assetId: id, sourceId: null, state });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    const id = url.split('/')[3];
    if (url.endsWith('/policy')) {
      policies++;
      return Response.json(policy);
    }
    if (url === '/wallpaper/wallpapers') {
      const key = new Headers(init.headers).get('Idempotency-Key') ?? '';
      keys.push(key);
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
    if (url.endsWith('/accept')) return Response.json({ candidateId: id, status: 'accepted' });
    if (url.endsWith('/source-candidates'))
      return Response.json({ candidateId: id, status: 'awaiting-bytes' });
    if (url.endsWith('/first-source')) return Response.json({});
    return wallpaper(id, 'published');
  });
  return { keys, held, policies: () => policies };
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

describe('browser upload queue requests', drivenAdapterUnitTests, () => {
  it('creates several Wallpapers at once but sends one image at a time', async () => {
    const { keys, held, policies } = services();
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(keys).toHaveLength(3);
    for (let sent = 1; sent <= 3; sent++) {
      expect(held.map(({ asset }) => asset)).toEqual(keys.slice(0, sent));
      held[sent - 1].release();
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.getSnapshot().counts).toMatchObject({ total: 3, success: 3 });
    expect(policies()).toBe(1);
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(policies()).toBe(2);
  });

  it('sends only the current image after a stop and reuses the creation keys on resume', async () => {
    const { keys, held } = services();
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(3));
    await vi.advanceTimersByTimeAsync(0);
    queue.stopQueue();
    held[0].release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(held).toHaveLength(1);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 1, pending: 2 });
    queue.resumeQueue();
    await vi.advanceTimersByTimeAsync(0);
    expect(keys.slice(3)).toEqual(keys.slice(1, 3));
    held[1].release();
    await vi.advanceTimersByTimeAsync(0);
    held[2].release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.getSnapshot().counts).toMatchObject({ total: 3, success: 3 });
  });

  it.each([
    ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch')), 2000],
    ['a restarting service', async () => new Response(null, { status: 502 }), 2000],
    [
      'a rate limit',
      async () => new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
      7000,
    ],
  ])('resumes the same Wallpapers after %s', async (_name, interruption, pauseMs) => {
    const { keys, held } = services();
    const respond = fetch;
    const queue = createBrowserUploadQueue();
    queue.activate();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await respond(url, init);
      return url === '/wallpaper/wallpapers' ? interruption() : response;
    });
    queue.addFiles(images(2));
    await vi.advanceTimersByTimeAsync(pauseMs - 1);
    expect(keys).toHaveLength(2);
    vi.stubGlobal('fetch', respond);
    await vi.advanceTimersByTimeAsync(1);
    expect(keys.slice(2)).toEqual(keys.slice(0, 2));
    held[0].release();
    await vi.advanceTimersByTimeAsync(0);
    held[1].release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.getSnapshot().counts).toMatchObject({ total: 2, success: 2 });
  });
});
