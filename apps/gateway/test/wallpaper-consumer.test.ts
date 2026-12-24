import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NatsProjectionConsumer, natsProjectionLayer } from '../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  ProjectionUnavailable,
} from '../src/capabilities/projection/index.js';
import { originalOnly } from './helpers/capabilities.js';
import { measuredAsset } from './helpers/colors.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const time = '2026-01-01T00:00:00.000Z';
const wallpaperId = 'wallpaper-1';
const assetId = 'asset-1';
const sourceId = 'source-1';
const { descriptor, provenance } = measuredAsset(assetId, sourceId, time);
const events = {
  'wallpaper.published': {
    wallpaperId,
    contributorId: 'profile-1',
    assetId,
    firstSourceId: sourceId,
    initialAnalysisSourceId: sourceId,
  },
  'wallpaper.colors.extracted': {
    schemaVersion: 2,
    assetId,
    sourceId,
    provenance,
    measurements: descriptor,
  },
  'wallpaper.deleted': { wallpaperId, assetId, version: 2 },
  'asset.capabilities': { assetId, revision: '1', terminal: false, ...originalOnly },
};
const everyChange = [
  'AssetCapabilitiesAnnounced',
  'AssetColorsMeasured',
  'WallpaperDeleted',
  'WallpaperPublished',
];

function envelope(type: string, data: object, id = `event-${type}`) {
  return JSON.stringify({
    specversion: '1.0',
    source: 'https://wallpaperdb/test',
    id,
    type,
    time,
    data,
  });
}

describe('Wallpaper event consumers', drivingAdapterIntegrationTests, () => {
  const Tester = createDefaultTesterBuilder()
    .with(DockerTesterBuilder)
    .with(NatsTesterBuilder)
    .build();
  const tester = new Tester()
    .withNats((nats) => nats.withJetstream())
    .withStream('WALLPAPER')
    .withStream('ASSET')
    .withStream('PROFILE');
  const running: Array<ManagedRuntime.ManagedRuntime<NatsProjectionConsumer, unknown>> = [];
  beforeAll(() => tester.setup());
  afterEach(async () => {
    await Promise.all(running.splice(0).map((runtime) => runtime.dispose()));
    await tester.nats.purgeAllStreams();
  });
  afterAll(() => tester.destroy());

  async function start(
    projectionVersion: number,
    unavailable: (change: ProjectionChange) => boolean = () => false
  ) {
    const changes: string[] = [];
    const project = ProjectCatalogue.of({
      record: (change) =>
        Effect.suspend(() => {
          changes.push(change._tag);
          return unavailable(change)
            ? Effect.fail(new ProjectionUnavailable({ cause: 'controlled outage' }))
            : Effect.succeed({ _tag: 'Completed' as const });
        }),
    });
    const runtime = ManagedRuntime.make(
      natsProjectionLayer({
        url: tester.nats.config.endpoints.fromHost,
        projectionVersion,
        retryDelayMs: 5,
      }).pipe(Layer.provide(Layer.succeed(ProjectCatalogue, project)))
    );
    running.push(runtime);
    await runtime.runPromise(NatsProjectionConsumer);
    return changes;
  }

  it('gives deployments with different versions every wallpaper event', async () => {
    const first = await start(1);
    const second = await start(2);
    const js = await tester.nats.getJsClient();
    for (const [type, data] of Object.entries(events)) await js.publish(type, envelope(type, data));
    await expect.poll(() => [...first].sort(), { timeout: 10_000 }).toEqual(everyChange);
    await expect.poll(() => [...second].sort(), { timeout: 10_000 }).toEqual(everyChange);
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const names: string[] = [];
    for (const stream of ['WALLPAPER', 'ASSET'])
      for await (const { name } of manager.consumers.list(stream)) names.push(name);
    expect(names.sort()).toEqual([
      'gateway-asset-capabilities-v1',
      'gateway-asset-capabilities-v2',
      'gateway-wallpaper-colors-extracted-v1',
      'gateway-wallpaper-colors-extracted-v2',
      'gateway-wallpaper-deleted-v1',
      'gateway-wallpaper-deleted-v2',
      'gateway-wallpaper-published-v1',
      'gateway-wallpaper-published-v2',
    ]);
  });

  it('handles other wallpaper events while a deletion is being retried', async () => {
    const stuck = 'stuck-wallpaper';
    let retries = 0;
    const changes = await start(3, (change) => {
      const fails = change._tag === 'WallpaperDeleted' && change.wallpaperId === stuck;
      if (fails) retries++;
      return fails;
    });
    const js = await tester.nats.getJsClient();
    const type = 'wallpaper.deleted';
    await js.publish(type, envelope(type, { ...events[type], wallpaperId: stuck }, 'stuck'));
    // More attempts than any other event gets before it is quarantined.
    await expect.poll(() => retries, { timeout: 10_000 }).toBeGreaterThan(4);
    const handled = () => changes.length - retries;
    for (const [subject, data] of Object.entries(events))
      await js.publish(subject, envelope(subject, data));
    await expect.poll(handled, { timeout: 10_000 }).toBe(everyChange.length);
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
  });
});
