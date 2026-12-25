import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import {
  createStagedByteBudget,
  pictureCropLayer,
  sourceStorageLayer,
} from '../src/adapters/sources/index.js';
import {
  initialSourcePolicies,
  MandatoryInspection,
  PictureCrop,
} from '../src/capabilities/sources/index.js';
import { chartSource, pq10 } from './fixtures/hdr-processing.js';
import { hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let stagingDir: string;
beforeEach(async () => {
  stagingDir = await mkdtemp(join(tmpdir(), 'stalled-download-'));
});
afterEach(() => rm(stagingDir, { recursive: true, force: true }));

/** Storage that stops halfway through a picture says nothing about the picture. */
describe('pictures whose download stalls', drivenAdapterIntegrationTests, () => {
  it.each([
    { stalled: 'first', whole: 0 },
    { stalled: 'second', whole: 1 },
  ])('calls an inspection busy when its $stalled read stalls', async ({ whole }) => {
    const body = await chartSource(pq10);
    let reads = 0;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Length': body.length });
      if (reads++ < whole) response.end(body);
      else response.write(body.subarray(0, body.length / 2));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const runtime = ManagedRuntime.make(
      sourceStorageLayer({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        bucket: 'stalled',
        inspectionTimeoutMs: 3000,
        stagingDir,
        hdrToolchainDir,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    try {
      const failed = await runtime.runPromise(
        MandatoryInspection.use((intake) =>
          intake.inspect('cand_stalled', initialSourcePolicies.wallpaper)
        ).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ operation: 'inspect-mandatory', bound: 'capacity' });
      expect(reads).toBe(whole + 1);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('calls a crop busy when its picture stops arriving', async () => {
    const body = await chartSource(pq10);
    const stagedBudget = createStagedByteBudget(268435456);
    const runtime = ManagedRuntime.make(
      pictureCropLayer({ timeoutMs: 1000, stagedBudget, stagingDir, hdrToolchainDir }).pipe(
        Layer.provide(nativeWorkLayer())
      )
    );
    const bytes = new Readable({ read() {} });
    bytes.push(body.subarray(0, body.length / 2));
    try {
      const failed = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes,
            facts: {
              model: 'hdr-pq-avif',
              mimeType: 'image/avif',
              width: 96,
              height: 64,
              hasAlpha: false,
              orientation: 1,
              byteLength: body.length,
              digest: createHash('sha256').update(body).digest('hex'),
            },
            region: { x: 0.25, y: 0.125, width: 0.5, height: 0.75 },
            size: 512,
            maxOutputBytes: 5242880,
          })
        ).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ operation: 'crop-picture', bound: 'capacity' });
      expect(await readdir(stagingDir)).toEqual([]);
      expect(stagedBudget.usedBytes()).toBe(0);
    } finally {
      bytes.destroy();
      await runtime.dispose();
    }
  });
});
