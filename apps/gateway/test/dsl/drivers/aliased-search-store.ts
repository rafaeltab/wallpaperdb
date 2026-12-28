import { Effect } from 'effect';
import type { CatalogueRead } from '../../../src/capabilities/catalogue/index.js';
import type { ProjectCatalogue } from '../../../src/capabilities/projection/index.js';
import {
  aliasChange,
  aliasContributor,
  unaliasProfile,
  unaliasWallpaper,
} from '../domain/alias-translation.js';
import type { AliasScope } from '../domain/aliases.js';
import { HANDLE_FRAGMENT } from './scoped-profile-search.js';

export interface SearchStore {
  readonly adapter: { readonly read: CatalogueRead };
  readonly project: ProjectCatalogue;
}

export interface AliasedSearchStore {
  readonly read: CatalogueRead;
  readonly project: ProjectCatalogue;
}

function handleQuery(aliases: AliasScope, query: string): string {
  const namesScope = query.toLowerCase().startsWith(aliases.prefix);
  if (!namesScope && !HANDLE_FRAGMENT.test(query)) {
    throw new Error(`Scope "${query}" through aliases, because only Handles are aliased`);
  }
  return aliases.handleQuery(query);
}

/** Search cursors hold physical IDs, because the store alone interprets them. */
export function aliasSearchStore(
  { adapter: { read }, project }: SearchStore,
  aliases: AliasScope
): AliasedSearchStore {
  return {
    project: { record: (change) => project.record(aliasChange(aliases, change)) },
    read: {
      wallpaper: (id) =>
        Effect.map(
          read.wallpaper(aliases.wallpaper(id)),
          (wallpaper) => wallpaper && unaliasWallpaper(aliases, wallpaper)
        ),
      search: (selection) =>
        Effect.map(read.search(aliasContributor(aliases, selection)), (batch) => ({
          ...batch,
          entries: batch.entries.map((entry) => ({
            ...entry,
            wallpaper: unaliasWallpaper(aliases, entry.wallpaper),
          })),
        })),
      profile: (id) =>
        Effect.map(
          read.profile(aliases.profile(id)),
          (profile) => profile && unaliasProfile(aliases, profile)
        ),
      profiles: (ids) =>
        Effect.map(read.profiles(ids.map((id) => aliases.profile(id))), (profiles) =>
          profiles.map((profile) => profile && unaliasProfile(aliases, profile))
        ),
      profileByHandle: (handle) =>
        Effect.map(
          read.profileByHandle(aliases.handleQuery(handle)),
          (profile) => profile && unaliasProfile(aliases, profile)
        ),
      searchProfiles: (selection) =>
        Effect.map(
          read.searchProfiles({ ...selection, query: handleQuery(aliases, selection.query) }),
          (batch) => ({
            ...batch,
            entries: batch.entries.map((entry) => ({
              ...entry,
              profile: unaliasProfile(aliases, entry.profile),
            })),
          })
        ),
    },
  };
}
