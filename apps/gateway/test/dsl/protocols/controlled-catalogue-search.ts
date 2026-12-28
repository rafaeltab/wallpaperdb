import { DateTime } from 'effect';
import {
  type ColorDescriptor,
  type ColorRanking,
  type CursorValue,
  encodeColorUtilities,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchSelection,
  type Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareWallpaperIds(left: string, right: string, sortOrder: 'asc' | 'desc'): number {
  const order = compareCodeUnits(left, right);
  return sortOrder === 'asc' ? order : -order;
}

function matchesSearchAfterId(
  id: string,
  searchAfter: readonly CursorValue[] | undefined,
  sortOrder: 'asc' | 'desc'
): boolean {
  if (!searchAfter || searchAfter.length === 0) return true;
  const cursorId = searchAfter.at(-1);
  if (typeof cursorId !== 'string') return true;
  return sortOrder === 'asc' ? id > cursorId : id < cursorId;
}

function matchesColorSearchAfter(
  score: number,
  id: string,
  searchAfter: readonly CursorValue[] | undefined,
  sortOrder: 'asc' | 'desc'
): boolean {
  if (searchAfter?.length !== 2) return true;
  const [afterScore, afterId] = searchAfter;
  if (typeof afterScore !== 'number' || typeof afterId !== 'string') return true;
  if (sortOrder === 'desc') {
    return score < afterScore || (score === afterScore && id > afterId);
  }
  return score > afterScore || (score === afterScore && id < afterId);
}

function profileSearchRank(profile: Profile, query: string, nowMs: number): number | undefined {
  const handle = profile.handle;
  const displayName = profile.displayName.toLowerCase();
  const displayQuery = query.toLowerCase();
  const aliases = activeAliases(profile, nowMs).map((alias) => alias.handle);

  if (handle === query) return 6;
  if (handle.startsWith(query)) return 5;
  if (aliases.includes(query)) return 4;
  if (aliases.some((alias) => alias.startsWith(query))) return 3;
  if (displayName.startsWith(displayQuery)) return 2;
  if (
    handle.includes(query) ||
    displayName.includes(displayQuery) ||
    aliases.some((alias) => alias.includes(query))
  ) {
    return 1;
  }
  return undefined;
}

function activeAliases(profile: Profile, nowMs: number) {
  return (profile.aliases ?? []).filter(
    (alias) =>
      !alias.expiresAt || DateTime.toEpochMillis(DateTime.makeUnsafe(alias.expiresAt)) > nowMs
  );
}

export interface MeasuredWallpaper {
  readonly wallpaper: Wallpaper;
  readonly descriptor: ColorDescriptor;
}

function colorScore(descriptor: ColorDescriptor, ranking: ColorRanking): number {
  const utilities = encodeColorUtilities(descriptor);
  let total = 0;
  for (const { key, multiplicity } of ranking.utilities) {
    const value = Math.fround(utilities[key] ?? 0);
    const factor = Math.fround(multiplicity / ranking.targetCount);
    total += Math.fround(value * factor);
  }
  return Math.fround(total);
}

export function rankWallpapers(
  candidates: readonly MeasuredWallpaper[],
  ranking: ColorRanking,
  selection: SearchSelection
): SearchBatch {
  const entries = candidates
    .map(({ wallpaper, descriptor }) => ({ wallpaper, score: colorScore(descriptor, ranking) }))
    .sort((left, right) => {
      const ascending =
        left.score - right.score ||
        compareCodeUnits(right.wallpaper.wallpaperId, left.wallpaper.wallpaperId);
      return selection.sortOrder === 'desc' ? -ascending : ascending;
    })
    .filter(({ wallpaper, score }) =>
      matchesColorSearchAfter(
        score,
        wallpaper.wallpaperId,
        selection.searchAfter,
        selection.sortOrder
      )
    )
    .slice(0, selection.size)
    .map(({ wallpaper, score }) => {
      const cursor: CursorValue[] = [score, wallpaper.wallpaperId];
      return { wallpaper, cursor };
    });
  return { entries, total: candidates.length };
}

export function pageWallpapers(
  candidates: readonly Wallpaper[],
  selection: SearchSelection
): SearchBatch {
  const entries = [...candidates]
    .sort((left, right) =>
      compareWallpaperIds(left.wallpaperId, right.wallpaperId, selection.sortOrder)
    )
    .filter((item) =>
      matchesSearchAfterId(item.wallpaperId, selection.searchAfter, selection.sortOrder)
    )
    .slice(0, selection.size)
    .map((wallpaper) => ({ wallpaper, cursor: [wallpaper.wallpaperId] }));
  return { entries, total: candidates.length };
}

export function pageProfiles(
  profiles: readonly Profile[],
  selection: ProfileSearchSelection,
  nowMs: number
): ProfileSearchBatch {
  const entries = profiles
    .flatMap((profile) => {
      const rank = profileSearchRank(profile, selection.query, nowMs);
      return rank === undefined ? [] : [{ profile, rank }];
    })
    .sort(
      (left, right) => right.rank - left.rank || compareCodeUnits(left.profile.id, right.profile.id)
    )
    .filter(({ profile, rank }) => {
      if (selection.searchAfter?.length !== 2) return true;
      const [afterRank, afterId] = selection.searchAfter;
      if (typeof afterRank !== 'number' || typeof afterId !== 'string') return true;
      return rank < afterRank || (rank === afterRank && profile.id > afterId);
    })
    .slice(0, selection.size)
    .map(({ profile, rank }) => {
      const cursor: [number, string] = [rank, profile.id];
      return { profile, cursor };
    });
  return { entries };
}

export function resolveHandle(
  profiles: readonly Profile[],
  handle: string,
  nowMs: number
): Profile | null {
  const claims = profiles.flatMap((profile) => [
    ...(profile.handle === handle
      ? [{ profile, generation: profile.claimGeneration, current: true }]
      : []),
    ...activeAliases(profile, nowMs)
      .filter((alias) => alias.handle === handle)
      .map((alias) => ({ profile, generation: alias.claimGeneration, current: false })),
  ]);
  claims.sort(
    (left, right) =>
      right.generation - left.generation || Number(right.current) - Number(left.current)
  );
  return claims[0]?.profile ?? null;
}
