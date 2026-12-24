import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { deliverProjection } from '../src/adapters/events/index.js';
import { ProjectCatalogue, type ProjectionChange } from '../src/capabilities/projection/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const deleted = {
  specversion: '1.0',
  source: 'https://wallpaperdb/wallpaper',
  id: 'deleted-1',
  type: 'wallpaper.deleted',
  time: timestamp,
  data: { wallpaperId: 'wallpaper-1', assetId: 'asset-1', version: 2 },
};

async function deliver(event: { type: string }) {
  const changes: ProjectionChange[] = [];
  const decision = await Effect.runPromise(
    deliverProjection({
      subject: event.type,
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
  it('translates a wallpaper deletion without passing its Asset inward', async () => {
    const { decision, changes } = await deliver(deleted);
    expect(decision).toEqual({ _tag: 'Completed' });
    expect(changes).toEqual([
      {
        _tag: 'WallpaperDeleted',
        wallpaperId: 'wallpaper-1',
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
    ['without a version', { version: undefined }],
    ['that names the contributor', { contributorId: 'profile-1' }],
  ])('rejects a wallpaper deletion %s', async (_name, change) => {
    const invalid = { ...deleted, data: { ...deleted.data, ...change } };
    const { decision, changes } = await deliver(invalid);
    expect(decision).toEqual({ _tag: 'Invalid' });
    expect(changes).toEqual([]);
  });
});
