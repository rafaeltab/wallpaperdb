import { Effect } from 'effect';
import {
  AccessExportUnavailable,
  type ProfileRecords,
  type ProfileRecordStore,
} from '../../src/capabilities/access-export/index.js';

/** Holds records per Profile ID, with events in occurrence order, and can be made unavailable. */
export function controlledProfileRecords(initial: Readonly<Record<string, ProfileRecords>> = {}) {
  const accounts = new Map(Object.entries(initial));
  const control = { unavailable: false };
  const store: ProfileRecordStore = {
    read: (profileId, eventsAfter) =>
      Effect.suspend(() => {
        if (control.unavailable)
          return Effect.fail(
            new AccessExportUnavailable({ owner: 'user', cause: 'controlled outage' })
          );
        const account = accounts.get(profileId);
        return Effect.succeed({
          profile: account?.profile ?? null,
          aliases: account?.aliases ?? [],
          pictureAssetId: account?.pictureAssetId ?? null,
          events: (account?.events ?? []).filter(
            (entry) => new Date(entry.occurredAt) > eventsAfter
          ),
          ownedWallpaperIds: account?.ownedWallpaperIds ?? [],
        });
      }),
  };
  return { store, accounts, control };
}
