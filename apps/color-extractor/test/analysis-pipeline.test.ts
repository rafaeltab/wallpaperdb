import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backfillPageSchema } from '@wallpaperdb/backfill';
import { WallpaperColorsExtractedCloudEventSchema } from '@wallpaperdb/events';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runOperator } from '../scripts/operator.js';
import { createApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { assetToken, bodyOf, controlledAsset, listen } from './fixtures/controlled-asset.js';
import { migrateMeasurements } from './fixtures/database.js';
import { assetCapabilities, wallpaperDeleted } from './fixtures/deletion-events.js';
import { measuredImage } from './fixtures/measurements.js';
import { serviceCompositionTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();
const tester = new Tester()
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
const backfillToken = 'gateway-backfill-token-of-more-than-32-characters';

const configuration = (): Config => ({
  nodeEnv: 'test',
  port: 0,
  natsUrl: tester.nats.config.endpoints.fromHost,
  natsStream: 'WALLPAPER',
  assetStream: 'ASSET',
  otelServiceName: 'analysis-pipeline',
  gatewayBackfillServiceToken: backfillToken,
  analysis: {
    assetServiceUrl: asset.origin,
    serviceToken: assetToken,
    databaseUrl: tester.postgres.config.connectionStrings.fromHost,
    operatorNotification: { url: `${inbox.origin}/events`, token: inboxToken },
  },
});
const start = () => createApp(configuration(), { operatorRetryDelayMs: 2 });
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
  await tester.postgres.query(
    `INSERT INTO deleted_assets VALUES
      ('asset_swept', now() - interval '28 days'), ('asset_recent', now() - interval '27 days')`
  );
  app = await start();
}, 60000);
afterAll(async () => {
  await app?.close();
  await asset?.close();
  await inbox?.close();
  await tester.destroy();
});

const manager = async () => (await tester.nats.getConnection()).jetstreamManager();
async function offer(status = 200, id: string = randomUUID()) {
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
const announce = async (event: ReturnType<typeof wallpaperDeleted | typeof assetCapabilities>) =>
  (await tester.nats.getJsClient()).publish(event.type, JSON.stringify(event));
const measuredAssets = async () =>
  (
    await tester.postgres.query<{ asset_id: string }>('SELECT asset_id FROM color_measurements')
  ).map((row) => row.asset_id);
const isDeleted = async (assetId: string) =>
  (await tester.postgres.query('SELECT 1 FROM deleted_assets WHERE asset_id = $1', [assetId]))
    .length > 0;
async function colorsOf(sourceId: string) {
  const { state } = await (await manager()).streams.info('WALLPAPER');
  const found: unknown[] = [];
  for (let seq = state.first_seq; seq <= state.last_seq && state.messages > 0; seq++) {
    const message = await (await manager()).streams.getMessage('WALLPAPER', { seq });
    if (message.subject !== 'wallpaper.colors.extracted') continue;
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
const recover = (sequence: unknown) =>
  runOperator(['recover', '--sequence', String(sequence)], configuration());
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
      revision: 1,
      provenance: { originalSha256 },
      measurements,
    });
    expect(JSON.stringify(data)).not.toMatch(/owner|bucket|storage/i);
  }
);

it('serves Gateway the same facts that it published', serviceCompositionTests, async () => {
  const { assetId, sourceId } = await offer();
  await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
  const response = await app.inject({
    method: 'POST',
    url: '/internal/backfill/asset-colors',
    headers: { authorization: `Bearer ${backfillToken}` },
    payload: { limit: 200 },
  });
  expect(response.statusCode).toBe(200);
  const { entities } = backfillPageSchema.parse(response.json());
  const [published] = await colorsOf(sourceId);
  expect(entities.find(({ id }) => id === assetId)).toEqual({
    id: assetId,
    revision: 1,
    snapshot: { ...Object(published), measuredAt: expect.any(String) },
  });
});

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
    await recover(notice?.sequence);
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
  'gives up on a notice after ten refusals and continues delivering later notices',
  serviceCompositionTests,
  async () => {
    const seen = notices.length;
    const js = await tester.nats.getJsClient();
    refusals = 10;
    await js.publish('asset.analysis-input.accepted', '{}');
    await expect.poll(() => refusals, patience).toBe(0);
    await js.publish('asset.analysis-input.accepted', '{"next":true}');
    const notice = await noticeOf(seen);
    const { state } = await (await manager()).streams.info('COLOR_EXTRACTOR_QUARANTINE');
    expect(notice).toMatchObject({ reason: 'invalid', sequence: state.last_seq });
  }
);

it(
  'forgets a deleted Asset, and measures nothing for a repeated or late input',
  serviceCompositionTests,
  async () => {
    const seen = notices.length;
    const [deleted, ended, live] = [await offer(), await offer(), await offer()];
    for (const { sourceId } of [deleted, ended, live])
      await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
    await announce(assetCapabilities(live.assetId, false));
    for (let time = 0; time < 2; time++) {
      await announce(wallpaperDeleted(deleted.assetId));
      await announce(assetCapabilities(ended.assetId, true));
    }
    for (const { assetId } of [deleted, ended])
      await expect.poll(() => isDeleted(assetId), patience).toBe(true);
    // Asset still serves these bytes, so only Color Extractor's own memory can stop them.
    for (const { publish } of [deleted, ended, live]) await publish();
    await idle();
    const measured = await measuredAssets();
    expect(measured).toContain(live.assetId);
    for (const { assetId, sourceId } of [deleted, ended]) {
      expect(measured).not.toContain(assetId);
      expect(await colorsOf(sourceId)).toHaveLength(1);
    }
    expect(notices).toHaveLength(seen);
  }
);

it('sweeps old deletions when it starts', serviceCompositionTests, async () => {
  await expect.poll(() => isDeleted('asset_swept'), patience).toBe(false);
  expect(await isDeleted('asset_recent')).toBe(true);
});

it(
  'measures nothing for an Asset whose deletion arrives first',
  serviceCompositionTests,
  async () => {
    const id = randomUUID();
    await announce(wallpaperDeleted(`asset_${id}`));
    await expect.poll(() => isDeleted(`asset_${id}`), patience).toBe(true);
    const { assetId, sourceId } = await offer(200, id);
    await idle();
    expect(await colorsOf(sourceId)).toEqual([]);
    expect(await measuredAssets()).not.toContain(assetId);
    expect(asset.requests.filter((r) => r.id === `analysis_${id}`)).toEqual([]);
  }
);

it(
  'tells the operator about a deletion it cannot read, and offers it again on request',
  serviceCompositionTests,
  async () => {
    const seen = notices.length;
    await (await tester.nats.getJsClient()).publish('wallpaper.deleted', '{}');
    const notice = await noticeOf(seen);
    expect(notice).toMatchObject({ subject: 'wallpaper.deleted', reason: 'invalid' });
    await recover(notice?.sequence);
    expect(await noticeOf(seen + 1)).toMatchObject({ subject: 'wallpaper.deleted' });
  }
);

it(
  'forgets the restored measurements that an owner names, and refuses an incomplete answer',
  serviceCompositionTests,
  async () => {
    const [gone, unknown, live] = [await offer(), await offer(), await offer()];
    for (const { sourceId } of [gone, unknown, live])
      await expect.poll(() => colorsOf(sourceId), patience).toHaveLength(1);
    const measured = await runOperator(['measured-assets'], configuration());
    expect(measured).toEqual({
      measured: expect.arrayContaining([gone.assetId, unknown.assetId, live.assetId]),
    });
    const directory = await mkdtemp(join(tmpdir(), 'color-restore-'));
    try {
      const file = join(directory, 'ended');
      const forget = async (...lines: string[]) => {
        await writeFile(file, lines.join('\n'));
        return runOperator(['forget-assets', '--ended', file], configuration());
      };
      const byAsset = JSON.stringify({ owner: 'asset', ended: [gone.assetId, unknown.assetId] });
      const never = `asset_${randomUUID()}`;
      const byWallpaper = JSON.stringify({ owner: 'wallpaper', ended: [gone.assetId, never] });
      for (const incomplete of [
        [],
        [byAsset],
        [byWallpaper],
        [byAsset, byAsset],
        [byAsset, byWallpaper.slice(0, -3)],
        [byAsset, '{"owner":"wallpaper"}'],
      ])
        await expect(forget(...incomplete)).rejects.toThrow();
      expect(await measuredAssets()).toContain(gone.assetId);
      expect(await forget(byAsset, byWallpaper)).toEqual({ forgotten: 2 });
      expect(await forget(byAsset, byWallpaper)).toEqual({ forgotten: 0 });
      expect(await isDeleted(never)).toBe(true);
      const left = await measuredAssets();
      expect(left).toContain(live.assetId);
      for (const { assetId } of [gone, unknown]) expect(left).not.toContain(assetId);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('refuses an unknown operator action', serviceCompositionTests, async () => {
  for (const args of [
    [],
    ['recover'],
    ['recover', '--sequence', '0'],
    ['forget-assets'],
    ['measured-assets', 'extra'],
  ])
    await expect(runOperator(args, configuration())).rejects.toThrow('Usage');
});
