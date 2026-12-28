import { Schema } from 'effect';
import type {
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import {
  type CatalogueOutcome,
  mapOutcome,
  type ProfileByHandleLookup,
  type ProfileSearchResult,
  type PublicProfile,
  type WallpaperWithProfile,
} from '../protocols/catalogue-protocol.js';
import {
  decodeProfile,
  encodeWallpaperSearch,
  PAGE_INFO_FIELDS,
  type PageInfo,
  PageInfoSchema,
  PROFILE_FIELDS,
  ProfileNodeSchema,
  type WallpaperDetail,
  wallpaperDetails,
} from './graphql-codec.js';
import type { CatalogueQueryDriver } from './types.js';

export type GraphqlExecutor = (
  query: string,
  variables?: Record<string, unknown>
) => Promise<{ readonly status: number; readonly body: unknown }>;

const EnvelopeSchema = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  errors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        message: Schema.String,
        extensions: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.String) })),
      })
    )
  ),
});

type SearchRejection = Exclude<SearchOutcome, { _tag: 'Found' }>;

export interface WallpaperPage<A> {
  readonly wallpapers: A[];
  readonly pageInfo: PageInfo;
}

function connectionOf<Node>(node: Schema.Decoder<Node>) {
  return Schema.Struct({
    edges: Schema.Array(Schema.Struct({ node })),
    pageInfo: PageInfoSchema,
  });
}

function rejectSearch(code: string | undefined, reason: string): SearchRejection | undefined {
  if (code === 'INVALID_CURSOR') return { _tag: 'InvalidCursor' };
  if (code === 'BAD_USER_INPUT') return { _tag: 'InvalidSearch', reason };
  return undefined;
}

const decodeProfileNode = Schema.decodeUnknownSync(Schema.NullOr(ProfileNodeSchema));
const MAX_PROFILE_BATCH_ALIASES = 20;

export class GraphqlCatalogueQueries implements CatalogueQueryDriver {
  constructor(private readonly execute: GraphqlExecutor) {}

  private async send<A, R = never>(
    operation: string,
    decode: (data: Readonly<Record<string, unknown>>) => A,
    document: string,
    variables: Record<string, unknown>,
    reject: (code: string | undefined, message: string) => R | undefined = () => undefined
  ): Promise<CatalogueOutcome<A | R>> {
    const { status, body } = await this.execute(document, variables);
    if (status !== 200) {
      throw new Error(`GraphQL ${operation} failed with HTTP ${status}`);
    }
    const { data, errors } = Schema.decodeUnknownSync(EnvelopeSchema)(body);
    if (errors && errors.length > 0) {
      const outcomes = errors.map((error): CatalogueOutcome<R> => {
        const code = error.extensions?.code;
        if (code === 'SERVICE_UNAVAILABLE') return { _tag: 'Unavailable', cause: error.message };
        const rejection = reject(code, error.message);
        if (rejection === undefined) {
          throw new Error(`GraphQL ${operation} failed: ${error.message}`);
        }
        return { _tag: 'Ok', value: rejection };
      });
      const [first, ...rest] = outcomes;
      if (first === undefined) {
        throw new Error(`GraphQL ${operation} failed without error details`);
      }
      const outcomeKey = (outcome: CatalogueOutcome<R>) => {
        if (outcome._tag === 'Unavailable') return 'Unavailable';
        const value = outcome.value;
        return typeof value === 'object' && value !== null && '_tag' in value
          ? `Ok:${String(value._tag)}`
          : 'Ok';
      };
      const firstKey = outcomeKey(first);
      if (rest.some((outcome) => outcomeKey(outcome) !== firstKey)) {
        throw new Error(
          `GraphQL ${operation} returned mixed errors: ${errors.map((error) => error.message).join('; ')}`
        );
      }
      return first;
    }
    if (!data) {
      throw new Error(`GraphQL ${operation} returned no data`);
    }
    return { _tag: 'Ok', value: decode(data) };
  }

  private request<A, R = never>(
    field: string,
    schema: Schema.Decoder<A>,
    document: string,
    variables: Record<string, unknown>,
    reject?: (code: string | undefined, message: string) => R | undefined
  ): Promise<CatalogueOutcome<A | R>> {
    const decode = Schema.decodeUnknownSync(schema);
    return this.send(
      field,
      (data) => {
        if (!Object.hasOwn(data, field)) {
          throw new Error(`GraphQL ${field} response omitted field "${field}"`);
        }
        return decode(data[field]);
      },
      document,
      variables,
      reject
    );
  }

  async getWallpaperAs<Node, A>(
    detail: WallpaperDetail<Node, A>,
    id: string
  ): Promise<CatalogueOutcome<A | null>> {
    const outcome = await this.request(
      'getWallpaper',
      Schema.NullOr(detail.node),
      `query ($wallpaperId: ID!) { getWallpaper(wallpaperId: $wallpaperId) { ${detail.fields} } }`,
      { wallpaperId: id }
    );
    return mapOutcome(outcome, (node) => (node === null ? null : detail.decode(node)));
  }

  async browseWallpapersAs<Node, A>(
    detail: WallpaperDetail<Node, A>,
    query: SearchWallpapers = {}
  ): Promise<CatalogueOutcome<{ _tag: 'Found'; value: WallpaperPage<A> } | SearchRejection>> {
    const outcome = await this.request(
      'searchWallpapers',
      connectionOf(detail.node),
      `query ($filter: WallpaperFilter, $sort: WallpaperSort, $first: Int, $after: String, $last: Int, $before: String) {
        searchWallpapers(filter: $filter, sort: $sort, first: $first, after: $after, last: $last, before: $before) {
          edges { node { ${detail.fields} } }
          pageInfo { ${PAGE_INFO_FIELDS} }
        }
      }`,
      encodeWallpaperSearch(query),
      rejectSearch
    );
    return mapOutcome(outcome, (found) =>
      '_tag' in found
        ? found
        : {
            _tag: 'Found' as const,
            value: {
              wallpapers: found.edges.map((edge) => detail.decode(edge.node)),
              pageInfo: found.pageInfo,
            },
          }
    );
  }

  /** Follows every page, since the Gateway caps how many wallpapers one page may hold. */
  async browseAllWallpapersAs<Node, A extends { readonly wallpaperId: string }>(
    detail: WallpaperDetail<Node, A>,
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<CatalogueOutcome<A[]>> {
    const wallpapers: A[] = [];
    const seenCursors = new Set<string>();
    const seenWallpapers = new Set<string>();
    let after: string | undefined;
    do {
      const remaining = (query.first ?? Number.POSITIVE_INFINITY) - wallpapers.length;
      if (remaining <= 0) break;
      const outcome = await this.browseWallpapersAs(detail, {
        ...query,
        first: Math.min(detail.maxPageSize, remaining),
        after,
      });
      if (outcome._tag === 'Unavailable') return outcome;
      if (outcome.value._tag !== 'Found') {
        throw new Error(`GraphQL searchWallpapers failed: ${outcome.value._tag}`);
      }
      const page = outcome.value.value;
      const seenBefore = seenWallpapers.size;
      for (const wallpaper of page.wallpapers) seenWallpapers.add(wallpaper.wallpaperId);
      wallpapers.push(...page.wallpapers);
      if (page.pageInfo.hasNextPage) {
        const next = page.pageInfo.endCursor;
        if (!next) {
          throw new Error('Wallpaper search reported hasNextPage without an endCursor');
        }
        if (seenCursors.has(next) || seenWallpapers.size === seenBefore) {
          throw new Error(
            `Wallpaper search did not advance: it repeated the page before cursor ${next}`
          );
        }
        seenCursors.add(next);
        after = next;
      } else {
        after = undefined;
      }
    } while (after);
    return { _tag: 'Ok', value: wallpapers };
  }

  getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>> {
    return this.getWallpaperAs(wallpaperDetails.single, id);
  }

  browseWallpapers(query?: SearchWallpapers): Promise<CatalogueOutcome<SearchOutcome>> {
    return this.browseWallpapersAs(wallpaperDetails.listed, query);
  }

  browseWallpapersWithProfiles(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<CatalogueOutcome<WallpaperWithProfile[]>> {
    return this.browseAllWallpapersAs(wallpaperDetails.withProfile, query);
  }

  async getProfile(id: string): Promise<CatalogueOutcome<PublicProfile | null>> {
    const outcome = await this.request(
      'profile',
      Schema.NullOr(ProfileNodeSchema),
      `query ($id: ID!) { profile(id: $id) { ${PROFILE_FIELDS} } }`,
      { id }
    );
    return mapOutcome(outcome, (node) => (node === null ? null : decodeProfile(node)));
  }

  async getProfileByHandle(
    handle: string
  ): Promise<CatalogueOutcome<ProfileByHandleLookup<PublicProfile>>> {
    const outcome = await this.request(
      'profileByHandle',
      Schema.NullOr(
        Schema.Struct({
          requestedHandle: Schema.String,
          isAlias: Schema.Boolean,
          canonicalHandle: Schema.String,
          profile: ProfileNodeSchema,
        })
      ),
      `query ($handle: String!) {
        profileByHandle(handle: $handle) {
          requestedHandle isAlias canonicalHandle profile { ${PROFILE_FIELDS} }
        }
      }`,
      { handle }
    );
    return mapOutcome(outcome, (found) =>
      found === null ? null : { ...found, profile: decodeProfile(found.profile) }
    );
  }

  async getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<PublicProfile | null>>> {
    if (ids.length === 0) return { _tag: 'Ok', value: [] };
    const profiles: Array<PublicProfile | null> = [];
    for (let offset = 0; offset < ids.length; offset += MAX_PROFILE_BATCH_ALIASES) {
      const chunk = ids.slice(offset, offset + MAX_PROFILE_BATCH_ALIASES);
      const outcome = await this.send(
        'profile batch',
        (data) =>
          chunk.map((_, index) => {
            const alias = `p${index}`;
            if (!Object.hasOwn(data, alias)) {
              throw new Error(`GraphQL profile batch response omitted field "${alias}"`);
            }
            return decodeProfileNode(data[alias]);
          }),
        `query (${chunk.map((_, index) => `$id${index}: ID!`).join(', ')}) {
          ${chunk.map((_, index) => `p${index}: profile(id: $id${index}) { ${PROFILE_FIELDS} }`).join('\n')}
        }`,
        Object.fromEntries(chunk.map((id, index) => [`id${index}`, id]))
      );
      if (outcome._tag !== 'Ok') return outcome;
      profiles.push(...outcome.value.map((node) => node && decodeProfile(node)));
    }
    return { _tag: 'Ok', value: profiles };
  }

  async searchProfiles(
    query: SearchProfiles
  ): Promise<CatalogueOutcome<ProfileSearchResult<PublicProfile>>> {
    const outcome = await this.request(
      'searchProfiles',
      connectionOf(ProfileNodeSchema),
      `query ($query: String!, $first: Int, $after: String) {
        searchProfiles(query: $query, first: $first, after: $after) {
          edges { node { ${PROFILE_FIELDS} } }
          pageInfo { ${PAGE_INFO_FIELDS} }
        }
      }`,
      {
        query: query.query,
        ...(query.first !== undefined ? { first: query.first } : {}),
        ...(query.after !== undefined ? { after: query.after } : {}),
      },
      rejectSearch
    );
    return mapOutcome(outcome, (found) =>
      '_tag' in found
        ? found
        : {
            _tag: 'Found' as const,
            value: {
              profiles: found.edges.map((edge) => decodeProfile(edge.node)),
              pageInfo: found.pageInfo,
            },
          }
    );
  }
}
