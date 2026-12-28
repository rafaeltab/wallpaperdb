import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type ProjectionChange,
  ProjectionUnavailable,
} from '../src/capabilities/projection/index.js';
import { originalOnlyDelivery } from './dsl/domain/assets.js';
import { buildAssetColorsMeasured, buildCloudEvent } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

const wallpaperId = 'wallpaper-1';
const assetId = 'asset-1';
const sourceId = 'source-1';
const { descriptor, provenance } = buildAssetColorsMeasured(assetId, sourceId);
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
  'asset.capabilities': { assetId, revision: '1', terminal: false, ...originalOnlyDelivery },
};
const everyChange = [
  'AssetCapabilitiesAnnounced',
  'AssetColorsMeasured',
  'WallpaperDeleted',
  'WallpaperPublished',
];

function cloudEnvelope(type: string, data: object, id = `event-${type}`) {
  return buildCloudEvent({ source: 'https://wallpaperdb/test', id, type, data });
}

describe('Wallpaper event consumers', drivingAdapterIntegrationTests, () => {
  const broker = gatewayDsl.nats.broker();
  beforeAll(() => broker.setup());
  afterEach(() => broker.resetStreams());
  afterAll(() => broker.destroy());

  async function start(projectionVersion: number) {
    const project = gatewayDsl.nats.controlledProjection();
    await broker.startConsumer(project, { projectionVersion });
    return project;
  }

  it('gives deployments with different versions every wallpaper event', async () => {
    const first = await start(1);
    const second = await start(2);
    for (const [type, data] of Object.entries(events)) {
      await broker.publish(type, cloudEnvelope(type, data));
    }
    for (const project of [first, second]) {
      await project.waitForChanges(everyChange.length);
      expect(project.changes.map(({ _tag }) => _tag).sort()).toEqual(everyChange);
    }

    const names = [
      ...(await broker.listConsumers('WALLPAPER')),
      ...(await broker.listConsumers('ASSET')),
    ].sort();
    expect(names).toEqual([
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
    const isStuck = (change: ProjectionChange) =>
      change._tag === 'WallpaperDeleted' && change.wallpaperId === stuck;
    const project = await start(3);
    project.respond = (change) =>
      isStuck(change)
        ? Effect.fail(new ProjectionUnavailable({ cause: 'controlled outage' }))
        : Effect.succeed({ _tag: 'Completed' });

    const type = 'wallpaper.deleted';
    await broker.publish(
      type,
      cloudEnvelope(type, { ...events[type], wallpaperId: stuck }, 'stuck')
    );
    // More attempts than any other event gets before it is quarantined.
    await project.waitForChanges(5, isStuck);

    const isHandled = (change: ProjectionChange) => !isStuck(change);
    for (const [subject, data] of Object.entries(events)) {
      await broker.publish(subject, cloudEnvelope(subject, data));
    }
    await project.waitForChanges(everyChange.length, isHandled);
    expect(
      project.changes
        .filter(isHandled)
        .map(({ _tag }) => _tag)
        .sort()
    ).toEqual(everyChange);

    const manager = await broker.manager();
    expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
  });
});
