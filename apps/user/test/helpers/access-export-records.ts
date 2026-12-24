import { Effect } from 'effect';
import {
  AccessExportErased,
  AccessExportUnavailable,
  type ProfileRecords,
  type ProfileRecordStore,
} from '../../src/capabilities/access-export/index.js';

/** Holds records per Profile ID, with events in occurrence order, and can be made unavailable. */
export function controlledProfileRecords(initial: Readonly<Record<string, ProfileRecords>> = {}) {
  const accounts = new Map(Object.entries(initial));
  const control = { unavailable: false };
  const erased = new Set<string>();
  const outage = () =>
    Effect.fail(new AccessExportUnavailable({ owner: 'user', cause: 'controlled outage' }));
  const store: ProfileRecordStore = {
    isErased: (profileId) =>
      Effect.suspend(() =>
        control.unavailable ? outage() : Effect.succeed(erased.has(profileId))
      ),
    read: (profileId, eventsAfter) =>
      Effect.suspend((): ReturnType<ProfileRecordStore['read']> => {
        if (control.unavailable) return outage();
        if (erased.has(profileId)) return Effect.fail(new AccessExportErased());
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
  const erase = (profileId: string) => {
    accounts.delete(profileId);
    erased.add(profileId);
  };
  return { store, accounts, control, erase };
}
