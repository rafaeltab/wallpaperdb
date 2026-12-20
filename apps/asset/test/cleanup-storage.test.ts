import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { limitedSourceStorage } from './fixtures/native.js';
import { SourceBytes } from '../src/capabilities/sources/index.js';
import { CleanupBytes } from '../src/capabilities/cleanup/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('cleanup-private');
beforeAll(() => tester.setup(), 60000);
afterAll(() => tester.destroy());

it(
  'does not acknowledge permanent reclamation before an already consumed conditional PUT is fenced',
  drivenAdapterIntegrationTests,
  async () => {
    const s3 = tester.getS3(),
      upstream = new URL(s3.endpoints.fromHost);
    let entered!: () => void,
      rejectEntered!: (cause: unknown) => void,
      release = () => {};
    const consuming = new Promise<void>((resolve, reject) => {
      entered = resolve;
      rejectEntered = reject;
    });
    let held = false;
    const proxy = createServer(async (incoming, outgoing) => {
      if (!held && incoming.method === 'PUT' && incoming.headers['if-none-match'] === '*') {
        held = true;
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const forwarded = request(
          {
            hostname: upstream.hostname,
            port: upstream.port,
            path: incoming.url,
            method: incoming.method,
            headers: { ...incoming.headers, expect: '100-continue' },
            signal: AbortSignal.timeout(5000),
          },
          (response) => {
            outgoing.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(outgoing);
          }
        );
        forwarded.on('error', (cause) => {
          rejectEntered(cause);
          outgoing.destroy();
        });
        forwarded.once('continue', () => {
          forwarded.write(body.subarray(0, -1));
          release = () => forwarded.end(body.subarray(-1));
          entered();
        });
        forwarded.flushHeaders();
      } else {
        const forwarded = request(
          {
            hostname: upstream.hostname,
            port: upstream.port,
            path: incoming.url,
            method: incoming.method,
            headers: incoming.headers,
          },
          (response) => {
            outgoing.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(outgoing);
          }
        );
        forwarded.on('error', () => outgoing.destroy());
        incoming.pipe(forwarded);
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy');
    const runtime = ManagedRuntime.make(
      limitedSourceStorage({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket: 'cleanup-private',
        reclamationTimeoutMs: 1000,
      })
    );
    const bytes = new Uint8Array([2, 4, 6, 8]),
      digest = createHash('sha256').update(bytes).digest('hex');
    const pending = runtime.runPromise(
      SourceBytes.use((storage) => Effect.exit(storage.put('consumed-put', bytes, digest)))
    );
    try {
      await consuming;
      const reclaimed = await runtime.runPromise(
        CleanupBytes.use((cleanup) =>
          Effect.exit(cleanup.reclaim({ kind: 'candidate', candidateId: 'consumed-put' }))
        )
      );
      release();
      const put = await pending;
      expect(reclaimed._tag).toBe('Success');
      expect(put._tag).toBe('Failure');
      const head = await tester.s3.getS3Client().send(
        new HeadObjectCommand({
          Bucket: 'cleanup-private',
          Key: 'asset-layout-1/private/candidates/consumed-put/input',
        })
      );
      expect(head.ContentLength).toBe(0);
      expect(head.Metadata).toEqual({ reclaimed: 'true' });
      console.info(
        JSON.stringify({
          qualification:
            'Seaweed 4.47 conditional PUT after HTTP100Continue with last body byte held',
          reclamation: reclaimed._tag,
          putAfterReclamation: put._tag,
        })
      );
    } finally {
      release();
      await pending;
      await runtime.dispose();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
);

it.each(['upload', 'prepare'] as const)(
  'fences a real delayed %s and reconciles a lost reclamation response across both candidate paths',
  drivenAdapterIntegrationTests,
  async (phase) => {
    const s3 = tester.getS3();
    const upstream = new URL(s3.endpoints.fromHost);
    let entered!: () => void,
      release = () => {};
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let delayed = false;
    let lost = false;
    let reconciled = false;
    const candidateId = `delayed-${phase}`,
      sourceId = `late-${phase}`;
    const inputSuffix = `/candidates/${candidateId}/input`;
    const proxy = createServer((incoming, outgoing) => {
      const path = incoming.url?.split('?')[0];
      const isInput = path?.endsWith(inputSuffix);
      if (lost && isInput && incoming.method === 'HEAD') reconciled = true;
      const forward = () => {
        const forwarded = request(
          {
            hostname: upstream.hostname,
            port: upstream.port,
            path: incoming.url,
            method: incoming.method,
            headers: incoming.headers,
          },
          (response) => {
            if (
              isInput &&
              incoming.headers['x-amz-meta-reclaimed'] === 'true' &&
              response.statusCode === 200 &&
              !reconciled
            ) {
              lost = true;
              response.resume();
              response.once('end', () => outgoing.destroy());
            } else {
              outgoing.writeHead(response.statusCode ?? 502, response.headers);
              response.pipe(outgoing);
            }
          }
        );
        forwarded.on('error', () => outgoing.destroy());
        incoming.pipe(forwarded);
      };
      const suffix = phase === 'upload' ? inputSuffix : `/sources/${sourceId}/original`;
      if (
        !delayed &&
        incoming.method === 'PUT' &&
        incoming.headers['if-none-match'] === '*' &&
        path?.endsWith(suffix)
      ) {
        delayed = true;
        release = forward;
        entered();
      } else forward();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy');
    const runtime = ManagedRuntime.make(
      limitedSourceStorage({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket: 'cleanup-private',
      })
    );
    const bytes = new Uint8Array([8, 7, 6, 5]),
      digest = createHash('sha256').update(bytes).digest('hex');
    const facts = {
      digest,
      byteLength: 4,
      model: 'sdr-png',
      mimeType: 'image/png',
      width: 2,
      height: 2,
    };
    let pending: Promise<unknown> | undefined;
    try {
      const canonicalKey = `asset-layout-1/private/candidates/${candidateId}/canonical`;
      await tester.s3
        .getS3Client()
        .send(new PutObjectCommand({ Bucket: 'cleanup-private', Key: canonicalKey, Body: bytes }));
      if (phase === 'prepare')
        await runtime.runPromise(
          SourceBytes.use((storage) => storage.put(candidateId, bytes, digest))
        );
      pending = runtime.runPromise(
        SourceBytes.use((storage) =>
          phase === 'upload'
            ? storage.put(candidateId, bytes, digest)
            : storage.prepare(candidateId, sourceId, 'asset', facts)
        )
      );
      void pending.catch(() => undefined);
      await held;
      await runtime.runPromise(
        CleanupBytes.use((cleanup) => cleanup.reclaim({ kind: 'candidate', candidateId }))
      );
      await runtime.runPromise(
        CleanupBytes.use((cleanup) =>
          cleanup.reclaim({ kind: 'source', assetId: 'asset', sourceId })
        )
      );
      expect(reconciled).toBe(true);
      release();
      await expect(pending).rejects.toBeDefined();
      for (const key of [
        canonicalKey,
        `asset-layout-1/private/candidates/${candidateId}/input`,
        `asset-layout-1/assets/asset/sources/${sourceId}/original`,
      ]) {
        const head = await tester.s3
          .getS3Client()
          .send(new HeadObjectCommand({ Bucket: 'cleanup-private', Key: key }));
        expect(head.ContentLength).toBe(0);
        expect(head.Metadata).toEqual({ reclaimed: 'true' });
      }
      expect(
        await runtime.runPromise(
          Effect.exit(SourceBytes.use((storage) => storage.read(sourceId, 'asset')))
        )
      ).toMatchObject({ _tag: 'Failure' });
    } finally {
      release();
      await pending?.catch(() => undefined);
      await runtime.dispose();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
);

it.each([
  { name: 'nonempty marker', bytes: new Uint8Array([5]), metadata: { reclaimed: 'true' } },
  { name: 'empty unmarked object', bytes: new Uint8Array(), metadata: undefined },
])(
  'keeps reclamation retryable after a denied write leaves an $name',
  drivenAdapterIntegrationTests,
  async ({ name, bytes, metadata }) => {
    const s3 = tester.getS3();
    const upstream = new URL(s3.endpoints.fromHost);
    const target = {
      kind: 'source' as const,
      assetId: 'asset',
      sourceId: name.replaceAll(' ', '-'),
    };
    const key = `asset-layout-1/assets/asset/sources/${target.sourceId}/original`;
    const bucket = 'cleanup-private';
    const client = tester.s3.getS3Client();
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bytes,
        Metadata: metadata,
      })
    );
    let denyFence = true;
    const proxy = createServer((incoming, outgoing) => {
      if (
        denyFence &&
        incoming.method === 'PUT' &&
        incoming.headers['x-amz-meta-reclaimed'] === 'true'
      ) {
        incoming.resume();
        outgoing.writeHead(403, { 'content-type': 'application/xml' });
        outgoing.end('<Error><Code>AccessDenied</Code><Message>Fence denied</Message></Error>');
        return;
      }
      const forwarded = request(
        {
          hostname: upstream.hostname,
          port: upstream.port,
          path: incoming.url,
          method: incoming.method,
          headers: incoming.headers,
        },
        (response) => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        }
      );
      forwarded.on('error', () => outgoing.destroy());
      incoming.pipe(forwarded);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy');
    const runtime = ManagedRuntime.make(
      limitedSourceStorage({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket,
      })
    );
    const reclaim = CleanupBytes.use((cleanup) => cleanup.reclaim(target));
    try {
      const failure = await runtime.runPromise(Effect.flip(reclaim));
      expect(failure.operation).toBe('reclaim');
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      expect(head.ContentLength).toBe(bytes.length);

      denyFence = false;
      await runtime.runPromise(reclaim);
      const fenced = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      expect(fenced.ContentLength).toBe(0);
      expect(fenced.Metadata).toEqual({ reclaimed: 'true' });
    } finally {
      await runtime.dispose();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
);

it(
  'bounds an unopened consumer and reports storage stream closure after cancellation or EOF',
  drivenAdapterIntegrationTests,
  async () => {
    const s3 = tester.getS3();
    const runtime = ManagedRuntime.make(
      limitedSourceStorage({
        endpoint: s3.endpoints.fromHost,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket: 'cleanup-private',
      })
    );
    const bytes = new Uint8Array([5, 6, 7, 8]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const storage = yield* SourceBytes;
          yield* storage.put('read-input', bytes, digest);
          yield* storage.prepare('read-input', 'read-source', 'read-asset', {
            digest,
            byteLength: 4,
            model: 'sdr-png',
            mimeType: 'image/png',
            width: 2,
            height: 2,
          });
          // The lifetime also bounds opening the stream, so it must outlast a slow GET under load.
          const idle = yield* storage.read('read-source', 'read-asset', 1000);
          yield* idle.closed.pipe(Effect.timeout('5 seconds'));
          const cancelled = yield* storage.read('read-source', 'read-asset', 1000);
          yield* cancelled.close();
          yield* cancelled.closed.pipe(Effect.timeout('2 seconds'));
          const eof = yield* storage.read('read-source', 'read-asset', 1000);
          const chunks: Uint8Array[] = [];
          yield* Effect.promise(async () => {
            for await (const chunk of eof.bytes) chunks.push(chunk);
          });
          yield* eof.closed.pipe(Effect.timeout('2 seconds'));
          expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'reclaims exact bytes replayably and fences a late conditional write without touching a newer identity',
  drivenAdapterIntegrationTests,
  async () => {
    const s3 = tester.getS3();
    const runtime = ManagedRuntime.make(
      limitedSourceStorage({
        endpoint: s3.endpoints.fromHost,
        region: 'us-east-1',
        accessKeyId: s3.options.accessKey,
        secretAccessKey: s3.options.secretKey,
        bucket: 'cleanup-private',
      })
    );
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const storage = yield* SourceBytes;
          const cleanup = yield* CleanupBytes;
          yield* storage.put('old', bytes, digest);
          yield* storage.put('new', bytes, digest);
          yield* cleanup.reclaim({ kind: 'candidate', candidateId: 'old' });
          yield* cleanup.reclaim({ kind: 'candidate', candidateId: 'old' });
          expect(yield* Effect.exit(storage.put('old', bytes, digest))).toMatchObject({
            _tag: 'Failure',
          });
          // An absent reserved identity must also fence a write that has not reached storage yet.
          yield* cleanup.reclaim({ kind: 'source', assetId: 'asset', sourceId: 'late' });
          expect(
            yield* Effect.exit(
              storage.prepare('new', 'late', 'asset', {
                model: 'sdr-png',
                mimeType: 'image/png',
                width: 2,
                height: 2,
                byteLength: 4,
                digest,
              })
            )
          ).toMatchObject({ _tag: 'Failure' });
          yield* storage.prepare('new', 'new', 'asset', {
            model: 'sdr-png',
            mimeType: 'image/png',
            width: 2,
            height: 2,
            byteLength: 4,
            digest,
          });
          const original = yield* storage.read('new', 'asset');
          const chunks: Uint8Array[] = [];
          yield* Effect.promise(async () => {
            for await (const chunk of original.bytes) chunks.push(chunk);
          });
          yield* original.close();
          expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);
