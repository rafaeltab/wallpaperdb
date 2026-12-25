import { Effect, Layer, Schema } from 'effect';
import { resolveColorRanking } from './colors.js';
import type {
  ColorRanking,
  CursorValue,
  InvalidSearch,
  ProfileSearchOutcome,
  SearchOutcome,
  RenditionSelection,
  SearchProfiles,
  SearchBatch,
  SearchSelection,
  SearchWallpapers,
} from './contract.js';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  type CatalogueUnavailable,
} from './contract.js';
import * as messages from './messages.js';
import { resolveRendition } from './renditions.js';

const pageSizeSchema = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100));

const validPageSizes = Schema.is(
  Schema.Struct({ first: Schema.optional(pageSizeSchema), last: Schema.optional(pageSizeSchema) })
);

/** Catalogue pagination defaults to 10 and accepts at most 100 results per page. */
export function resolvePageSize(
  query: Pick<SearchWallpapers, 'first' | 'last'>
): number | InvalidSearch {
  return validPageSizes(query)
    ? (query.first ?? query.last ?? 10)
    : { _tag: 'InvalidSearch', reason: messages.pageSizeOutOfRange };
}

const validProfilePageSize = Schema.is(
  Schema.Struct({
    first: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  })
);

const validProfileQuery = Schema.is(
  Schema.NonEmptyString.check(
    Schema.makeFilter((value) => [...value].length <= 100, {
      expected: messages.profileQueryExpectation,
    })
  )
);

const validProfileCursorInput = Schema.is(Schema.NonEmptyString.check(Schema.isMaxLength(2048)));

const validWallpaperCursor = Schema.is(Schema.Tuple([Schema.NonEmptyString]));

const validColorWallpaperCursor = Schema.is(Schema.Tuple([Schema.Finite, Schema.NonEmptyString]));

const validProfileCursor = Schema.is(
  Schema.Tuple([
    Schema.Literal('profiles'),
    Schema.String,
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 })),
    Schema.NonEmptyString,
  ])
);

/** Profile discovery defaults to 10 results and accepts at most 50 per page. */
export function resolveProfilePageSize(
  query: Pick<SearchProfiles, 'first'>
): number | InvalidSearch {
  return validProfilePageSize(query)
    ? (query.first ?? 10)
    : { _tag: 'InvalidSearch', reason: messages.profilePageSizeOutOfRange };
}

function isInvalidSearch(resolved: object | undefined): resolved is InvalidSearch {
  return resolved !== undefined && '_tag' in resolved;
}

function wallpaperSelection(
  query: SearchWallpapers,
  limit: number,
  backward: boolean,
  { rendition, color }: { rendition?: RenditionSelection; color?: ColorRanking },
  searchAfter: CursorValue[] | undefined
): SearchSelection {
  return {
    size: limit + 1,
    sortOrder: color ? (backward ? 'asc' : 'desc') : backward ? 'desc' : 'asc',
    ...(query.profileId !== undefined ? { profileId: query.profileId } : {}),
    ...(rendition !== undefined ? { rendition } : {}),
    ...(query.variants !== undefined ? { variantFilters: query.variants } : {}),
    ...(color ? { color } : {}),
    ...(searchAfter ? { searchAfter } : {}),
  };
}

export function catalogueLayer(): Layer.Layer<Catalogue, never, CatalogueRead | CatalogueCursors> {
  return Layer.effect(
    Catalogue,
    Effect.gen(function* () {
      const read = yield* CatalogueRead;
      const cursors = yield* CatalogueCursors;

      function* decodePosition(
        token: string | undefined,
        validValues: (values: CursorValue[]) => boolean
      ) {
        if (!token) return undefined;
        const position = yield* cursors.decode(token);
        if (position._tag === 'InvalidCursor') return position;
        return validValues(position.values) ? position : ({ _tag: 'InvalidCursor' } as const);
      }

      function* encodePageEdges(
        entries: ReadonlyArray<{ cursor: CursorValue[] }>,
        prefix?: CursorValue[]
      ) {
        const valuesFor = (entry: { cursor: CursorValue[] }) =>
          prefix ? [...prefix, ...entry.cursor] : entry.cursor;
        const first = entries[0];
        const last = entries.at(-1);
        const startCursor = first ? yield* cursors.encode(valuesFor(first)) : null;
        const endCursor = last ? yield* cursors.encode(valuesFor(last)) : null;
        return { startCursor, endCursor };
      }

      function* wallpaperPage(
        result: SearchBatch,
        limit: number,
        backward: boolean,
        query: SearchWallpapers
      ) {
        const hasMore = result.entries.length > limit;
        const entries = result.entries.slice(0, limit);
        if (backward) entries.reverse();
        const edges = yield* encodePageEdges(entries);
        return {
          _tag: 'Found',
          value: {
            wallpapers: entries.map((entry) => entry.wallpaper),
            pageInfo: {
              hasNextPage: backward ? entries.length > 0 : hasMore,
              hasPreviousPage: backward ? hasMore : Boolean(query.after),
              ...edges,
            },
          },
        } as const;
      }

      const search = Effect.fn('catalogue.search')(function* (
        query: SearchWallpapers
      ): Effect.fn.Return<SearchOutcome, CatalogueUnavailable> {
        const limit = resolvePageSize(query);
        if (typeof limit !== 'number') return limit;
        const color = query.color === undefined ? undefined : resolveColorRanking(query.color);
        if (isInvalidSearch(color)) return color;
        const rendition = resolveRendition(query.rendition);
        if (isInvalidSearch(rendition)) return rendition;
        const position = yield* decodePosition(
          query.after || query.before,
          color ? validColorWallpaperCursor : validWallpaperCursor
        );
        if (position?._tag === 'InvalidCursor') return position;
        const backward = query.last !== undefined && query.before !== undefined;
        const result = yield* read.search(
          wallpaperSelection(query, limit, backward, { rendition, color }, position?.values)
        );
        return yield* wallpaperPage(result, limit, backward, query);
      });
      const searchProfiles = Effect.fn('catalogue.searchProfiles')(function* (
        input: SearchProfiles
      ): Effect.fn.Return<ProfileSearchOutcome, CatalogueUnavailable> {
        const query = input.query.trim().replace(/^@/, '').trim().toLowerCase();
        if (!validProfileQuery(query))
          return {
            _tag: 'InvalidSearch',
            reason: messages.profileQueryLengthOutOfRange,
          };
        const limit = resolveProfilePageSize(input);
        if (typeof limit !== 'number') return limit;
        if (input.after !== undefined && !validProfileCursorInput(input.after))
          return { _tag: 'InvalidCursor' };
        const position = yield* decodePosition(
          input.after,
          (values) => validProfileCursor(values) && values[1] === query
        );
        if (position?._tag === 'InvalidCursor') return position;
        const result = yield* read.searchProfiles({
          query,
          size: limit + 1,
          ...(position ? { searchAfter: position.values.slice(2) } : {}),
        });
        const entries = result.entries.slice(0, limit);
        const edges = yield* encodePageEdges(entries, ['profiles', query]);
        return {
          _tag: 'Found',
          value: {
            profiles: entries.map((entry) => entry.profile),
            pageInfo: {
              hasNextPage: result.entries.length > limit,
              hasPreviousPage: input.after !== undefined,
              ...edges,
            },
          },
        };
      });
      return Catalogue.of({
        search,
        searchProfiles,
        wallpaper: Effect.fn('catalogue.wallpaper')((id: string) => read.wallpaper(id)),
        profile: Effect.fn('catalogue.profile')((id: string) => read.profile(id)),
        profileByHandle: Effect.fn('catalogue.profileByHandle')(function* (handle: string) {
          const profile = yield* read.profileByHandle(handle.toLowerCase());
          return profile
            ? {
                profile,
                requestedHandle: handle,
                isAlias: profile.handle !== handle.toLowerCase(),
                canonicalHandle: profile.handle,
              }
            : null;
        }),
        profiles: Effect.fn('catalogue.profiles')((ids: string[]) => read.profiles(ids)),
      });
    })
  );
}
