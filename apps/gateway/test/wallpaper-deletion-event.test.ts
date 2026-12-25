import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { deliverProjection } from '../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  ProjectionUnavailable,
} from '../src/capabilities/projection/index.js';
import { nothing } from './helpers/capabilities.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const deleted = {
  specversion: '1.0',
  source: 'https://wallpaperdb/wallpaper',
  id: 'deleted-1',
  type: 'wallpaper.deleted',
  time: timestamp,
  datacontenttype: 'application/json',
  correlationid: 'wallpaper-1',
  data: { wallpaperId: 'wallpaper-1', assetId: 'asset-1', version: 2 },
};

const ended = {
  specversion: '1.0',
  source: 'https://wallpaperdb/asset',
  id: 'ended-1',
  type: 'asset.capabilities',
  time: timestamp,
  data: { assetId: 'asset-1', revision: '2', terminal: true, ...nothing },
};
const live = { ...ended, data: { ...ended.data, revision: '1', terminal: false } };

async function deliver(event: object) {
  const changes: ProjectionChange[] = [];
  const decision = await Effect.runPromise(
    deliverProjection({
      subject: deleted.type,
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
  return { decision, changes };
}

describe('Wallpaper deletion event', drivingAdapterUnitTests, () => {
  it('translates a wallpaper deletion with the Asset it ends', async () => {
    const { decision, changes } = await deliver(deleted);
    expect(decision).toEqual({ _tag: 'Completed' });
    expect(changes).toEqual([
      {
        _tag: 'WallpaperDeleted',
        wallpaperId: 'wallpaper-1',
        assetId: 'asset-1',
        occurrence: {
          source: 'https://wallpaperdb/wallpaper',
          id: 'deleted-1',
          occurredAt: timestamp,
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
    const invalid = { ...deleted, data: { ...deleted.data, ...change } };
    const { decision, changes } = await deliver(invalid);
    expect(decision).toEqual({ _tag: 'Invalid' });
    expect(changes).toEqual([]);
  });

  it('rejects a wallpaper deletion without CloudEvents metadata', async () => {
    const bare = { ...deleted.data, eventId: deleted.id, eventType: deleted.type, timestamp };
    const { decision, changes } = await deliver(bare);
    expect(decision).toEqual({ _tag: 'Invalid' });
    expect(changes).toEqual([]);
  });

  it.each([
    { name: 'a Wallpaper deletion', event: deleted, attempt: 5, decision: 'Retry' },
    { name: 'a Wallpaper deletion', event: deleted, attempt: 2879, decision: 'Retry' },
    { name: 'a Wallpaper deletion', event: deleted, attempt: 2880, decision: 'Exhausted' },
    { name: 'an ended Asset', event: ended, attempt: 2879, decision: 'Retry' },
    { name: 'an ended Asset', event: ended, attempt: 2880, decision: 'Exhausted' },
    { name: 'a live Asset', event: live, attempt: 4, decision: 'Exhausted' },
  ])(
    'results in $decision for $name at delivery $attempt while the catalogue is unavailable',
    async ({ event, attempt, decision }) => {
      expect(
        await Effect.runPromise(
          deliverProjection({
            subject: event.type,
            payload: new TextEncoder().encode(JSON.stringify(event)),
            attempt,
          }).pipe(
            Effect.provideService(ProjectCatalogue, {
              record: () => Effect.fail(new ProjectionUnavailable({ cause: 'controlled outage' })),
            })
          )
        )
      ).toEqual({ _tag: decision });
    }
  );
});
