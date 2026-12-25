import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { AssetAnalysisInputAcceptedCloudEventSchema } from '@wallpaperdb/events/schemas';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { analysisInputPostgresLayer } from '../src/adapters/analysis-inputs/index.js';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import {
  AnalysisInputPublisherHealth,
  analysisInputPublisherLayer,
  natsEventsLayer,
} from '../src/adapters/events/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import {
  AnalysisInputOutbox,
  analysisInputsLayer,
} from '../src/capabilities/analysis-inputs/index.js';
import { Cleanup, cleanupLayer } from '../src/capabilities/cleanup/index.js';
import { SourceBytes, SourceStore } from '../src/capabilities/sources/index.js';
import { analysisHttp, analysisToken } from './fixtures/analysis-http.js';
import { activateAs } from './fixtures/authority.js';
import { limitedSourceStorage } from './fixtures/native.js';
import { sourcesHarness } from './fixtures/sources-harness.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { serviceCompositionTests } from './helpers/tags.js';

/** Larger than Linux's biggest receive (32 MiB) and send (4 MiB) buffers together, so an unread
 * response keeps its transfer open. */
const unbufferedBytes = 48 * 1024 * 1024;
const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(S3TesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester()
  .withS3()
  .withS3Bucket('analysis-private')
  .withNats((n) => n.withJetstream())
  .withStream('ASSET');
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
let stack: Awaited<ReturnType<typeof start>>;

async function start() {
  const s3 = tester.getS3();
  const options = {
    databaseUrl: container.getConnectionUri(),
    maxAttempts: 3,
    retryDelayMs: 1,
    leaseMs: 1000,
  };
  const storage = limitedSourceStorage({
    endpoint: s3.endpoints.fromHost,
    region: 'us-east-1',
    accessKeyId: s3.options.accessKey,
    secretAccessKey: s3.options.secretKey,
    bucket: 'analysis-private',
  });
  const persistence = sourcePostgresLayer(options);
  const inputs = analysisInputPostgresLayer(options);
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      persistence,
      storage,
      inputs,
      cleanupLayer.pipe(Layer.provide(Layer.merge(cleanupPostgresLayer(options), storage)))
    )
  );
  const app = await analysisHttp(
    analysisInputsLayer().pipe(Layer.provide(Layer.mergeAll(inputs, persistence, storage)))
  );
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const sources = sourcesHarness(
    await runtime.runPromise(SourceStore),
    await runtime.runPromise(SourceBytes)
  );
  return {
    runtime,
    sources,
    read: (id: string) =>
      fetch(`${origin}/internal/analysis-inputs/${id}`, {
        headers: { authorization: `Bearer ${analysisToken}` },
      }),
    cleanup: () => runtime.runPromise(Cleanup.use((cleanup) => cleanup.run(100))),
    close: async () => {
      await app.close();
      await sources.dispose();
      await runtime.dispose();
    },
  };
}
beforeAll(async () => {
  [container] = await Promise.all([
    new PostgreSqlContainer('postgres:16-alpine').start(),
    tester.setup(),
  ]);
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrateAsset(pool);
  await activateAs(container, 'revision-1');
  stack = await start();
}, 60000);
afterAll(async () => {
  await stack?.close();
  await closePool?.();
  await container?.stop();
  await tester.destroy();
});

async function acceptFirst(content: string) {
  const assetId = `asset_${randomUUID()}`;
  await pool.query(
    "INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner')",
    [assetId]
  );
  const sourceId = await stack.sources.accept(assetId, content, { operation: 'add' }, '0');
  const { rows } = await pool.query('SELECT id FROM analysis_inputs WHERE asset_id = $1', [
    assetId,
  ]);
  return { assetId, sourceId, analysisInputId: String(rows[0].id) };
}
const replace = (assetId: string, targetSourceId: string) =>
  stack.sources.accept(assetId, 'replacement', { operation: 'replace-one', targetSourceId }, '1');
const expire = async (sourceId: string) => {
  await pool.query('UPDATE immutable_sources SET evidence_expires_at = now() WHERE id = $1', [
    sourceId,
  ]);
  await pool.query('UPDATE source_cleanup SET due_at = now() WHERE id = $1', [
    `source:${sourceId}`,
  ]);
};

it(
  'publishes each first Default once and keeps serving its bytes after a replacement',
  serviceCompositionTests,
  async () => {
    const first = await acceptFirst('first-default');
    await replace(first.assetId, first.sourceId);
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'ASSET',
      serviceName: 'analysis-composition',
      outboxPollMs: 10,
    };
    const publisher = ManagedRuntime.make(
      analysisInputPublisherLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(analysisInputPostgresLayer({ databaseUrl: container.getConnectionUri() }))
      )
    );
    try {
      const health = await publisher.runPromise(AnalysisInputPublisherHealth);
      await expect.poll(() => Effect.runPromise(health.check())).toBe(true);
      const outbox = await stack.runtime.runPromise(AnalysisInputOutbox);
      expect(await Effect.runPromise(outbox.pending(10))).toEqual([]);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      expect((await manager.streams.info('ASSET')).state.messages).toBe(1);
      const message = await manager.streams.getMessage('ASSET', {
        last_by_subj: 'asset.analysis-input.accepted',
      });
      const event = AssetAnalysisInputAcceptedCloudEventSchema.parse(message.json());
      expect(event).toMatchObject({
        id: first.analysisInputId,
        source: 'https://wallpaperdb/asset',
        data: { ...first, purpose: 'wallpaper-colors' },
      });
      expect(JSON.stringify(event)).not.toMatch(/bucket|layout|storage|owner/i);
    } finally {
      await publisher.dispose();
    }
    const response = await stack.read(first.analysisInputId);
    expect(response.headers.get('x-source-id')).toBe(first.sourceId);
    expect(await response.text()).toBe('first-default');
  }
);

it(
  'lets an accepted transfer finish past expiry, then reclaims the bytes and refuses the input',
  serviceCompositionTests,
  async () => {
    const content = 'x'.repeat(unbufferedBytes);
    const first = await acceptFirst(content);
    await replace(first.assetId, first.sourceId);
    const response = await stack.read(first.analysisInputId);
    expect(response.status).toBe(200);
    await expire(first.sourceId);
    await stack.cleanup();
    const status = async () =>
      (
        await pool.query('SELECT status FROM source_cleanup WHERE id = $1', [
          `source:${first.sourceId}`,
        ])
      ).rows[0].status;
    expect(await status()).toBe('pending');
    expect(await response.text()).toBe(content);
    await expect
      .poll(async () => {
        await stack.cleanup();
        return status();
      })
      .toBe('completed');
    expect((await stack.read(first.analysisInputId)).status).toBe(410);
  }
);

it(
  'stops protecting bytes when the caller cancels its transfer',
  serviceCompositionTests,
  async () => {
    const first = await acceptFirst('y'.repeat(unbufferedBytes));
    const response = await stack.read(first.analysisInputId);
    const protections = async () =>
      (await pool.query('SELECT id FROM source_reads WHERE source_id = $1', [first.sourceId])).rows
        .length;
    expect(await protections()).toBe(1);
    await response.body?.cancel();
    await expect.poll(protections).toBe(0);
  }
);

it(
  'ends access when the Asset is deleted, before its bytes are gone',
  serviceCompositionTests,
  async () => {
    const first = await acceptFirst('deleted');
    await pool.query('UPDATE owned_assets SET deleted_at = now() WHERE id = $1', [first.assetId]);
    expect((await stack.read(first.analysisInputId)).status).toBe(403);
  }
);

it('treats bytes that storage lost as terminal', serviceCompositionTests, async () => {
  const first = await acceptFirst('lost');
  await tester.s3.getS3Client().send(
    new (await import('@aws-sdk/client-s3')).DeleteObjectCommand({
      Bucket: 'analysis-private',
      Key: `asset-layout-1/assets/${first.assetId}/sources/${first.sourceId}/original`,
    })
  );
  expect((await stack.read(first.analysisInputId)).status).toBe(410);
});
