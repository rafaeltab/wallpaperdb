import { describe } from 'vitest';
import { wallpaperTombstoneContract } from './dsl/contracts/wallpaper-tombstone-contract.js';
import { projectionDsl } from './dsl/projection.js';
import { capabilityTests } from './tags.js';

describe('Wallpaper tombstones', capabilityTests, () => {
  wallpaperTombstoneContract(projectionDsl.controlledWallpaperTombstones());
});
