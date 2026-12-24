import { describe } from 'vitest';
import type { ExportedProfile, ProfileRecords } from '../src/capabilities/access-export/index.js';
import { profileRecordStoreContract } from './contracts/access-export-records.js';
import { controlledProfileRecords } from './helpers/access-export-records.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

describe('controlled ProfileRecordStore contract', drivenAdapterUnitTests, () => {
  profileRecordStoreContract(() => {
    const { store, accounts, erase } = controlledProfileRecords();
    const append = (
      records: ProfileRecords | undefined,
      type: string,
      profile: ExportedProfile
    ) => {
      const events = records?.events ?? [];
      accounts.set(profile.id, {
        aliases: [],
        pictureAssetId: null,
        ownedWallpaperIds: records?.ownedWallpaperIds ?? [],
        profile,
        events: [
          ...events,
          {
            id: `${profile.id}-${events.length}`,
            type,
            occurredAt: profile.updatedAt.toISOString(),
            change: {},
            profile: { version: profile.version },
          },
        ],
      });
    };
    return {
      store,
      erase: async (id) => erase(id),
      create: async (id, handle, now) =>
        append(undefined, 'profile.created', {
          id,
          handle,
          displayName: 'Ada',
          biographyMarkdown: '',
          version: 1,
          lastHandleChangedAt: null,
          createdAt: now,
          updatedAt: now,
        }),
      own: async (id, wallpaperId) => {
        const records = accounts.get(id);
        accounts.set(id, {
          profile: null,
          aliases: [],
          pictureAssetId: null,
          events: [],
          ...records,
          ownedWallpaperIds: [...(records?.ownedWallpaperIds ?? []), wallpaperId].sort(),
        });
      },
      rename: async (id, displayName, now) => {
        const records = accounts.get(id);
        if (!records?.profile) throw new Error('Create the Profile first');
        const { profile } = records;
        append(records, 'profile.updated', {
          ...profile,
          displayName,
          version: profile.version + 1,
          updatedAt: now,
        });
      },
    };
  });
});
