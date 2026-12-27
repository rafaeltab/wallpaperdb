import { describe, expect, it } from 'vitest';
import { emptyDelivery, qualifiedDelivery } from './dsl/domain/assets.js';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { buildCloudEvent } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const snapshot = { assetId: 'asset-1', revision: '12', terminal: false, ...qualifiedDelivery };
const announcement = buildCloudEvent({
  source: 'https://wallpaperdb/asset',
  id: 'announcement-1',
  type: 'asset.capabilities',
  data: snapshot,
});

describe('Asset capability events', drivingAdapterUnitTests, () => {
  it.each([
    ['a snapshot', snapshot],
    ['a terminal snapshot', { ...snapshot, ...emptyDelivery, terminal: true }],
    ['a snapshot that delivers nothing yet', { ...snapshot, ...emptyDelivery }],
  ])('translates %s completely', async (_name, data) => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver('asset.capabilities', { ...announcement, data });

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'AssetCapabilitiesAnnounced',
        snapshot: data,
        occurrence: {
          source: announcement.source,
          id: announcement.id,
          occurredAt: DEFAULT_TIMESTAMP,
        },
      },
    ]);
  });

  it.each([
    ['a snapshot with a revision that is not a number', { data: { ...snapshot, revision: '1.5' } }],
    ['a terminal snapshot that still delivers', { data: { ...snapshot, terminal: true } }],
    ['a snapshot that names an Owner', { data: { ...snapshot, ownerId: 'user-1' } }],
  ])('rejects %s before projection', async (_name, change) => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver('asset.capabilities', { ...announcement, ...change });

    events.expectInvalid(decision);
    events.expectNoChanges();
  });

  it('rejects a snapshot without its CloudEvents envelope', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver('asset.capabilities', {
      ...snapshot,
      eventId: 'announcement-1',
      eventType: 'asset.capabilities',
      timestamp: DEFAULT_TIMESTAMP,
    });

    events.expectInvalid(decision);
    events.expectNoChanges();
  });
});
