import { DateTime } from 'effect';
import type {
  CursorValue,
  Profile,
  ProfileSearchBatch,
  ProfileSearchSelection,
  SearchBatch,
  SearchSelection,
  Wallpaper,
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
  const normalized = query.toLowerCase();
  const handle = profile.handle.toLowerCase();
  const displayName = profile.displayName.toLowerCase();
  const aliases = activeAliases(profile, nowMs).map((alias) => alias.handle.toLowerCase());

  if (handle === normalized) return 6;
  if (handle.startsWith(normalized)) return 5;
  if (aliases.includes(normalized)) return 4;
  if (aliases.some((alias) => alias.startsWith(normalized))) return 3;
  if (displayName.startsWith(normalized)) return 2;
  if (
    handle.includes(normalized) ||
    displayName.includes(normalized) ||
    aliases.some((alias) => alias.includes(normalized))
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

/** Orders and cuts one page the way the search adapter does: by ID, or by color rank then ID. */
export function pageWallpapers(
  candidates: readonly Wallpaper[],
  selection: SearchSelection
): SearchBatch {
  const total = candidates.length;
  if (selection.color !== undefined) {
    const scored = candidates.map((wallpaper) => ({ wallpaper, score: 1 }));
    scored.sort((left, right) => {
      const scoreDiff =
        selection.sortOrder === 'desc' ? right.score - left.score : left.score - right.score;
      if (scoreDiff !== 0) return scoreDiff;
      return selection.sortOrder === 'desc'
        ? compareCodeUnits(left.wallpaper.wallpaperId, right.wallpaper.wallpaperId)
        : compareCodeUnits(right.wallpaper.wallpaperId, left.wallpaper.wallpaperId);
    });
    const entries = scored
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
    return { entries, total };
  }

  const entries = [...candidates]
    .sort((left, right) =>
      compareWallpaperIds(left.wallpaperId, right.wallpaperId, selection.sortOrder)
    )
    .filter((item) =>
      matchesSearchAfterId(item.wallpaperId, selection.searchAfter, selection.sortOrder)
    )
    .slice(0, selection.size)
    .map((wallpaper) => ({ wallpaper, cursor: [wallpaper.wallpaperId] }));
  return { entries, total };
}

/** Ranks handle matches above alias matches above display-name matches, then orders by ID. */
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

/** The newest claim on a handle wins; the current handle beats an alias of the same generation. */
export function resolveHandle(
  profiles: readonly Profile[],
  handle: string,
  nowMs: number
): Profile | null {
  const normalized = handle.toLowerCase();
  const claims = profiles.flatMap((profile) => [
    ...(profile.handle.toLowerCase() === normalized
      ? [{ profile, generation: profile.claimGeneration, current: true }]
      : []),
    ...activeAliases(profile, nowMs)
      .filter((alias) => alias.handle.toLowerCase() === normalized)
      .map((alias) => ({ profile, generation: alias.claimGeneration, current: false })),
  ]);
  claims.sort(
    (left, right) =>
      right.generation - left.generation || Number(right.current) - Number(left.current)
  );
  return claims[0]?.profile ?? null;
}
