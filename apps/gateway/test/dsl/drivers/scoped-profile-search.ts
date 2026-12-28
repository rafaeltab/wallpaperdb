import type { SearchProfiles } from '../../../src/capabilities/catalogue/index.js';
import type { AliasScope } from '../domain/aliases.js';
import {
  type CatalogueOutcome,
  mapOutcome,
  type ObservedProfile,
  type ProfileSearchResult,
} from '../protocols/catalogue-protocol.js';

type SearchProfilesIn = (query: SearchProfiles) => Promise<CatalogueOutcome<ProfileSearchResult>>;

const QUERY_PARTS = /^(\s*@?\s*)(.*?)(\s*)$/;
export const HANDLE_FRAGMENT = /^[a-z0-9-]+$/;
const SCAN_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 10;
const invalidCursor = { _tag: 'Ok', value: { _tag: 'InvalidCursor' } } as const;

async function scanOwnedProfiles(
  search: SearchProfilesIn,
  aliases: AliasScope,
  query: string,
  owned: Map<string, ObservedProfile>
): Promise<CatalogueOutcome<void>> {
  const seen = new Set<string>();
  const scanned = new Set<string>();
  let after: string | undefined;
  do {
    const outcome = await search({ query, first: SCAN_PAGE_SIZE, after });
    if (outcome._tag !== 'Ok') return outcome;
    if (outcome.value._tag !== 'Found') {
      if (after !== undefined) {
        throw new Error(
          `Profile search for "${query}" returned ${outcome.value._tag} while paging after cursor ${after}`
        );
      }
      if (outcome.value._tag !== 'InvalidSearch') {
        throw new Error(
          `Profile search for "${query}" returned ${outcome.value._tag} without a cursor`
        );
      }
      break;
    }
    const { profiles, pageInfo } = outcome.value.value;
    const scannedBefore = scanned.size;
    for (const profile of profiles) {
      scanned.add(profile.id);
      if (aliases.ownsProfile(profile.id) && !owned.has(profile.id)) {
        owned.set(profile.id, profile);
      }
    }
    if (pageInfo.hasNextPage) {
      const next = pageInfo.endCursor;
      if (!next) {
        throw new Error(`Profile search for "${query}" reported hasNextPage without an endCursor`);
      }
      // Most catalogues issue a fresh cursor every time, even for a page they repeat.
      if (seen.has(next) || scanned.size === scannedBefore) {
        throw new Error(
          `Profile search for "${query}" did not advance: it repeated the page before cursor ${next}`
        );
      }
      seen.add(next);
      after = next;
    } else {
      after = undefined;
    }
  } while (after);
  return { _tag: 'Ok', value: undefined };
}

function encodeCursor(aliases: AliasScope, query: string, profileId: string): string {
  return `${aliases.prefix}.${Buffer.from(JSON.stringify([query, profileId])).toString('base64url')}`;
}

/** Anything this scope did not issue is left for the catalogue to judge. */
function decodeCursor(aliases: AliasScope, cursor: string | undefined) {
  if (!cursor?.startsWith(`${aliases.prefix}.`)) return undefined;
  try {
    const [query, profileId]: string[] = JSON.parse(
      Buffer.from(cursor.slice(aliases.prefix.length + 1), 'base64url').toString()
    );
    return { query, profileId };
  } catch {
    return undefined;
  }
}

/**
 * Searches a catalogue that other scopes write to as if it held only this scope's profiles.
 * A query that names the scope is paged by the catalogue, whose pages hold little else. Any other
 * query is validated by the catalogue and paged here, because its pages count other scopes'
 * profiles.
 */
export async function searchScopedProfiles(
  search: SearchProfilesIn,
  aliases: AliasScope,
  query: SearchProfiles
): Promise<CatalogueOutcome<ProfileSearchResult>> {
  const [, leading = '', written = '', trailing = ''] = QUERY_PARTS.exec(query.query) ?? [];
  if (written.toLowerCase().startsWith(aliases.prefix)) {
    return mapOutcome(await search(query), (outcome) => {
      if (outcome._tag !== 'Found') return outcome;
      const profiles = outcome.value.profiles.filter(({ id }) => aliases.ownsProfile(id));
      return { ...outcome, value: { ...outcome.value, profiles } };
    });
  }

  const resumed = decodeCursor(aliases, query.after);
  const validated = await search({ ...query, after: resumed ? undefined : query.after });
  if (validated._tag !== 'Ok' || validated.value._tag !== 'Found') return validated;
  if (query.after !== undefined && !resumed) {
    throw new Error(
      `The catalogue accepted cursor ${query.after}, which this scope did not issue for "${query.query}"`
    );
  }
  if (resumed && resumed.query !== query.query) return invalidCursor;

  // Handles carry the scope prefix and display names do not, so a handle-shaped query is
  // searched both ways without folding its case before the catalogue sees it.
  const physicalQueries = HANDLE_FRAGMENT.test(written.toLowerCase())
    ? [`${leading}${aliases.handleQuery(written)}${trailing}`, query.query]
    : [query.query];
  const owned = new Map<string, ObservedProfile>();
  for (const physical of physicalQueries) {
    const scanned = await scanOwnedProfiles(search, aliases, physical, owned);
    if (scanned._tag !== 'Ok') return scanned;
  }
  const matches = [...owned.values()];
  const start = resumed ? matches.findIndex(({ id }) => id === resumed.profileId) + 1 : 0;
  const size = query.first ?? DEFAULT_PAGE_SIZE;
  const profiles = resumed && start === 0 ? [] : matches.slice(start, start + size);
  const cursorOf = (profile: ObservedProfile | undefined) =>
    profile ? encodeCursor(aliases, query.query, profile.id) : null;
  return {
    _tag: 'Ok',
    value: {
      _tag: 'Found',
      value: {
        profiles,
        pageInfo: {
          hasNextPage: profiles.length > 0 && start + size < matches.length,
          hasPreviousPage: query.after !== undefined,
          startCursor: cursorOf(profiles[0]),
          endCursor: cursorOf(profiles.at(-1)),
        },
      },
    },
  };
}
