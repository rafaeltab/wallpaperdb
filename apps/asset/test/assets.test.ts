import { createServer } from 'node:http';
import { Effect, ManagedRuntime } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { AssetReader, PictureAuthority } from '../src/capabilities/delivery/index.js';
import { pictureAuthorityLayer, s3AssetsLayer } from '../src/adapters/assets/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

async function bytes(body: AsyncIterable<Uint8Array>) {
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('production asset adapters', drivenAdapterIntegrationTests, () => {
  it.each(['close', 'iterator return'] as const)(
    'releases the S3 connection when a checksum-wrapped body is cancelled by %s',
    async (cancel) => {
      let disconnected = false;
      const server = createServer((_request, response) => {
        response.once('close', () => {
          disconnected = true;
        });
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'x-amz-checksum-sha256': 'unused-until-the-body-finishes',
        });
        response.write(Buffer.from([4]));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      const runtime = ManagedRuntime.make(
        s3AssetsLayer({
          endpoint: `http://127.0.0.1:${address.port}`,
          region: 'us-east-1',
          accessKeyId: 'key',
          secretAccessKey: 'secret',
          bucket: 'assets',
        })
      );
      try {
        const body = await runtime.runPromise(
          Effect.flatMap(AssetReader, (reader) =>
            reader.read({ storageBucket: 'assets', storageKey: 'cancelled' })
          )
        );
        if (!body) throw new Error('expected stream');
        if (cancel === 'close') body.close();
        else {
          for await (const chunk of body) {
            expect(chunk).toEqual(Buffer.from([4]));
            break;
          }
        }
        await vi.waitFor(() => expect(disconnected).toBe(true));
      } finally {
        await runtime.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  it('holds storage admission until an open body closes and interrupts stalled bodies', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.write(Buffer.from([4]));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing port');
    const runtime = ManagedRuntime.make(
      s3AssetsLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
        bucket: 'assets',
        readTimeoutMs: 200,
        maxConcurrentReads: 1,
      })
    );
    const read = Effect.flatMap(AssetReader, (reader) =>
      reader.read({ storageBucket: 'assets', storageKey: 'stalled' })
    );
    try {
      const body = await runtime.runPromise(read);
      if (!body) throw new Error('expected stream');
      await expect(runtime.runPromise(read)).rejects.toMatchObject({
        operation: 'storage_capacity',
      });
      await expect(bytes(body)).rejects.toThrow('Storage read interrupted');
      const second = await runtime.runPromise(read);
      expect(second).not.toBeNull();
      second?.close();
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts storage requests that stall before response headers', async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing port');
    const runtime = ManagedRuntime.make(
      s3AssetsLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
        bucket: 'assets',
        readTimeoutMs: 50,
      })
    );
    try {
      await expect(
        runtime.runPromise(
          Effect.flatMap(AssetReader, (reader) =>
            reader.read({ storageBucket: 'assets', storageKey: 'stalled' })
          ).pipe(Effect.timeout('1 second'))
        )
      ).rejects.toMatchObject({ _tag: 'DeliveryUnavailable', operation: 'read_asset' });
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses authoritative availability and fails closed for unexpected responses', async () => {
    let status = 204;
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization ?? '');
      res.writeHead(status).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      const layer = pictureAuthorityLayer({
        origin: `http://127.0.0.1:${address.port}`,
        token: 'private-token',
        timeoutMs: 1000,
      });
      const check = Effect.flatMap(PictureAuthority, (a) => a.isAvailable('pic_1')).pipe(
        Effect.provide(layer)
      );
      expect(await Effect.runPromise(check)).toBe(true);
      status = 404;
      expect(await Effect.runPromise(check)).toBe(false);
      status = 500;
      await expect(Effect.runPromise(check)).rejects.toMatchObject({ _tag: 'DeliveryUnavailable' });
      expect(seen).toEqual([
        'Bearer private-token',
        'Bearer private-token',
        'Bearer private-token',
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
