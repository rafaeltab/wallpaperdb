import { describe } from 'vitest';
import { projectionDsl } from './dsl/projection.js';
import { capabilityTests } from './helpers/tags.js';
import { wallpaperTombstoneContract } from './helpers/wallpaper-tombstone-contract.js';

describe('Wallpaper tombstones', capabilityTests, () => {
  wallpaperTombstoneContract(projectionDsl.controlledWallpaperTombstones());
});
