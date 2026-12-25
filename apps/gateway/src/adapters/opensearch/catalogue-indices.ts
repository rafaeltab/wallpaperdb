import type { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { assetCapabilitiesIndexMapping } from './asset-capabilities.js';
import { assetColorsIndexMapping } from './asset-colors.js';
import { searchBackfillStore } from './backfills.js';
import type { SearchRequest } from './conditional-write.js';
import { ensureIndex } from './indices.js';
import { profilesIndexMapping, wallpapersIndexMapping } from './mappings.js';

export interface IndexOptions {
  readonly wallpaperIndex?: string;
  readonly profileIndex?: string;
  readonly assetColorsIndex?: string;
  readonly assetCapabilitiesIndex?: string;
  readonly projectionVersion?: number;
  /** The backfills that fill each index. They don't become required for an index that exists. */
  readonly backfills?: {
    readonly wallpapers?: readonly string[];
    readonly profiles?: readonly string[];
  };
}

/** The names of the indices that one deployment reads and writes. */
export interface CatalogueIndices {
  readonly wallpapers: string;
  readonly profiles: string;
  readonly assetColors: string;
  readonly assetCapabilities: string;
}

export const catalogueIndices = (options: IndexOptions): CatalogueIndices => ({
  wallpapers: options.wallpaperIndex ?? 'wallpapers',
  profiles: options.profileIndex ?? 'profiles',
  assetColors: options.assetColorsIndex ?? 'asset-colors',
  assetCapabilities: options.assetCapabilitiesIndex ?? 'asset-capabilities',
});

/** Creates missing indices, refuses those of another projection version, and returns the store
 * that records which backfills filled them. */
export const openIndices = Effect.fnUntraced(function* (
  request: SearchRequest,
  client: Client,
  names: CatalogueIndices,
  { projectionVersion = 1, backfills = {} }: IndexOptions
) {
  const { wallpapers = [], profiles = [] } = backfills;
  const open = (
    name: string,
    mapping: Parameters<typeof ensureIndex>[2]['mapping'],
    sources: readonly string[] = []
  ) => ensureIndex(request, client, { name, mapping, projectionVersion, backfills: sources });
  const wallpaperBuild = yield* open(names.wallpapers, wallpapersIndexMapping, wallpapers);
  const profileBuild = yield* open(names.profiles, profilesIndexMapping, profiles);
  // The backfill of the colors is recorded with the Wallpaper index. Only events fill the capabilities.
  yield* open(names.assetColors, assetColorsIndexMapping);
  yield* open(names.assetCapabilities, assetCapabilitiesIndexMapping);
  return yield* searchBackfillStore(request, client, [
    { build: wallpaperBuild, sources: wallpapers },
    { build: profileBuild, sources: profiles },
  ]);
});
