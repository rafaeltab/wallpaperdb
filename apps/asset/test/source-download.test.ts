import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import { SourceBytes } from '../src/capabilities/sources/index.js';
import { limitedSourceStorage } from './fixtures/native.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const payload = Buffer.alloc(262144, 81);

/** Opens an original that object storage serves with a checksum header, answered by `serve`. */
async function openChecksummed(serve: (response: ServerResponse) => void, checksummed = payload) {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'content-length': payload.length,
      'x-amz-checksum-sha256': createHash('sha256').update(checksummed).digest('base64'),
    });
    serve(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  // The default five-minute read lifetime outlasts every test here, so it cannot end a read.
  const runtime = ManagedRuntime.make(
    limitedSourceStorage({
      endpoint: `http://127.0.0.1:${address.port}`,
      region: 'us-east-1',
      accessKeyId: 'test',
      secretAccessKey: 'test',
      bucket: 'source-download',
    })
  );
  const stop = async () => {
    await runtime.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    const read = await runtime.runPromise(
      SourceBytes.use((storage) => storage.read('source', 'asset'))
    );
    return { read, runtime, stop };
  } catch (cause) {
    await stop();
    throw cause;
  }
}

async function collect(bytes: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of bytes) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('checksummed source downloads', {
  ...drivenAdapterIntegrationTests,
  timeout: 10000,
}, () => {
  it('ends the read when the download fails', async () => {
    let failDownload = () => {};
    const { read, runtime, stop } = await openChecksummed((response) => {
      response.write(payload.subarray(0, 1));
      failDownload = () => response.destroy();
    });
    try {
      failDownload();
      await expect(collect(read.bytes)).rejects.toThrow('aborted');
      await runtime.runPromise(read.closed);
    } finally {
      await stop();
    }
  });

  it('closes the storage connection when the read closes', async () => {
    let downloadClosed: Promise<void> | undefined;
    const { read, runtime, stop } = await openChecksummed((response) => {
      response.write(payload.subarray(0, 1));
      downloadClosed = new Promise((resolve) => response.once('close', resolve));
    });
    try {
      await runtime.runPromise(read.close());
      await expect(downloadClosed).resolves.toBeUndefined();
    } finally {
      await stop();
    }
  });

  it('delivers every byte of a completed download', async () => {
    const { read, runtime, stop } = await openChecksummed((response) => response.end(payload));
    try {
      expect((await collect(read.bytes)).equals(payload)).toBe(true);
      await runtime.runPromise(read.closed);
    } finally {
      await stop();
    }
  });

  it('rejects a completed download whose bytes do not match its checksum', async () => {
    const { read, stop } = await openChecksummed(
      (response) => response.end(payload),
      Buffer.alloc(payload.length, 82)
    );
    try {
      await expect(collect(read.bytes)).rejects.toThrow('Checksum mismatch');
    } finally {
      await stop();
    }
  });
});
