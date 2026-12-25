import { buildColorSort, type ColorPreference, parseColorPreferences } from './colors';
import {
  buildRenditionFilter,
  parseRenditionSelection,
  type RenditionSelection,
} from './renditions';
import { buildCoverageFilter, parseSizeAndShape } from './size-and-shape';
import type { WallpaperFilter, WallpaperSort } from '@/lib/graphql/types';

export interface BrowseSearchState extends RenditionSelection {
  profileId?: string;
  after?: string;
  /** One preset or ratio of `SIZE_AND_SHAPE_OPTIONS`. */
  sizeAndShape?: string;
  color?: string;
  colors?: ColorPreference[];
}

export function parseBrowseSearch(search: Record<string, unknown>): BrowseSearchState {
  const colors = parseColorPreferences(search.colors);
  return {
    ...(colors ? { colors } : {}),
    profileId:
      typeof search.profileId === 'string' && search.profileId ? search.profileId : undefined,
    after: typeof search.after === 'string' ? search.after : undefined,
    color: normalizeBrowseColorValue(search.color),
    ...parseRenditionSelection(search),
    sizeAndShape: parseSizeAndShape(search.sizeAndShape),
  };
}

export function buildWallpaperFilter({
  profileId,
  sizeAndShape,
  ...selection
}: Pick<BrowseSearchState, 'profileId' | 'sizeAndShape' | keyof RenditionSelection>):
  | WallpaperFilter
  | undefined {
  const characteristics = buildRenditionFilter(selection);
  const coverage = buildCoverageFilter(sizeAndShape);
  const filter: WallpaperFilter = {};
  if (profileId) filter.profileId = profileId;
  if (characteristics || coverage)
    filter.rendition = { ...characteristics, ...(coverage && { coverage }) };
  return Object.keys(filter).length > 0 ? filter : undefined;
}

export function buildWallpaperSort(
  color?: string | readonly ColorPreference[]
): WallpaperSort | undefined {
  if (Array.isArray(color)) {
    const sort = buildColorSort(color);
    return sort ? { color: sort } : undefined;
  }
  const normalizedColor = normalizeBrowseColorValue(color);

  if (!normalizedColor) {
    return undefined;
  }

  return {
    color: {
      mode: 'VIBE',
      quality: 'FAVORITE',
      targets: [{ color: normalizedColor }],
    },
  };
}

export function getColorBadgeLabel(color: string): string {
  return `Color: ${normalizeBrowseColorValue(color) ?? color.toUpperCase()}`;
}

function normalizeBrowseColorValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  return /^#[0-9a-fA-F]{6}$/.test(value) ? value.toUpperCase() : undefined;
}

/** The router keeps unknown address parameters in the search, so only parsed values count. */
export function hasBrowseFilters(search: BrowseSearchState): boolean {
  const { after, ...filters } = parseBrowseSearch({ ...search });
  return Object.values(filters).some((value) => value !== undefined);
}

export function updateBrowseSearch(
  previous: BrowseSearchState,
  changes: Partial<Omit<BrowseSearchState, 'after'>>
): BrowseSearchState {
  const next = { ...previous, ...changes, after: undefined };
  if ('colors' in changes) {
    next.color = undefined;
    next.colors = changes.colors?.length ? changes.colors : undefined;
  }
  return next;
}
export function normalizeProfileSearch(value: string): string {
  return value.trim().replace(/^@/, '').trim().toLowerCase();
}
