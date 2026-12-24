import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WallpaperColorsExtractedCloudEventSchema } from '@wallpaperdb/events';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
  PostgresTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { recoverAnalysisInput } from '../src/adapters/events/index.js';
import { createApp } from '../src/app.js';
import { assetToken, bodyOf, controlledAsset, listen } from './fixtures/controlled-asset.js';
import { migrateMeasurements } from './fixtures/database.js';
import { measuredImage } from './fixtures/measurements.js';
import { serviceCompositionTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(S3TesterBuilder)
  .with(NatsTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();
const tester = new Tester()
  .withS3()
  .withS3Bucket('wallpapers')
  .withPostgres()
  .withNats((n) => n.withJetstream())
  .withStream('WALLPAPER')
  .withStream('ASSET');
let asset: Awaited<ReturnType<typeof controlledAsset>>;
let inbox: Awaited<ReturnType<typeof listen>>;
let app: FastifyInstance;
const notices: Record<string, unknown>[] = [];
let refusals = 1;
/** Containers start late and answer slowly on a busy machine. */
const patience = { timeout: 15000 };
const inboxToken = 'inbox-token';

const start = () =>
  createApp(
    {
      nodeEnv: 'test',
      port: 0,
      s3Endpoint: tester.getS3().endpoints.fromHost,
      s3AccessKeyId: tester.getS3().options.accessKey,
      s3SecretAccessKey: tester.getS3().options.secretKey,
      s3Bucket: 'wallpapers',
      s3Region: 'us-east-1',
      natsUrl: tester.nats.config.endpoints.fromHost,
      natsStream: 'WALLPAPER',
      assetStream: 'ASSET',
      otelServiceName: 'analysis-pipeline',
      analysis: {
        assetServiceUrl: asset.origin,
        serviceToken: assetToken,
        databaseUrl: tester.postgres.config.connectionStrings.fromHost,
        operatorNotification: { url: `${inbox.origin}/events`, token: inboxToken },
      },
    },
    { operatorRetryDelayMs: 2 }
  );
beforeAll(async () => {
  await tester.setup();
  await migrateMeasurements(tester.postgres.config.connectionStrings.fromHost);
  asset = await controlledAsset();
  inbox = await listen(async (request, response) => {
    const notice = JSON.parse(await bodyOf(request));
    // The first delivery is refused, so a notice only arrives through a retry.
    if (request.headers.authorization !== `Bearer ${inboxToken}` || refusals-- > 0) {
      response.writeHead(503).end();
      return;
    }
    notices.push(notice);
    response.writeHead(200).end();
  });
  app = await start();
}, 60000);
afterAll(async () => {
  await app?.close();
  await asset?.close();
  await inbox?.close();
  await tester.destroy();
});

const manager = async () => (await tester.nats.getConnection()).jetstreamManager();
async function offer(status = 200) {
  const id = randomUUID();
  const data = {
    assetId: `asset_${id}`,
    sourceId: `source_${id}`,
    purpose: 'wallpaper-colors',
    analysisInputId: `analysis_${id}`,
  };
  const input = {
    assetId: data.assetId,
    sourceId: data.sourceId,
    bytes: await readFile(new URL('./fixtures/prototype/red.png', import.meta.url)),
    status,
  };
  asset.inputs.set(data.analysisInputId, input);
  const publish = async () =>
    (await tester.nats.getJsClient()).publish(
      'asset.analysis-input.accepted',
      JSON.stringify({
        specversion: '1.0',
        source: 'https://wallpaperdb/asset',
        id: data.analysisInputId,
        type: 'asset.analysis-input.accepted',
        time: '2026-12-24T10:00:00.000Z',
        datacontenttype: 'application/json',
        data,
      })
    );
  await publish();
  return { ...data, input, publish };
}
async function colorsOf(sourceId: string) {
  const { state } = await (await manager()).streams.info('WALLPAPER');
  const found: unknown[] = [];
  for (let seq = state.first_seq; seq <= state.last_seq && state.messages > 0; seq++) {
    const message = await (await manager()).streams.getMessage('WALLPAPER', { seq });
    const { data } = WallpaperColorsExtractedCloudEventSchema.parse(message.json());
    if (data.schemaVersion === 2 && data.sourceId === sourceId) found.push(data);
  }
  return found;
}
async function idle() {
  await expect
    .poll(async () => {
      const info = await (await manager()).consumers.info(
        'ASSET',
        'color-extractor-analysis-input-consumer'
      );
      return info.num_pending + info.num_ack_pending;
    }, patience)
    .toBe(0);
}
const noticeOf = async (after: number) => {
  await expect.poll(() => notices.length, patience).toBe(after + 1);
  return notices[after];
};

it(
  'publishes the frozen measurements bound to the Asset and its first Default Source',
  serviceCompositionTests,
  async () => {
    const { assetId, sourceId } = await offer();
    await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
    const { measurements, originalSha256 } = measuredImage('red');
    const [data] = await colorsOf(sourceId);
    expect(data).toMatchObject({
      schemaVersion: 2,
      assetId,
      sourceId,
      provenance: { originalSha256 },
      measurements,
    });
    expect(JSON.stringify(data)).not.toMatch(/owner|bucket|storage/i);
  }
);

it(
  'replays recorded measurements after a restart and input expiry without reading bytes',
  serviceCompositionTests,
  async () => {
    const { analysisInputId, sourceId, input, publish } = await offer();
    await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
    const original = await colorsOf(sourceId);
    await idle();
    await app.close();
    input.status = 410;
    // Without the retained event or its deduplication entry, a replay has to publish again.
    await (await manager()).streams.delete('WALLPAPER');
    await (await manager()).streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    app = await start();
    await publish();
    await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
    expect(await colorsOf(sourceId)).toEqual(original);
    expect(
      asset.requests.filter((r) => r.id === analysisInputId && r.method === 'GET')
    ).toHaveLength(1);
  }
);

it(
  'quarantines an expired input at once, notifies the operator, and recovers on request',
  serviceCompositionTests,
  async () => {
    const seen = notices.length;
    const { analysisInputId, sourceId, input } = await offer(410);
    const notice = await noticeOf(seen);
    expect(notice).toMatchObject({
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
      applicationId: 'color-extractor',
      kind: 'color-analysis-quarantine',
      subject: 'asset.analysis-input.accepted',
      reason: 'unavailable',
      sequence: expect.any(Number),
    });
    expect(asset.requests.filter((r) => r.id === analysisInputId)).toHaveLength(1);
    expect(await colorsOf(sourceId)).toEqual([]);
    input.status = 200;
    await recoverAnalysisInput({
      url: tester.nats.config.endpoints.fromHost,
      stream: 'ASSET',
      sequence: Number(notice?.sequence),
    });
    await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
  }
);

it('stops after three attempts at an unavailable Asset and notifies the operator', {
  ...serviceCompositionTests,
  timeout: 30000,
}, async () => {
  const seen = notices.length;
  const { analysisInputId, sourceId } = await offer(503);
  expect(await noticeOf(seen)).toMatchObject({ reason: 'exhausted' });
  expect(asset.requests.filter((r) => r.id === analysisInputId)).toHaveLength(3);
  expect(await colorsOf(sourceId)).toEqual([]);
});

it('drops the analysis of a deleted Asset without an alarm', serviceCompositionTests, async () => {
  const seen = notices.length;
  const { sourceId } = await offer(403);
  await idle();
  expect(await colorsOf(sourceId)).toEqual([]);
  expect(notices).toHaveLength(seen);
});

it('quarantines an invalid analysis input', serviceCompositionTests, async () => {
  const seen = notices.length;
  await (await tester.nats.getJsClient()).publish('asset.analysis-input.accepted', '{}');
  expect(await noticeOf(seen)).toMatchObject({ reason: 'invalid' });
});

it(
  'gives up on a notice after ten refusals and keeps quarantined uploads out of the inbox',
  serviceCompositionTests,
  async () => {
    const seen = notices.length;
    const js = await tester.nats.getJsClient();
    await js.publish('wallpaper.uploaded', '{}');
    refusals = 10;
    await js.publish('asset.analysis-input.accepted', '{}');
    await expect.poll(() => refusals, patience).toBe(0);
    await js.publish('asset.analysis-input.accepted', '{"next":true}');
    const notice = await noticeOf(seen);
    const { state } = await (await manager()).streams.info('COLOR_EXTRACTOR_QUARANTINE');
    expect(notice).toMatchObject({ reason: 'invalid', sequence: state.last_seq });
  }
);
