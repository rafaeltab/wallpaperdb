import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { deliverProjection } from '../src/adapters/events/index.js';
import { ProjectCatalogue, type ProjectionChange } from '../src/capabilities/projection/index.js';
import { nothing, qualified } from './helpers/capabilities.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const time = '2026-01-01T00:00:00.000Z';
const snapshot = { assetId: 'asset-1', revision: '12', terminal: false, ...qualified };
const announcement = {
  specversion: '1.0',
  source: 'https://wallpaperdb/asset',
  id: 'announcement-1',
  type: 'asset.capabilities',
  time,
  datacontenttype: 'application/json',
  data: snapshot,
};

async function deliver(event: object, subject = 'asset.capabilities') {
  const changes: ProjectionChange[] = [];
  const outcome = await Effect.runPromise(
    deliverProjection({
      subject,
      payload: new TextEncoder().encode(JSON.stringify(event)),
      attempt: 1,
    }).pipe(
      Effect.provideService(ProjectCatalogue, {
        record: (change) =>
          Effect.sync(() => {
            changes.push(change);
            return { _tag: 'Completed' as const };
          }),
      })
    )
  );
  return { outcome, changes };
}

describe('Asset capability events', drivingAdapterUnitTests, () => {
  it.each([
    ['a snapshot', snapshot],
    ['a terminal snapshot', { ...snapshot, ...nothing, terminal: true }],
    ['a snapshot that delivers nothing yet', { ...snapshot, ...nothing }],
  ])('translates %s completely', async (_name, data) => {
    expect(await deliver({ ...announcement, data })).toEqual({
      outcome: { _tag: 'Completed' },
      changes: [
        {
          _tag: 'AssetCapabilitiesAnnounced',
          snapshot: data,
          occurrence: { source: announcement.source, id: announcement.id, occurredAt: time },
        },
      ],
    });
  });

  it.each([
    ['a snapshot with a revision that is not a number', { data: { ...snapshot, revision: '1.5' } }],
    ['a terminal snapshot that still delivers', { data: { ...snapshot, terminal: true } }],
    ['a snapshot that names an Owner', { data: { ...snapshot, ownerId: 'user-1' } }],
  ])('rejects %s before projection', async (_name, change) => {
    expect(await deliver({ ...announcement, ...change })).toEqual({
      outcome: { _tag: 'Invalid' },
      changes: [],
    });
  });

  it('rejects a snapshot without its CloudEvents envelope', async () => {
    expect(
      await deliver({
        ...snapshot,
        eventId: 'announcement-1',
        eventType: 'asset.capabilities',
        timestamp: time,
      })
    ).toEqual({ outcome: { _tag: 'Invalid' }, changes: [] });
  });
});
