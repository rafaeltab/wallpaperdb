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
    [
      'an HTTP-date rate limit',
      async () =>
        new Response(null, {
          status: 429,
          headers: { 'Retry-After': new Date(Date.now() + 9000).toUTCString() },
        }),
      9000,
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

  it('sends an image again when the connection dropped during its inspection', async () => {
    const { keys, held } = services();
    const respond = fetch;
    let inspecting = '';
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const id = url.split('/')[3];
      if (url.endsWith('/bytes') && !inspecting) {
        inspecting = id;
        throw new TypeError('Failed to fetch');
      }
      if (id === inspecting && held.length === 0 && /source-candidates(\/[^/]+)?$/.test(url))
        return Response.json({ candidateId: id, status: 'inspecting' });
      return respond(url, init);
    });
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(2000 + 5000);
    expect(held.map(({ asset }) => asset)).toEqual([keys[0]]);
    held[0].release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.getSnapshot().counts).toMatchObject({ total: 1, success: 1 });
    expect(new Set(keys).size).toBe(1);
  });

  it('waits for the connection when the session cannot refresh its token', async () => {
    const { keys } = services();
    setTokenProvider(async () => {
      throw new Error('Offline');
    });
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(20));
    await vi.advanceTimersByTimeAsync(1999);
    expect(queue.getSnapshot().counts).toMatchObject({ pending: 20, failed: 0 });
    setTokenProvider(async () => 'owner-token');
    await vi.advanceTimersByTimeAsync(1);
    expect(keys).toHaveLength(5);
  });

  it('creates at most five Wallpapers ahead of the images it sends', async () => {
    const { keys, held } = services();
    const queue = createBrowserUploadQueue();
    const deactivate = queue.activate();
    queue.addFiles(images(20));
    for (let sent = 0; sent < 7; sent++) {
      await vi.advanceTimersByTimeAsync(0);
      expect(keys).toHaveLength(sent + 5);
      expect(held).toHaveLength(sent + 1);
      held[sent].release();
    }
    deactivate();
  });

  describe('when Asset never becomes ready', () => {
    /** Leaves the Wallpapers that `isReady` refuses without an Asset. */
    function slowAsset(isReady: (key: string) => boolean) {
      const context = services();
      const respond = fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const response = await respond(url, init);
        if (!url.startsWith('/wallpaper/') || url.endsWith('/first-source')) return response;
        const wallpaper = await response.json();
        const id = wallpaper.wallpaperId;
        if (!isReady(id))
          return Response.json({ ...wallpaper, assetId: null, state: 'creating-asset' });
        const sent = context.held.some(({ asset }) => asset === id);
        return Response.json({ ...wallpaper, state: sent ? 'published' : 'awaiting-source' });
      });
      return context;
    }
    async function sendImages(held: ReturnType<typeof services>['held'], seconds: number) {
      for (let i = 0; i < seconds; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        for (const { release } of held) release();
      }
    }

    it('creates no more than five Wallpapers and lets the user retry every file', async () => {
      let ready = false;
      const { keys, held } = slowAsset(() => ready);
      const queue = createBrowserUploadQueue();
      queue.activate();
      queue.addFiles(images(20));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(new Set(keys).size).toBe(5);
      expect(queue.getSnapshot()).toMatchObject({
        counts: { failed: 20, confirming: 0 },
        state: { isProcessing: false, isPaused: false },
      });
      expect(queue.getSnapshot().state.files[0].error?.message).toContain('not ready');
      ready = true;
      queue.retryFailed();
      await sendImages(held, 30);
      expect(queue.getSnapshot().counts).toMatchObject({ success: 20 });
      expect(new Set(held.map(({ asset }) => asset)).size).toBe(20);
      expect(new Set(keys).size).toBe(20);
    });

    it('continues the same Wallpapers by itself once Asset is ready', async () => {
      let ready = false;
      const { keys, held } = slowAsset(() => ready);
      const queue = createBrowserUploadQueue();
      queue.activate();
      queue.addFiles(images(8));
      await vi.advanceTimersByTimeAsync(40_000);
      ready = true;
      await sendImages(held, 100);
      expect(queue.getSnapshot().counts).toMatchObject({ success: 8 });
      expect(new Set(held.map(({ asset }) => asset)).size).toBe(8);
      expect(new Set(keys).size).toBe(8);
    });

    it.each([1, 20])('replaces Wallpapers that never become ready for %i files', async (count) => {
      const { keys, held } = slowAsset(
        (key) => ![...new Set(keys)].slice(0, Math.min(count, 5)).includes(key)
      );
      const queue = createBrowserUploadQueue();
      queue.activate();
      queue.addFiles(images(count));
      await sendImages(held, 285);
      expect(queue.getSnapshot().counts).toMatchObject({ failed: count });
      const dead = new Set(keys).size;
      expect(dead).toBe(Math.min(count, 5));
      queue.retryFailed();
      await sendImages(held, 100);
      expect(queue.getSnapshot().counts).toMatchObject({ success: count });
      expect(new Set(keys).size).toBe(dead + count);
    });

    it('replaces a Wallpaper that stays unready while later ones are not', async () => {
      const { keys, held } = slowAsset((key) => key !== keys[1]);
      const queue = createBrowserUploadQueue();
      queue.activate();
      queue.addFiles(images(20));
      await sendImages(held, 40);
      expect(queue.getSnapshot().counts).toMatchObject({ success: 20 });
      expect(new Set(keys).size).toBe(21);
      expect(held.map(({ asset }) => asset)).not.toContain(keys[1]);
    });
  });

  it('keeps unused Wallpapers for 24 hours and replaces them after they expire', async () => {
    const { keys, held } = services();
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(3));
    await vi.advanceTimersByTimeAsync(0);
    const [, second, third] = keys;
    queue.cancelAll();
    // After 23 hours, the server still retains the candidate, so the unused Wallpaper is reused.
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(keys.at(-1)).toBe(second);
    held.at(-1)?.release();
    await vi.advanceTimersByTimeAsync(1000);
    // Past 24 hours, the remaining unused Wallpaper has expired and is replaced.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(keys.at(-1)).not.toBe(third);
    held.at(-1)?.release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 2 });
  });

  it('gives the unused Wallpapers of a cleared queue to the next files', async () => {
    const { keys, held } = services();
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(20));
    await vi.advanceTimersByTimeAsync(0);
    queue.stopQueue();
    held[0].release();
    await vi.advanceTimersByTimeAsync(1000);
    for (let round = 0; round < 3; round++) {
      queue.cancelAll();
      await vi.advanceTimersByTimeAsync(0);
      queue.addFiles(images(4));
      await vi.advanceTimersByTimeAsync(0);
      queue.stopQueue();
      await vi.advanceTimersByTimeAsync(0);
      // Cleared again before any of these files asks for its Wallpaper.
      queue.cancelAll();
      queue.addFiles(images(4));
    }
    // The first image of each round was being sent, so its Wallpaper is not reused.
    expect(new Set(keys).size).toBe(5 + 3 - 1);
  });

  it.each(['failed', 'published'])(
    'starts over when a taken-over Wallpaper turns out to be %s',
    async (state) => {
      const { keys, held } = services();
      const queue = createBrowserUploadQueue();
      queue.activate();
      queue.addFiles(images(2));
      await vi.advanceTimersByTimeAsync(0);
      const [, unused] = keys;
      queue.cancelAll();
      await vi.advanceTimersByTimeAsync(0);
      const respond = fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const response = await respond(url, init);
        const key = new Headers(init.headers).get('Idempotency-Key');
        return key === unused ? Response.json({ ...(await response.json()), state }) : response;
      });
      queue.addFiles(images(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(keys).toHaveLength(4);
      expect(held.at(-1)?.asset).toBe(keys[3]);
      held.at(-1)?.release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(queue.getSnapshot().counts).toMatchObject({ total: 1, success: 1 });
    }
  );

  it('never gives a Wallpaper to another file once an image may have reached it', async () => {
    const { keys } = services();
    const respond = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/bytes')) throw new TypeError('Failed to fetch');
      return respond(url, init);
    });
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    // The retry asks for the same Wallpaper, but is cleared before it sends the image again.
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      url.endsWith('/source-candidates') ? new Promise(() => {}) : respond(url, init)
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(keys).toEqual([keys[0], keys[0]]);
    queue.cancelAll();
    vi.stubGlobal('fetch', respond);
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('does not reuse the Wallpaper of a file that failed for good', async () => {
    const { keys } = services();
    const respond = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      url.endsWith('/source-candidates')
        ? Response.json({ candidateId: 'c', status: 'rejected' })
        : respond(url, init)
    );
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot().counts.failed).toBe(1);
    queue.cancelAll();
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(keys).size).toBe(2);
  });

  it.each([
    [
      'zero Retry-After',
      () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } }),
    ],
    [
      'elapsed HTTP-date Retry-After',
      () =>
        new Response(null, {
          status: 503,
          headers: { 'Retry-After': new Date(Date.now() - 5000).toUTCString() },
        }),
    ],
  ])(
    'retries immediately on %s instead of waiting for the fallback cooldown',
    async (_name, reply) => {
      const { keys, held } = services();
      const respond = fetch;
      let failedOnce = false;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url === '/wallpaper/wallpapers' && !failedOnce) {
          failedOnce = true;
          return reply();
        }
        return respond(url, init);
      });
      const queue = createBrowserUploadQueue();
      queue.activate();
      queue.addFiles(images(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(keys).toHaveLength(1);
      held[0].release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(queue.getSnapshot().counts).toMatchObject({ total: 1, success: 1 });
    }
  );

  it('waits a minute after a rate limit that does not say how long', async () => {
    const { keys } = services();
    const respond = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await respond(url, init);
      return url === '/wallpaper/wallpapers' ? new Response(null, { status: 429 }) : response;
    });
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(1));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(keys).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(keys).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(keys).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(keys).toHaveLength(3);
  });

  it('does not retry by itself when the user is signed out', async () => {
    services();
    clearTokenProvider();
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot()).toMatchObject({
      counts: { failed: 2 },
      state: {
        isPaused: false,
        files: [{ error: { message: 'Sign in to create a Wallpaper.' } }, {}],
      },
    });
  });

  it('retries files that a long outage failed with their original creation keys', async () => {
    const { keys, held } = services();
    const respond = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await respond(url, init);
      if (url === '/wallpaper/wallpapers') throw new TypeError('Failed to fetch');
      return response;
    });
    const queue = createBrowserUploadQueue();
    queue.activate();
    queue.addFiles(images(3));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.getSnapshot()).toMatchObject({
      counts: { failed: 3 },
      state: {
        files: [{ error: { message: expect.stringContaining('Check your connection') } }, {}, {}],
      },
    });
    const original = new Set(keys);
    vi.stubGlobal('fetch', respond);
    queue.retryFailed();
    for (let sent = 0; sent < 3; sent++) {
      await vi.advanceTimersByTimeAsync(0);
      held[sent].release();
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue.getSnapshot().counts).toMatchObject({ total: 3, success: 3 });
    expect(original.size).toBe(3);
    expect(new Set(keys)).toEqual(original);
  });
});
