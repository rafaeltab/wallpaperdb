import { Effect, Layer } from 'effect';
import { ProfileEvents, WallpaperHistory } from '../../src/capabilities/maintenance/index.js';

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

export const unusedWallpaperHistory = Layer.succeed(WallpaperHistory, { oldest: unused });
export const unusedEventBroker = Layer.merge(
  unusedWallpaperHistory,
  Layer.succeed(ProfileEvents, { publish: unused })
);
