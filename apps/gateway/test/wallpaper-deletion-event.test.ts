import { describe, expect, it } from 'vitest';
import { ProjectionUnavailable } from '../src/capabilities/projection/index.js';
import { emptyDelivery } from './dsl/domain/assets.js';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { buildCloudEvent } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const deleted = buildCloudEvent({
  source: 'https://wallpaperdb/wallpaper',
  id: 'deleted-1',
  type: 'wallpaper.deleted',
  correlationid: 'wallpaper-1',
  data: { wallpaperId: 'wallpaper-1', assetId: 'asset-1', version: 2 },
});

const ended = buildCloudEvent({
  source: 'https://wallpaperdb/asset',
  id: 'ended-1',
  type: 'asset.capabilities',
  data: { assetId: 'asset-1', revision: '2', terminal: true, ...emptyDelivery },
});
const live = { ...ended, data: { ...ended.data, revision: '1', terminal: false } };

describe('Wallpaper deletion event', drivingAdapterUnitTests, () => {
  it('translates a wallpaper deletion with the Asset it ends', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(deleted.type, deleted);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'WallpaperDeleted',
        wallpaperId: 'wallpaper-1',
        assetId: 'asset-1',
        occurrence: {
          source: 'https://wallpaperdb/wallpaper',
          id: 'deleted-1',
          occurredAt: DEFAULT_TIMESTAMP,
        },
      },
    ]);
  });

  it.each([
    ['without a Wallpaper', { wallpaperId: undefined }],
    ['without an Asset', { assetId: undefined }],
    ['without a version', { version: undefined }],
    ['that names the contributor', { contributorId: 'profile-1' }],
  ])('rejects a wallpaper deletion %s', async (_name, change) => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(deleted.type, {
      ...deleted,
      data: { ...deleted.data, ...change },
    });

    events.expectInvalid(decision);
    events.expectNoChanges();
  });

  it('rejects a wallpaper deletion without CloudEvents metadata', async () => {
    const events = gatewayDsl.projection.eventDelivery();
    const bare = {
      ...deleted.data,
      eventId: deleted.id,
      eventType: deleted.type,
      timestamp: DEFAULT_TIMESTAMP,
    };

    const decision = await events.deliver(deleted.type, bare);

    events.expectInvalid(decision);
    events.expectNoChanges();
  });

  it.each([
    { name: 'a Wallpaper deletion', event: deleted, attempt: 5, decision: 'Retry' as const },
    { name: 'a Wallpaper deletion', event: deleted, attempt: 2879, decision: 'Retry' as const },
    { name: 'a Wallpaper deletion', event: deleted, attempt: 2880, decision: 'Exhausted' as const },
    { name: 'an ended Asset', event: ended, attempt: 2879, decision: 'Retry' as const },
    { name: 'an ended Asset', event: ended, attempt: 2880, decision: 'Exhausted' as const },
    { name: 'a live Asset', event: live, attempt: 4, decision: 'Exhausted' as const },
  ])(
    'results in $decision for $name at delivery $attempt while the catalogue is unavailable',
    async ({ event, attempt, decision }) => {
      const events = gatewayDsl.projection.eventDelivery({
        outcome: new ProjectionUnavailable({ cause: 'controlled outage' }),
      });

      const outcome = await events.deliver(event.type, event, { attempt });

      events.expectDecision(outcome, { _tag: decision });
    }
  );
});
