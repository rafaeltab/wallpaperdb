import { createServer } from 'node:http';
import { Effect, Layer, ManagedRuntime, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { ImageHealth, imageLayer } from '../src/adapters/image/index.js';
import { VariantImages } from '../src/capabilities/generation/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const input = {
  wallpaperId: 'wlpr_cancel',
  fileType: 'image' as const,
  mimeType: 'image/png',
  width: 160,
  height: 90,
  storage: { bucket: 'wallpapers', key: 'waiting.png' },
  occurrence: { source: 'test', id: 'cancel' },
  timestamp: '2026-01-01T00:00:00.000Z',
};
const preset = { width: 80, height: 45, label: 'small' };

describe('Image storage request ownership', drivenAdapterIntegrationTests, () => {
  it.for([
    { phase: 'headers', deadline: false, health: false },
    { phase: 'body', deadline: false, health: false },
    { phase: 'body', deadline: true, health: false },
    { phase: 'headers', deadline: true, health: true },
    { phase: 'upload', deadline: false, health: false },
    { phase: 'upload', deadline: true, health: false },
  ])(
    'closes pending socket $phase deadline=$deadline health=$health',
    { timeout: 5000 },
    async ({ phase, deadline, health }, { signal: testSignal }) => {
      let observedRequest = () => {};
      const requested = new Promise<void>((resolve) => {
        observedRequest = resolve;
      });
      let observedClose = () => {};
      const closed = new Promise<void>((resolve) => {
        observedClose = resolve;
      });
      const png = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#fff' } })
        .png()
        .toBuffer();
      const server = createServer((request, response) => {
        if (phase === 'upload' && request.method === 'GET') {
          response.writeHead(200, { 'Content-Length': png.length });
          if (deadline) {
            // Deliberate fixture latency exceeds the former one-second safety abort.
            // This is the regression stimulus, not a sleep used to wait for readiness.
            // biome-ignore lint/plugin/noTestSetTimeout: deliberate server latency stimulus exceeding the 1s cancellation deadline
            const timer = setTimeout(() => response.end(png), 1200);
            response.once('close', () => clearTimeout(timer));
          } else {
            response.end(png);
          }
          return;
        }
        response.on('close', observedClose);
        if (phase === 'body') {
          response.writeHead(200, { 'Content-Length': '100000' });
          response.write('partial image');
        }
        observedRequest();
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
      const runtime = ManagedRuntime.make(
        imageLayer({
          endpoint: `http://127.0.0.1:${address.port}`,
          region: 'us-east-1',
          accessKeyId: 'test',
          secretAccessKey: 'test',
          bucket: 'wallpapers',
          jpegQuality: 90,
          pngCompressionLevel: 6,
          webpQuality: 90,
        }).pipe(Layer.provideMerge(TestClock.layer()))
      );
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, testSignal]);
      async function waitForRequest(operation: Promise<unknown>): Promise<void> {
        await Promise.race([
          requested,
          operation.then(
            (value) => {
              throw new Error(`Image operation completed before the ${phase} request`, {
                cause: value,
              });
            },
            (cause: unknown) => {
              throw new Error(`Image operation failed before the ${phase} request`, { cause });
            }
          ),
        ]);
      }
      try {
        if (deadline) {
          const operation = health
            ? runtime.runPromise(
                Effect.gen(function* () {
                  return yield* (yield* ImageHealth).check();
                }),
                { signal }
              )
            : runtime.runPromise(
                Effect.result(
                  Effect.gen(function* () {
                    return yield* (yield* VariantImages).generate(input, preset);
                  })
                ),
                { signal }
              );
          const settled = operation.then(
            (value) => ({ value }),
            (error: unknown) => ({ error })
          );
          await waitForRequest(operation);
          await runtime.runPromise(TestClock.adjust(health ? '5 seconds' : '100 seconds'));
          const result = await settled;
          expect('value' in result).toBe(true);
          if ('value' in result) {
            if (health) expect(result.value).toBe(false);
            else {
              expect(typeof result.value).not.toBe('boolean');
              if (typeof result.value !== 'boolean') {
                expect(Result.isFailure(result.value)).toBe(true);
                if (Result.isFailure(result.value)) {
                  expect(result.value.failure.operation).toBe('generate-image');
                }
              }
            }
          }
        } else {
          const operation = runtime.runPromise(
            Effect.gen(function* () {
              return yield* (yield* VariantImages).generate(input, preset);
            }),
            { signal }
          );
          const rejected = operation.then(
            () => false,
            () => true
          );
          await waitForRequest(operation);
          controller.abort();
          expect(await rejected).toBe(true);
        }
        await closed;
      } finally {
        controller.abort();
        await runtime.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    }
  );
});

describe('Image input byte limits', drivenAdapterIntegrationTests, () => {
  it('rejects oversized chunked bodies without trusting Content-Length', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Transfer-Encoding': 'chunked' });
      response.write(Buffer.alloc(50 * 1024 * 1024 + 1));
      // Keep the response open: the byte limit must terminate the read itself.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
    const runtime = ManagedRuntime.make(
      imageLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        bucket: 'wallpapers',
        jpegQuality: 90,
        pngCompressionLevel: 6,
        webpQuality: 90,
      })
    );
    try {
      const result = await runtime.runPromise(
        Effect.result(
          Effect.gen(function* () {
            return yield* (yield* VariantImages).generate(input, preset);
          })
        ),
        { signal: AbortSignal.timeout(3000) }
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.operation).toBe('read-image');
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});

it(
  'cancels an outstanding storage health request when interrupted',
  drivenAdapterIntegrationTests,
  async () => {
    let entered = false;
    let closed = false;
    const server = createServer((_request, response) => {
      entered = true;
      response.on('close', () => {
        closed = true;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
    const runtime = ManagedRuntime.make(
      imageLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        bucket: 'wallpapers',
        jpegQuality: 90,
        pngCompressionLevel: 6,
        webpQuality: 90,
      })
    );
    const abort = new AbortController();
    try {
      const pending = runtime.runPromise(
        ImageHealth.use((health) => health.check()),
        { signal: abort.signal }
      );
      void pending.catch(() => undefined);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 1000, interval: 10 });
      abort.abort();
      await expect(pending).rejects.toBeDefined();
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500, interval: 10 });
    } finally {
      abort.abort();
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);
