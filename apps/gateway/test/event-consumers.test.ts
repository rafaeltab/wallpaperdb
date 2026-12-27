import { COLOR_ANCHORS_SHA256, COLOR_REFERENCE_COMMIT } from '@wallpaperdb/events';
import { describe, expect, it } from 'vitest';
import {
  type ProjectionOutcome,
  ProjectionUnavailable,
} from '../src/capabilities/projection/index.js';
import { buildProfile, DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import {
  buildBinaryCloudEventHeaders,
  buildCloudEvent,
  emptyColorMeasurements,
} from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const base = { eventId: 'event-1', timestamp: DEFAULT_TIMESTAMP };
const snapshot = buildProfile('profile-1', 'profile', { displayName: 'Profile' });
const published = {
  ...base,
  eventType: 'wallpaper.published',
  wallpaperId: 'wallpaper-1',
  contributorId: 'profile-1',
  assetId: 'asset-1',
  firstSourceId: 'source-1',
  initialAnalysisSourceId: 'source-1',
};
const colors = {
  ...base,
  eventType: 'wallpaper.colors.extracted',
  schemaVersion: 2,
  assetId: 'asset-1',
  sourceId: 'source-1',
  provenance: {
    referenceCommit: COLOR_REFERENCE_COMMIT,
    anchorsSha256: COLOR_ANCHORS_SHA256,
    originalSha256: 'a'.repeat(64),
  },
  measurements: emptyColorMeasurements(),
};
const created = {
  ...base,
  eventType: 'profile.created',
  change: { type: 'created' },
  profile: snapshot,
};
const updated = {
  ...base,
  eventType: 'profile.updated',
  change: { type: 'display-name-changed', before: 'Before', after: 'Profile' },
  profile: { ...snapshot, version: 2 },
};

describe('Projection event driving adapter contract', drivingAdapterUnitTests, () => {
  it('preserves a binary CloudEvent producer identity at the driving port', async () => {
    const events = gatewayDsl.projection.eventDelivery();
    const metadata = buildBinaryCloudEventHeaders({
      id: published.eventId,
      type: published.eventType,
      source: 'https://wallpaperdb/wallpaper',
    });

    const decision = await events.deliver(published.eventType, published, { headers: metadata });

    events.expectCompleted(decision);
    expect(events.projectedChanges[0]?.occurrence).toEqual({
      source: 'https://wallpaperdb/wallpaper',
      id: published.eventId,
      occurredAt: DEFAULT_TIMESTAMP,
    });
  });

  it.each([
    ['ce-specversion', '0.3'],
    ['ce-source', ''],
    ['ce-id', 'other-event'],
    ['ce-type', 'profile.created'],
    ['ce-time', '2026-01-02T00:00:00.000Z'],
    ['ce-time', 'invalid'],
  ])(
    'rejects an invalid or conflicting binary %s header before applying an event',
    async (name, value) => {
      const events = gatewayDsl.projection.eventDelivery();
      const metadata = buildBinaryCloudEventHeaders({
        id: published.eventId,
        type: published.eventType,
        source: 'https://wallpaperdb/wallpaper',
      });
      metadata.set(name, value);

      const decision = await events.deliver(published.eventType, published, { headers: metadata });

      events.expectInvalid(decision);
      events.expectNoChanges();
    }
  );

  it.each([
    ['ce-source', 'https://wallpaperdb/other'],
    ['ce-correlationid', 'other-workflow'],
    ['ce-causationid', 'other-cause'],
    ['ce-causationsource', 'https://wallpaperdb/other-cause'],
  ])('rejects conflicting structured and binary %s metadata', async (name, value) => {
    const events = gatewayDsl.projection.eventDelivery();
    const metadata = buildBinaryCloudEventHeaders({
      id: published.eventId,
      type: published.eventType,
      source: 'https://wallpaperdb/wallpaper',
      extra: {
        'ce-correlationid': 'workflow-1',
        'ce-causationid': 'cause-1',
        'ce-causationsource': 'https://wallpaperdb/wallpaper',
      },
    });
    metadata.set(name, value);
    const structured = buildCloudEvent({
      source: 'https://wallpaperdb/wallpaper',
      id: published.eventId,
      type: published.eventType,
      correlationid: 'workflow-1',
      causationid: 'cause-1',
      causationsource: 'https://wallpaperdb/wallpaper',
      data: {
        wallpaperId: published.wallpaperId,
        contributorId: published.contributorId,
        assetId: published.assetId,
        firstSourceId: published.firstSourceId,
        initialAnalysisSourceId: published.initialAnalysisSourceId,
      },
    });

    const decision = await events.deliver(published.eventType, structured, { headers: metadata });

    events.expectInvalid(decision);
    events.expectNoChanges();
  });

  it('translates publications into local ownership and Asset reference without storage metadata', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(published.eventType, published);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'WallpaperPublished',
        wallpaperId: 'wallpaper-1',
        profileId: 'profile-1',
        assetId: 'asset-1',
        sourceId: 'source-1',
        version: 1,
        occurrence: {
          source: 'wallpaperdb/wallpaper',
          id: 'event-1',
          occurredAt: DEFAULT_TIMESTAMP,
        },
      },
    ]);
  });

  it('translates the validated complete measurement fact into local values', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    await events.deliver(colors.eventType, colors);

    expect(events.projectedChanges).toEqual([
      {
        _tag: 'AssetColorsMeasured',
        assetId: 'asset-1',
        sourceId: 'source-1',
        revision: 1,
        descriptor: colors.measurements,
        provenance: colors.provenance,
        occurrence: {
          source: 'wallpaperdb/color-extractor',
          id: 'event-1',
          occurredAt: DEFAULT_TIMESTAMP,
        },
      },
    ]);
  });

  it.each([created, updated])(
    'translates profile facts into complete local snapshots',
    async (event) => {
      const events = gatewayDsl.projection.eventDelivery();

      await events.deliver(event.eventType, event);

      expect(events.projectedChanges).toEqual([
        {
          _tag: 'ProfilePublished',
          profile: event.profile,
          occurrence: {
            source: 'wallpaperdb/profile',
            id: 'event-1',
            occurredAt: DEFAULT_TIMESTAMP,
          },
        },
      ]);
    }
  );

  it.each([
    {
      change: {
        type: 'profile-details-changed',
        before: { displayName: 'Before', biographyMarkdown: '' },
        after: {
          displayName: 'Profile',
          biographyMarkdown: '  # About\n\nAuthored **Markdown**\n',
        },
      },
      fields: { biographyMarkdown: '  # About\n\nAuthored **Markdown**\n' },
    },
    {
      change: { type: 'biography-changed', before: '# Old biography', after: '' },
      fields: { biographyMarkdown: '' },
    },
    ...['upload', 'clerk-import'].map((source) => ({
      change: {
        type: 'picture-changed',
        before: 'previous-picture',
        after: 'public-picture',
        source,
        asset: {
          id: 'public-picture',
          storageBucket: 'private-profile-pictures',
          storageKey: 'private/picture.webp',
          mimeType: 'image/webp',
          width: 256,
          height: 256,
          fileSizeBytes: 1024,
        },
      },
      fields: { pictureAssetId: 'public-picture' },
    })),
    {
      change: {
        type: 'picture-changed',
        before: 'public-picture',
        after: null,
        source: 'remove',
        asset: null,
      },
      fields: { pictureAssetId: null },
    },
    {
      change: {
        type: 'handle-changed',
        before: 'former',
        after: 'profile',
        scheduledAliases: [{ handle: 'former', expiresAt: '2026-02-01T00:00:00.000Z' }],
      },
      fields: {
        aliases: [
          {
            handle: 'former',
            claimGeneration: 1,
            createdAt: DEFAULT_TIMESTAMP,
            expiresAt: '2026-02-01T00:00:00.000Z',
          },
        ],
      },
    },
    {
      change: {
        type: 'alias-expiry-scheduled',
        handle: 'former',
        before: null,
        after: '2026-02-01T00:00:00.000Z',
      },
      fields: {
        aliases: [
          {
            handle: 'former',
            claimGeneration: 1,
            createdAt: DEFAULT_TIMESTAMP,
            expiresAt: '2026-02-01T00:00:00.000Z',
          },
        ],
      },
    },
    {
      change: {
        type: 'alias-reactivated',
        handle: 'former',
        claimGeneration: 2,
        before: '2026-02-01T00:00:00.000Z',
        after: null,
      },
      fields: {
        aliases: [
          { handle: 'former', claimGeneration: 2, createdAt: DEFAULT_TIMESTAMP, expiresAt: null },
        ],
      },
    },
    ...['scheduled', 'immediate'].map((reason) => ({
      change: {
        type: 'alias-expired',
        handle: 'former',
        claimGeneration: 1,
        before: '2026-02-01T00:00:00.000Z',
        after: null,
        reason,
      },
      fields: { aliases: [] },
    })),
  ])('projects a $change.type snapshot without event-only metadata', async ({ change, fields }) => {
    const events = gatewayDsl.projection.eventDelivery();
    const profile = { ...snapshot, ...fields, version: 2 };
    const event = { ...base, eventType: 'profile.updated', change, profile };

    const decision = await events.deliver(event.eventType, event);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'ProfilePublished',
        profile,
        occurrence: { source: 'wallpaperdb/profile', id: 'event-1', occurredAt: DEFAULT_TIMESTAMP },
      },
    ]);
  });

  it('continues to accept historical profile-created events while stripping obsolete fields', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    await events.deliver('profile.created', {
      ...base,
      eventType: 'profile.created',
      profile: { ...snapshot, legacyEmail: 'private@example.com' },
    });

    expect(events.projectedChanges[0]).toEqual({
      _tag: 'ProfilePublished',
      profile: snapshot,
      occurrence: { source: 'wallpaperdb/profile', id: 'event-1', occurredAt: DEFAULT_TIMESTAMP },
    });
  });

  it('accepts CloudEvents 1.0 and preserves the producer source plus occurrence identity', async () => {
    const events = gatewayDsl.projection.eventDelivery();
    const event = buildCloudEvent({
      id: 'cloud-1',
      source: '/contexts/profile',
      type: 'profile.created',
      correlationid: 'workflow-1',
      causationid: 'cause-1',
      data: { profile: snapshot, change: { type: 'created' } },
    });

    await events.deliver(event.type, event);
    expect(events.projectedChanges[0]).toEqual({
      _tag: 'ProfilePublished',
      profile: snapshot,
      occurrence: { source: '/contexts/profile', id: 'cloud-1', occurredAt: DEFAULT_TIMESTAMP },
    });

    await events.deliver(event.type, {
      ...event,
      correlationid: undefined,
      causationid: undefined,
    });
    expect(events.projectedChanges[1]).toEqual(events.projectedChanges[0]);
  });

  it.each([
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T02:00:00.000+02:00',
    '2025-12-31T18:30:00.000-05:30',
    '2026-01-01t00:00:00z',
  ])('normalizes the CloudEvent occurrence time %s before payload validation', async (time) => {
    const events = gatewayDsl.projection.eventDelivery();
    const event = buildCloudEvent({
      id: 'cloud-1',
      source: '/contexts/profile',
      type: 'profile.created',
      time,
      data: { profile: snapshot, change: { type: 'created' } },
    });

    const decision = await events.deliver(event.type, event);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'ProfilePublished',
        profile: snapshot,
        occurrence: { source: '/contexts/profile', id: 'cloud-1', occurredAt: DEFAULT_TIMESTAMP },
      },
    ]);
  });

  it.each([
    '2026-01-01T00:00:00.123100Z',
    '2026-01-01T02:00:00.1231+02:00',
    '2025-12-31T18:30:00.123100000-05:30',
  ])('preserves fractional occurrence precision when normalizing %s', async (time) => {
    const events = gatewayDsl.projection.eventDelivery();
    const event = buildCloudEvent({
      id: 'precise-event',
      source: '/contexts/colors',
      type: colors.eventType,
      time,
      data: colors,
    });

    const decision = await events.deliver(event.type, event);

    events.expectCompleted(decision);
    expect(events.projectedChanges[0]?.occurrence.occurredAt).toBe('2026-01-01T00:00:00.1231Z');
  });

  it('preserves precise legacy occurrences and equivalent trailing zeros', async () => {
    const events = gatewayDsl.projection.eventDelivery();
    for (const time of ['2026-01-01T00:00:00.123100Z', '2026-01-01T00:00:00.1231Z']) {
      events.expectCompleted(
        await events.deliver(colors.eventType, { ...colors, timestamp: time })
      );
    }

    expect(events.projectedChanges[0]).toEqual(events.projectedChanges[1]);
    expect(events.projectedChanges[0]?.occurrence.occurredAt).toBe('2026-01-01T00:00:00.1231Z');
  });

  it.each([
    'invalid',
    '2026-01-01',
    '2026-01-01T00:00:00',
    '2026-01-01T00:00:00+0200',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z',
    '2026-01-01T00:00:00+24:00',
    '2026-01-01T00:00:00+02:60',
    '2026-02-30T00:00:00+02:00',
    '1900-02-29T00:00:00-05:00',
  ])('rejects malformed CloudEvent occurrence time %s before calling the port', async (time) => {
    const events = gatewayDsl.projection.eventDelivery();
    const event = buildCloudEvent({
      id: 'cloud-1',
      source: '/contexts/profile',
      type: 'profile.created',
      time,
      data: { profile: snapshot, change: { type: 'created' } },
    });

    const decision = await events.deliver(event.type, event);

    events.expectInvalid(decision);
    events.expectNoChanges();
  });

  it('accepts a CloudEvent leap day without changing the legacy UTC-only timestamp contract', async () => {
    const events = gatewayDsl.projection.eventDelivery();
    const leapTime = '2000-02-29T02:00:00+02:00';
    const event = buildCloudEvent({
      id: 'cloud-1',
      source: '/contexts/profile',
      type: 'profile.created',
      time: leapTime,
      data: { profile: snapshot, change: { type: 'created' } },
    });

    events.expectCompleted(await events.deliver(event.type, event));
    expect(events.projectedChanges[0]?.occurrence.occurredAt).toEqual('2000-02-29T00:00:00.000Z');

    events.expectInvalid(
      await events.deliver(published.eventType, { ...published, timestamp: leapTime })
    );
    expect(events.projectedChanges).toHaveLength(1);
  });

  it.each([
    null,
    {},
    { ...published, timestamp: 'invalid' },
    { ...published, eventType: 'unexpected' },
    { ...published, wallpaperId: '' },
    { specversion: '0.3', ...published },
  ])('rejects malformed external data before calling the driving port', async (data) => {
    const events = gatewayDsl.projection.eventDelivery();

    events.expectInvalid(await events.deliver(published.eventType, data));
    events.expectNoChanges();
  });

  it('rejects invalid JSON before calling the driving port', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    events.expectInvalid(await events.deliverText(published.eventType, '{'));
    events.expectNoChanges();
  });

  it('rejects a valid message on the wrong broker subject', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    events.expectInvalid(await events.deliver('profile.created', published));
    events.expectNoChanges();
  });

  it.each<ProjectionOutcome>([
    { _tag: 'Completed' },
    { _tag: 'Ignored' },
    { _tag: 'Rejected', reason: 'invalid-projection' },
  ])('preserves application outcome classification for broker acknowledgement', async (outcome) => {
    const events = gatewayDsl.projection.eventDelivery({ outcome });

    events.expectDecision(await events.deliver(published.eventType, published), outcome);
  });

  it('translates a technical projection failure into a broker retry', async () => {
    const events = gatewayDsl.projection.eventDelivery({
      outcome: new ProjectionUnavailable({ cause: new Error('store unavailable') }),
    });

    events.expectDecision(await events.deliver(published.eventType, published), { _tag: 'Retry' });
    expect(events.projectedChanges).toHaveLength(1);
  });

  it('exhausts transient processing on the fourth delivery', async () => {
    const events = gatewayDsl.projection.eventDelivery({
      outcome: new ProjectionUnavailable({ cause: new Error('store unavailable') }),
    });

    events.expectDecision(await events.deliver(published.eventType, published, { attempt: 4 }), {
      _tag: 'Exhausted',
    });
    expect(events.projectedChanges).toHaveLength(1);
  });

  it('does not repeat application work when quarantine must be retried after exhaustion', async () => {
    const events = gatewayDsl.projection.eventDelivery({
      outcome: new ProjectionUnavailable({ cause: new Error('store unavailable') }),
    });

    events.expectDecision(await events.deliver(published.eventType, published, { attempt: 5 }), {
      _tag: 'Exhausted',
    });
    events.expectNoChanges();
  });
});
