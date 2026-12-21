import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createDelayedImageMiddleware } from './delayed-image-server';
import { functionalDetailTests } from './tags';

function startTestServer() {
  const middleware = createDelayedImageMiddleware();
  const server = http.createServer((req, res) => {
    middleware(req, res, () => {
      res.statusCode = 404;
      res.end('fell-through');
    });
  });
  return new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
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

  it('holds an image GET open until released with the provided bytes and passes unrelated paths through', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const unrelated = await fetch(`${server.baseUrl}/other-path`);
    expect(unrelated.status).toBe(404);
    expect(await unrelated.text()).toBe('fell-through');

    let settled = false;
    const imagePromise = fetch(`${server.baseUrl}/__test__/delayed-image/token-1`).then(
      async (response) => {
        settled = true;
        return {
          status: response.status,
          contentType: response.headers.get('content-type'),
          cacheControl: response.headers.get('cache-control'),
          body: new Uint8Array(await response.arrayBuffer()),
        };
      }
    );

    // Give the GET request a tick to reach the server; it must stay pending.
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const release = await fetch(`${server.baseUrl}/__test__/delayed-image/token-1/release`, {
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

  it('aborts a held image request and handles repeated abort calls idempotently', async () => {
    const server = await startTestServer();
    closers.push(server.close);

    const imagePromise = fetch(`${server.baseUrl}/__test__/delayed-image/token-abort`).catch(
      () => 'aborted'
    );

    // Wait until the abort endpoint tears down the pending request or clears queued state.
    const abort = await fetch(`${server.baseUrl}/__test__/delayed-image/token-abort/abort`, {
      method: 'POST',
    });
    expect(abort.status).toBe(204);

    const secondAbort = await fetch(
      `${server.baseUrl}/__test__/delayed-image/token-unknown/abort`,
      {
        method: 'POST',
      }
    );
    expect(secondAbort.status).toBe(204);
    expect(await imagePromise).toBe('aborted');
  });
});
