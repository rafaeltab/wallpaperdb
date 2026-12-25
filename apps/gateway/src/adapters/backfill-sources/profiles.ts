import { PublicProfileSnapshotSchema } from '@wallpaperdb/events';
import { DateTime } from 'effect';
import type { OwnerCollection } from './owner-collection.js';

/** User's current Profiles. Each snapshot is the one that the event of its revision carries. */
export function profileCollection(origin: string): OwnerCollection {
  return {
    collection: 'profiles',
    origin,
    toChange: ({ id, revision, snapshot }) => {
      const profile = PublicProfileSnapshotSchema.safeParse(snapshot).data;
      if (profile === undefined || profile.id !== id || profile.version !== revision)
        return undefined;
      return {
        _tag: 'ProfilePublished',
        profile,
        occurrence: {
          source: 'https://wallpaperdb/user',
          id: `backfill:${id}:${revision}`,
          occurredAt: DateTime.formatIso(DateTime.makeUnsafe(profile.updatedAt)),
        },
      };
    },
  };
}
