import { buildColorSort, type ColorPreference, parseColorPreferences } from './colors';
import {
  buildRenditionFilter,
  parseRenditionSelection,
  type RenditionSelection,
} from './renditions';
import type { WallpaperFilter, WallpaperSort } from '@/lib/graphql/types';

export const BROWSE_ASPECT_RATIO_OPTIONS = [
  { value: 'device', label: 'Device' },
  { value: '16-9', label: '16:9', ratio: 16 / 9 },
  { value: '16-10', label: '16:10', ratio: 16 / 10 },
  { value: '4-3', label: '4:3', ratio: 4 / 3 },
  { value: '9-16', label: '9:16', ratio: 9 / 16 },
  { value: '1-1', label: '1:1', ratio: 1 },
  { value: '21-9', label: '21:9', ratio: 21 / 9 },
] as const;

export type BrowseAspectRatioValue = (typeof BROWSE_ASPECT_RATIO_OPTIONS)[number]['value'];
export type BrowseAspectRatioPresetValue = Exclude<BrowseAspectRatioValue, 'device'>;

export interface BrowseSearchState extends RenditionSelection {
  profileId?: string;
  after?: string;
  aspectRatio?: BrowseAspectRatioValue;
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
    aspectRatio: isBrowseAspectRatioValue(search.aspectRatio) ? search.aspectRatio : undefined,
  };
}

export function buildWallpaperFilter(
  { profileId, ...selection }: RenditionSelection & { readonly profileId?: string },
  aspectRatio?: number
): WallpaperFilter | undefined {
  const rendition = buildRenditionFilter(selection);
  const filter: WallpaperFilter = {};
  if (profileId) filter.profileId = profileId;
  if (rendition) filter.rendition = rendition;
  if (aspectRatio !== undefined) filter.variants = { aspectRatio };
  return Object.keys(filter).length > 0 ? filter : undefined;
}

export function buildAspectRatioFilter(
  aspectRatio: BrowseAspectRatioValue | undefined,
  deviceAspectRatioPreset: BrowseAspectRatioPresetValue
): WallpaperFilter | undefined {
  const resolvedAspectRatio = getAspectRatioFilterValue(aspectRatio, deviceAspectRatioPreset);

  if (resolvedAspectRatio === undefined) {
    return undefined;
  }

  return {
    variants: {
      aspectRatio: resolvedAspectRatio,
    },
  };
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

export function getAspectRatioBadgeLabel(
  aspectRatio: BrowseAspectRatioValue,
  deviceAspectRatioPreset: BrowseAspectRatioPresetValue
): string {
  return `Aspect ratio: ${getAspectRatioLabel(aspectRatio, deviceAspectRatioPreset)}`;
}

export function getAspectRatioLabel(
  aspectRatio: BrowseAspectRatioValue,
  deviceAspectRatioPreset: BrowseAspectRatioPresetValue
): string {
  if (aspectRatio === 'device') {
    return getDeviceAspectRatioOptionLabel(deviceAspectRatioPreset);
  }

  return (
    BROWSE_ASPECT_RATIO_OPTIONS.find((option) => option.value === aspectRatio)?.label ?? aspectRatio
  );
}

export function getDeviceAspectRatioOptionLabel(
  deviceAspectRatioPreset: BrowseAspectRatioPresetValue
): string {
  return `Device ${getAspectRatioPresetLabel(deviceAspectRatioPreset)}`;
}

export function resolveClosestAspectRatioPreset(ratio: number): BrowseAspectRatioPresetValue {
  let closestPreset: BrowseAspectRatioPresetValue = '16-9';
  let closestDistance = Number.POSITIVE_INFINITY;

  for (const option of BROWSE_ASPECT_RATIO_OPTIONS) {
    if (!('ratio' in option)) {
      continue;
    }

    const distance = Math.abs(option.ratio - ratio);
    if (distance < closestDistance) {
      closestDistance = distance;
      closestPreset = option.value;
    }
  }

  return closestPreset;
}

export function getAspectRatioFilterValue(
  aspectRatio: BrowseAspectRatioValue | undefined,
  deviceAspectRatioPreset: BrowseAspectRatioPresetValue
): number | undefined {
  if (!aspectRatio) {
    return undefined;
  }

  const preset = aspectRatio === 'device' ? deviceAspectRatioPreset : aspectRatio;
  const option = BROWSE_ASPECT_RATIO_OPTIONS.find((option) => option.value === preset);
  return option && 'ratio' in option ? option.ratio : undefined;
}

function isBrowseAspectRatioValue(value: unknown): value is BrowseAspectRatioValue {
  return (
    value === 'device' ||
    value === '16-9' ||
    value === '16-10' ||
    value === '4-3' ||
    value === '9-16' ||
    value === '1-1' ||
    value === '21-9'
  );
}

function getAspectRatioPresetLabel(aspectRatio: BrowseAspectRatioPresetValue): string {
  return (
    BROWSE_ASPECT_RATIO_OPTIONS.find((option) => option.value === aspectRatio)?.label ?? aspectRatio
  );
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
