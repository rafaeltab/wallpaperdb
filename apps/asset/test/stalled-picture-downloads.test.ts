import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { access, chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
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
import { hdrToolchainDir, markQualifiedBuild } from './fixtures/hdr-tools.js';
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
      expect(failed.processingTimeout).toBeUndefined();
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
            pixels: { left: 24, top: 8, size: 48 },
            size: 512,
            maxOutputBytes: 5242880,
            maxOutputFrames: 1,
          })
        ).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ operation: 'crop-picture', bound: 'capacity' });
      expect(failed.processingTimeout).toBeUndefined();
      expect(await readdir(stagingDir)).toEqual([]);
      expect(stagedBudget.usedBytes()).toBe(0);
    } finally {
      bytes.destroy();
      await runtime.dispose();
    }
  });

  it('marks an inspection that times out after all bytes arrive as a processing timeout', async () => {
    const body = await chartSource(pq10);
    const stalled = await mkdtemp(join(tmpdir(), 'inspect-stalled-tools-'));
    const startedMarker = join(stalled, 'started');
    const inspectionTimeoutMs = 20000;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Length': body.length });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    await mkdir(join(stalled, 'bin'));
    await markQualifiedBuild(stalled);
    for (const tool of ['avifdec', 'avifenc', 'ffmpeg']) {
      await writeFile(
        join(stalled, 'bin', tool),
        `#!/bin/sh\n: > "${startedMarker}"\nexec /bin/sleep 1000\n`
      );
      await chmod(join(stalled, 'bin', tool), 0o755);
    }
    const runtime = ManagedRuntime.make(
      Layer.merge(
        sourceStorageLayer({
          endpoint: `http://127.0.0.1:${address.port}`,
          region: 'us-east-1',
          accessKeyId: 'test',
          secretAccessKey: 'test',
          bucket: 'stalled',
          inspectionTimeoutMs,
          stagingDir,
          hdrToolchainDir: stalled,
        }).pipe(Layer.provide(nativeWorkLayer())),
        TestClock.layer()
      )
    );
    try {
      const fiber = await runtime.runPromise(
        MandatoryInspection.use((intake) =>
          intake.inspect('cand_slow_tool', initialSourcePolicies.picture)
        ).pipe(Effect.forkDetach)
      );
      await expect
        .poll(
          () =>
            access(startedMarker).then(
              () => true,
              () => false
            ),
          { timeout: 10000 }
        )
        .toBe(true);
      await runtime.runPromise(TestClock.adjust(inspectionTimeoutMs));
      const exit = await runtime.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({
          operation: 'inspect-mandatory',
          bound: 'deadline',
          processingTimeout: true,
        });
      }
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(stalled, { recursive: true, force: true });
    }
  });
});
