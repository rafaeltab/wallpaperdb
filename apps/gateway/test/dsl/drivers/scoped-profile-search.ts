import type {
  Profile,
  ProfileSearchOutcome,
  SearchProfiles,
} from '../../../src/capabilities/catalogue/index.js';
import type { AliasScope } from '../domain/aliases.js';
import type { CatalogueOutcome } from '../protocols/catalogue-protocol.js';

type SearchProfilesIn = (query: SearchProfiles) => Promise<CatalogueOutcome<ProfileSearchOutcome>>;

const QUERY_PARTS = /^(\s*@?\s*)(.*?)(\s*)$/;
const HANDLE_FRAGMENT = /^[a-z0-9-]+$/;
const SCAN_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 10;
const invalidCursor = { _tag: 'Ok', value: { _tag: 'InvalidCursor' } } as const;

/**
 * The scope's handles carry its prefix, so a logical query can only match them once it carries
 * the prefix too. Display names stay as published, so the query is also searched as written.
 */
function physicalQueries(aliases: AliasScope, query: string): string[] {
  const [, leading = '', written = '', trailing = ''] = QUERY_PARTS.exec(query) ?? [];
  const fragment = written.toLowerCase();
  if (fragment.startsWith(aliases.prefix) || !HANDLE_FRAGMENT.test(fragment)) return [query];
  return [`${leading}${aliases.handleQuery(fragment)}${trailing}`, query];
}

async function scanOwnedProfiles(
  search: SearchProfilesIn,
  aliases: AliasScope,
  query: string,
  owned: Map<string, Profile>
): Promise<CatalogueOutcome<void>> {
  let after: string | undefined;
  do {
    const outcome = await search({ query, first: SCAN_PAGE_SIZE, after });
    if (outcome._tag !== 'Ok') return outcome;
    if (outcome.value._tag !== 'Found') break;
    const { profiles, pageInfo } = outcome.value.value;
    for (const profile of profiles) {
      if (aliases.ownsProfile(profile.id) && !owned.has(profile.id)) {
        owned.set(profile.id, profile);
      }
    }
    after = pageInfo.hasNextPage ? (pageInfo.endCursor ?? undefined) : undefined;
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
 * The catalogue still validates the search; the pages are cut here, because its own pages
 * count other scopes' profiles.
 */
export async function searchScopedProfiles(
  search: SearchProfilesIn,
  aliases: AliasScope,
  query: SearchProfiles
): Promise<CatalogueOutcome<ProfileSearchOutcome>> {
  const resumed = decodeCursor(aliases, query.after);
  const validated = await search({ ...query, after: resumed ? undefined : query.after });
  if (validated._tag !== 'Ok' || validated.value._tag !== 'Found') return validated;
  if (query.after !== undefined && resumed?.query !== query.query) return invalidCursor;

  const owned = new Map<string, Profile>();
  for (const physical of physicalQueries(aliases, query.query)) {
    const scanned = await scanOwnedProfiles(search, aliases, physical, owned);
    if (scanned._tag !== 'Ok') return scanned;
  }
  const matches = [...owned.values()];
  const start = resumed ? matches.findIndex(({ id }) => id === resumed.profileId) + 1 : 0;
  const size = query.first ?? DEFAULT_PAGE_SIZE;
  const profiles = resumed && start === 0 ? [] : matches.slice(start, start + size);
  const cursorOf = (profile: Profile | undefined) =>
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
