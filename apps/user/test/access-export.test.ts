import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccessExports,
  accessExportsLayer,
  AccessExportUnavailable,
  type ContributedWallpaper,
  type OwnedAsset,
  OwnedRecords,
  type ProfileRecords,
  ProfileRecordStore,
} from '../src/capabilities/access-export/index.js';
import { controlledProfileRecords } from './helpers/access-export-records.js';
import { capabilityTests } from './helpers/tags.js';

const now = new Date('2040-02-01T12:00:00.000Z');
const day = 86_400_000;
type EventRecord = ProfileRecords['events'][number];
interface Account extends Omit<ProfileRecords, 'events'> {
  events: EventRecord[];
  wallpapers: ContributedWallpaper[];
  assets: OwnedAsset[];
}
const event = (id: string, occurredAt: Date): EventRecord => ({
  id,
  type: 'profile.updated',
  occurredAt: occurredAt.toISOString(),
  change: { type: 'display-name-changed', before: 'Ada', after: 'Ada L' },
  profile: { version: 2 },
});
const ada = (): Account => ({
  profile: {
    id: 'user_ada',
    displayName: 'Ada L',
    handle: 'ada',
    biographyMarkdown: 'Hello',
    version: 2,
    lastHandleChangedAt: null,
    createdAt: new Date('2039-01-01'),
    updatedAt: new Date('2040-01-20'),
  },
  aliases: [{ handle: 'ada-old', createdAt: '2040-01-10T00:00:00.000Z', expiresAt: null }],
  pictureAssetId: 'asset_picture',
  events: [event('evt_recent', new Date(now.getTime() - day))],
  ownedWallpaperIds: ['wlp_1', 'wlp_legacy'],
  wallpapers: [
    {
      wallpaperId: 'wlp_1',
      state: 'published',
      assetId: 'asset_1',
      sourceId: 'source_1',
      createdAt: '2040-01-02T00:00:00.000Z',
    },
  ],
  assets: [
    {
      assetId: 'asset_picture',
      applicationId: 'user',
      assetType: 'picture',
      createdAt: '2040-01-01T00:00:00.000Z',
    },
  ],
});

/** Controlled owners: each holds records per Profile ID and can be made unavailable. */
function owners(accounts: Record<string, Account>) {
  const records = controlledProfileRecords(accounts);
  const unavailable = new Set<'wallpaper' | 'asset'>();
  const contacted: string[] = [];
  const during = { wallpapers: () => {} };
  const read = <A>(owner: 'wallpaper' | 'asset', value: () => A) =>
    Effect.suspend(() => {
      contacted.push(owner);
      return unavailable.has(owner)
        ? Effect.fail(new AccessExportUnavailable({ owner, cause: 'controlled outage' }))
        : Effect.sync(value);
    });
  const layer = Layer.merge(
    Layer.succeed(ProfileRecordStore, records.store),
    Layer.succeed(OwnedRecords, {
      wallpapers: (profileId) =>
        read('wallpaper', () => {
          during.wallpapers();
          return accounts[profileId]?.wallpapers ?? [];
        }),
      assets: (profileId) => read('asset', () => accounts[profileId]?.assets ?? []),
    })
  );
  const setAvailable = (owner: 'user' | 'wallpaper' | 'asset', available: boolean) => {
    if (owner === 'user') records.control.unavailable = !available;
    else if (available) unavailable.delete(owner);
    else unavailable.add(owner);
  };
  return { layer, setAvailable, erase: records.erase, contacted, during };
}
async function outcomeFor(
  profileId: string,
  controlled: ReturnType<typeof owners>,
  profileEvidenceRetentionDays = 30
) {
  const runtime = ManagedRuntime.make(
    accessExportsLayer({ profileEvidenceRetentionDays }).pipe(Layer.provide(controlled.layer))
  );
  try {
    return await runtime.runPromise(AccessExports.use((exports) => exports.export({ profileId })));
  } finally {
    await runtime.dispose();
  }
}

async function exportFor(...request: Parameters<typeof outcomeFor>) {
  const outcome = await outcomeFor(...request);
  if (outcome._tag !== 'Exported') throw new Error(`Export rejected: ${outcome.reason}`);
  return outcome.data;
}

describe('access export', capabilityTests, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('combines the current records of every owner for the authenticated User only', async () => {
    const other = ada();
    const result = await exportFor(
      'user_ada',
      owners({
        user_ada: ada(),
        user_eve: { ...other, wallpapers: [], pictureAssetId: 'asset_eve' },
      })
    );
    expect(result).toEqual({
      exportedAt: now,
      profileId: 'user_ada',
      ...ada(),
    });
  });

  it('includes Profile events younger than thirty days and leaves out older ones', async () => {
    const account = ada();
    account.events = [
      event('evt_expired', new Date(now.getTime() - 30 * day)),
      event('evt_retained', new Date(now.getTime() - 30 * day + 1)),
    ];
    const result = await exportFor('user_ada', owners({ user_ada: account }));
    expect(result.events.map((entry) => entry.id)).toEqual(['evt_retained']);
  });

  it('follows a shorter configured evidence window', async () => {
    const account = ada();
    account.events = [event('evt_eight_days', new Date(now.getTime() - 8 * day))];
    const result = await exportFor('user_ada', owners({ user_ada: account }), 7);
    expect(result.events).toEqual([]);
  });

  it('exports contributions of a User who has no Profile', async () => {
    const result = await exportFor(
      'user_new',
      owners({
        user_new: { ...ada(), profile: null, aliases: [], pictureAssetId: null, events: [] },
      })
    );
    expect(result.profile).toBeNull();
    expect(result.wallpapers).toEqual(ada().wallpapers);
    expect(result.ownedWallpaperIds).toEqual(ada().ownedWallpaperIds);
  });

  it('refuses an erased User without contacting the other owners', async () => {
    const controlled = owners({ user_ada: ada() });
    controlled.erase('user_ada');
    expect(await outcomeFor('user_ada', controlled)).toMatchObject({
      _tag: 'Rejected',
      reason: 'profile-erased',
    });
    expect(controlled.contacted).toEqual([]);
  });

  it('discards an export whose User is erased while the owners are read', async () => {
    const controlled = owners({ user_ada: ada() });
    controlled.during.wallpapers = () => controlled.erase('user_ada');
    expect(await outcomeFor('user_ada', controlled)).toMatchObject({
      _tag: 'Rejected',
      reason: 'profile-erased',
    });
  });

  it.each(['user', 'wallpaper', 'asset'] as const)(
    'fails as a whole while %s is unavailable',
    async (owner) => {
      const controlled = owners({ user_ada: ada() });
      controlled.setAvailable(owner, false);
      await expect(exportFor('user_ada', controlled)).rejects.toMatchObject({
        _tag: 'AccessExportUnavailable',
        owner,
      });
      controlled.setAvailable(owner, true);
      expect((await exportFor('user_ada', controlled)).profileId).toBe('user_ada');
    }
  );
});
