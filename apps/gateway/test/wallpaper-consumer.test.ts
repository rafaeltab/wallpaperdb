import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NatsProjectionConsumer, natsProjectionLayer } from '../src/adapters/events/index.js';
import { ProjectCatalogue } from '../src/capabilities/projection/index.js';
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
};
const everyChange = ['AssetColorsMeasured', 'WallpaperDeleted', 'WallpaperPublished'];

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
  });
  afterAll(() => tester.destroy());

  async function start(projectionVersion: number) {
    const changes: string[] = [];
    const project = ProjectCatalogue.of({
      record: (change) =>
        Effect.sync(() => {
          changes.push(change._tag);
          return { _tag: 'Completed' };
        }),
    });
    const runtime = ManagedRuntime.make(
      natsProjectionLayer({
        url: tester.nats.config.endpoints.fromHost,
        projectionVersion,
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
    for (const [type, data] of Object.entries(events))
      await js.publish(
        type,
        JSON.stringify({
          specversion: '1.0',
          source: 'https://wallpaperdb/test',
          id: `event-${type}`,
          type,
          time,
          data,
        })
      );
    await expect.poll(() => [...first].sort(), { timeout: 10_000 }).toEqual(everyChange);
    await expect.poll(() => [...second].sort(), { timeout: 10_000 }).toEqual(everyChange);
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const names: string[] = [];
    for await (const { name } of manager.consumers.list('WALLPAPER')) names.push(name);
    expect(names.sort()).toEqual([
      'gateway-wallpaper-colors-extracted-v1',
      'gateway-wallpaper-colors-extracted-v2',
      'gateway-wallpaper-deleted-v1',
      'gateway-wallpaper-deleted-v2',
      'gateway-wallpaper-published-v1',
      'gateway-wallpaper-published-v2',
    ]);
  });
});
