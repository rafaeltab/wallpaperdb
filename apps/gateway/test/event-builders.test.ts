import { WallpaperColorsExtractedEventSchema } from '@wallpaperdb/events';
import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../src/capabilities/projection/index.js';
import { originalOnlyDelivery } from './dsl/domain/assets.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildCloudEvent,
  buildProfileDeleted,
  buildProfilePublished,
  buildWallpaperDeleted,
  buildWallpaperPublished,
  wallpaperDeletedEventId,
} from './dsl/domain/events.js';
import { RealStackCatalogueDriver } from './dsl/drivers/real-stack-catalogue-driver.js';
import { GatewayStackProtocol } from './dsl/protocols/gateway-protocol.js';
import { functionalDetailTests } from './tags.js';

const later = '2026-01-02T00:00:00.000Z';
const eventIdOf = ({ occurrence }: ProjectionChange) => occurrence.id;

describe('Event builders', functionalDetailTests, () => {
  it('give every fact about one entity its own default event ID', () => {
    const facts = [
      buildWallpaperPublished('kept', { version: 1 }),
      buildWallpaperPublished('kept', { version: 2 }),
      buildWallpaperPublished('kept', { version: 2, occurredAt: later }),
      buildWallpaperDeleted('kept'),
      buildWallpaperDeleted('kept', { occurredAt: later }),
      buildAssetCapabilitiesAnnounced('kept', '1'),
      buildAssetCapabilitiesAnnounced('kept', '2'),
      buildAssetCapabilitiesAnnounced('kept', '2', 'terminal'),
      buildAssetColorsMeasured('kept', 'first', { revision: 1 }),
      buildAssetColorsMeasured('kept', 'first', { revision: 2 }),
      buildAssetColorsMeasured('kept', 'second', { revision: 1 }),
      buildProfilePublished(buildProfile('kept', 'kept', { version: 1 })),
      buildProfilePublished(buildProfile('kept', 'kept', { version: 2 })),
      buildProfileDeleted('kept', 2),
    ];

    expect(new Set(facts.map(eventIdOf)).size).toBe(facts.length);
  });

  it('repeat the event ID when the same fact is delivered again', () => {
    const publish = () => eventIdOf(buildWallpaperPublished('kept', { version: 2 }));

    expect(publish()).toBe(publish());
  });

  it('keep the event ID that a test chose', () => {
    const eventId = 'chosen';

    for (const { occurrence } of [
      buildWallpaperPublished('kept', { eventId, version: 2 }),
      buildWallpaperDeleted('kept', { eventId }),
      buildAssetCapabilitiesAnnounced('kept', '1', originalOnlyDelivery, { eventId }),
      buildAssetColorsMeasured('kept', 'first', { eventId }),
      buildProfilePublished(buildProfile('kept'), { eventId }),
      buildProfileDeleted('kept', 2, { eventId }),
    ]) {
      expect(occurrence.id).toBe(eventId);
    }
  });

  it('disambiguates component boundaries and keeps default event IDs within schema limits', () => {
    expect(buildAssetColorsMeasured('a', 'b-c').occurrence.id).not.toBe(
      buildAssetColorsMeasured('a-b', 'c').occurrence.id
    );
    expect(buildAssetCapabilitiesAnnounced('a', 'b-c').occurrence.id).not.toBe(
      buildAssetCapabilitiesAnnounced('a-b', 'c').occurrence.id
    );

    const longAsset = `asset_${'a'.repeat(40)}`;
    const longSource = `source_${'s'.repeat(40)}`;
    const measured = buildAssetColorsMeasured(longAsset, longSource);
    const maxAsset = 'x'.repeat(256);
    const maxSource = 'y'.repeat(256);

    for (const fact of [
      measured,
      buildAssetColorsMeasured(maxAsset, maxSource),
      buildWallpaperPublished(maxAsset),
      buildWallpaperDeleted(maxAsset),
      buildAssetCapabilitiesAnnounced(maxAsset, '1'.repeat(64)),
      buildProfilePublished(buildProfile(maxAsset, 'artist')),
      buildProfileDeleted(maxAsset, 2),
    ]) {
      expect(fact.occurrence.id.length).toBeLessThanOrEqual(128);
    }

    expect(
      WallpaperColorsExtractedEventSchema.safeParse({
        eventId: measured.occurrence.id,
        eventType: 'wallpaper.colors.extracted',
        timestamp: measured.occurrence.occurredAt,
        schemaVersion: 2,
        assetId: measured.assetId,
        sourceId: measured.sourceId,
        revision: measured.revision,
        provenance: measured.provenance,
        measurements: measured.descriptor,
      }).success
    ).toBe(true);
  });

  it('match the default CloudEvent timestamp inside default stack event IDs', async () => {
    const decodeEnvelope = Schema.decodeUnknownSync(
      Schema.Struct({ id: Schema.String, time: Schema.String })
    );
    const stack = new GatewayStackProtocol();
    const published: Array<{ readonly id: string; readonly time: string }> = [];
    stack.publish = async (_subject, event) => {
      published.push(decodeEnvelope(event));
    };

    await stack.publishWallpaper({ wallpaperId: 'kept', profileId: 'owner' });
    await stack.deleteWallpaper({ wallpaperId: 'kept' });
    await stack.publishCapabilities({ assetId: 'asset-kept' });
    await stack.publishAssetColors({ assetId: 'asset-kept', sourceId: 'source-kept' });

    const defaultEvent = buildCloudEvent({
      source: 'test',
      id: 'id',
      type: 'test',
      data: {},
    });
    expect(published).toHaveLength(4);
    expect(published.map((event) => event.time)).toEqual(Array(4).fill(defaultEvent.time));
    expect(published.map((event) => event.id)).toEqual([
      buildWallpaperPublished('kept', { profileId: 'owner', occurredAt: defaultEvent.time })
        .occurrence.id,
      buildWallpaperDeleted('kept', { occurredAt: defaultEvent.time }).occurrence.id,
      buildAssetCapabilitiesAnnounced('asset-kept', '1', originalOnlyDelivery, {
        occurredAt: defaultEvent.time,
      }).occurrence.id,
      buildAssetColorsMeasured('asset-kept', 'source-kept', { occurredAt: defaultEvent.time })
        .occurrence.id,
    ]);
    expect(new Set(published.map((event) => event.id)).size).toBe(published.length);

    await stack.publishWallpaper({ wallpaperId: 'kept', profileId: 'owner', time: later });
    expect(published[4]).toEqual({
      time: later,
      id: buildWallpaperPublished('kept', { profileId: 'owner', occurredAt: later }).occurrence.id,
    });
    expect(published[4]?.id).not.toBe(published[0]?.id);
  });

  it('keeps WallpaperDeleted event IDs and wire payload versions aligned on the real stack', async () => {
    const decodeDelete = Schema.decodeUnknownSync(
      Schema.Struct({
        id: Schema.String,
        time: Schema.String,
        data: Schema.Struct({ wallpaperId: Schema.String, version: Schema.Number }),
      })
    );
    const stack = new GatewayStackProtocol();
    const deleted: Array<ReturnType<typeof decodeDelete>> = [];
    stack.publish = async (_subject, event) => {
      deleted.push(decodeDelete(event));
    };

    const driver = new RealStackCatalogueDriver(stack);
    const domainDelete = buildWallpaperDeleted('kept');
    await driver.record(domainDelete);
    await stack.deleteWallpaper({ wallpaperId: 'kept', version: 3 });

    expect(deleted).toEqual([
      {
        id: domainDelete.occurrence.id,
        time: domainDelete.occurrence.occurredAt,
        data: { wallpaperId: 'kept', version: 2 },
      },
      {
        id: wallpaperDeletedEventId('kept', { version: 3 }),
        time: domainDelete.occurrence.occurredAt,
        data: { wallpaperId: 'kept', version: 3 },
      },
    ]);
    expect(deleted[0]?.id).not.toBe(deleted[1]?.id);
  });
});
