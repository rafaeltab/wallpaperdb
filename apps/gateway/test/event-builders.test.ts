import { describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../src/capabilities/projection/index.js';
import { originalOnlyDelivery } from './dsl/domain/assets.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildProfileDeleted,
  buildProfilePublished,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from './dsl/domain/events.js';
import { functionalDetailTests } from './tags.js';

const later = '2026-01-02T00:00:00.000Z';
const identity = ({ occurrence }: ProjectionChange) => `${occurrence.source} ${occurrence.id}`;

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

    expect(new Set(facts.map(identity)).size).toBe(facts.length);
  });

  it('repeat the event ID when the same fact is delivered again', () => {
    const publish = () => identity(buildWallpaperPublished('kept', { version: 2 }));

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
});
