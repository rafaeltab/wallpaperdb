import { Effect } from 'effect';

const unused = () => Effect.die('Unexpected maintenance task');
/** For tests that expect only the operations they override. */
export const unusedMaintenance = {
  publishPending: unused,
  cleanupEvents: unused,
  prunePublications: unused,
  expireAliases: unused,
  recordAssetCapabilities: unused,
  recordWallpaperOwnership: unused,
  wallpaperDeleted: unused,
  forgetDeletedWallpapers: unused,
};
