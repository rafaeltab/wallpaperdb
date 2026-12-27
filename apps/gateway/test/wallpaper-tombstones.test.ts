import { describe } from 'vitest';
import { wallpaperTombstoneContract } from './dsl/contracts/wallpaper-tombstone-contract.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests } from './tags.js';

describe('Wallpaper tombstones', capabilityTests, () => {
  wallpaperTombstoneContract(gatewayDsl.catalogue.inProcessScoped());
});
