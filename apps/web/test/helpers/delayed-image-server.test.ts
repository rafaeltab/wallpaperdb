import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createDelayedImageMiddleware } from './delayed-image-server';
import { functionalDetailTests } from './tags';

function startTestServer() {
  const middleware = createDelayedImageMiddleware();
  const arrived = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();

  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0];
    middleware(req, res, () => {
      res.statusCode = 404;
      res.end('fell-through');
    });
    arrived.add(pathname);
    const pendingWaiters = waiters.get(pathname);
    if (pendingWaiters) {
      waiters.delete(pathname);
      for (const resolve of pendingWaiters) resolve();
    }
  });

  function waitForRequest(pathname: string): Promise<void> {
    if (arrived.has(pathname)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = waiters.get(pathname) ?? [];
      list.push(resolve);
      waiters.set(pathname, list);
    });
  }

  return new Promise<{
    baseUrl: string;
    waitForRequest: (pathname: string) => Promise<void>;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        waitForRequest,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

describe('delayed-image middleware', functionalDetailTests, () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  it('passes unrelated paths through to next', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const unrelated = await fetch(`${server.baseUrl}/other-path`);
    expect(unrelated.status).toBe(404);
    expect(await unrelated.text()).toBe('fell-through');
  });

  it('holds an image GET open until released with the provided bytes', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const imagePath = '/__test__/delayed-image/token-1';
    let settled = false;
    const imagePromise = fetch(`${server.baseUrl}${imagePath}`).then(async (response) => {
      settled = true;
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        cacheControl: response.headers.get('cache-control'),
        body: new Uint8Array(await response.arrayBuffer()),
      };
    });

    await server.waitForRequest(imagePath);
    expect(settled).toBe(false);

    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const release = await fetch(`${server.baseUrl}${imagePath}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: payload,
    });
    expect(release.status).toBe(204);

    const image = await imagePromise;
    expect(image.status).toBe(200);
    expect(image.contentType).toBe('image/png');
    expect(image.cacheControl).toBe('no-store');
    expect(image.body).toEqual(payload);
  });

  it('fulfills immediately when release arrives before the image GET', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const payload = new Uint8Array([1, 2, 3, 4]);
    const release = await fetch(`${server.baseUrl}/__test__/delayed-image/token-early/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: payload,
    });
    expect(release.status).toBe(204);

    const response = await fetch(`${server.baseUrl}/__test__/delayed-image/token-early`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
  });

  it('aborts a held image request', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const imagePath = '/__test__/delayed-image/token-abort';
    const imagePromise = fetch(`${server.baseUrl}${imagePath}`).catch(() => 'aborted');

    await server.waitForRequest(imagePath);
    const abort = await fetch(`${server.baseUrl}${imagePath}/abort`, { method: 'POST' });
    expect(abort.status).toBe(204);
    expect(await imagePromise).toBe('aborted');
  });

  it('aborts an image GET when abort arrives first', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const imagePath = '/__test__/delayed-image/token-pre-abort';
    const abort = await fetch(`${server.baseUrl}${imagePath}/abort`, { method: 'POST' });
    expect(abort.status).toBe(204);

    const result = await fetch(`${server.baseUrl}${imagePath}`).catch(() => 'aborted');
    expect(result).toBe('aborted');
  });

  it('handles repeated and unknown abort calls idempotently', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const imagePath = '/__test__/delayed-image/token-repeat-abort';
    const imagePromise = fetch(`${server.baseUrl}${imagePath}`).catch(() => 'aborted');
    await server.waitForRequest(imagePath);

    const first = await fetch(`${server.baseUrl}${imagePath}/abort`, { method: 'POST' });
    const second = await fetch(`${server.baseUrl}${imagePath}/abort`, { method: 'POST' });
    const unknown = await fetch(`${server.baseUrl}/__test__/delayed-image/token-unknown/abort`, {
      method: 'POST',
    });

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(unknown.status).toBe(204);
    expect(await imagePromise).toBe('aborted');
  });
});
