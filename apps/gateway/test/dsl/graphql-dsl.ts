import { expect } from 'vitest';
import type {
  CatalogueUnavailable,
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type { GraphqlHarness, GraphqlResponse } from './protocols/graphql-protocol.js';

export type GraphqlWallpaperSelection =
  | 'id'
  | 'summary'
  | 'assetUrl'
  | 'assetFull'
  | 'details'
  | 'profilePicture';

export type GraphqlWallpaperSearchSelection = 'id' | 'legacyUserId' | 'withProfile';

export interface GraphqlWallpaperSearchOptions {
  readonly filter?: {
    readonly profileId?: string | null;
    readonly userId?: string | null;
    readonly rendition?: null;
  } | null;
  readonly sort?: null;
  readonly first?: number | null;
  readonly after?: string | null;
  readonly last?: number | null;
  readonly before?: string | null;
  readonly fields?: GraphqlWallpaperSearchSelection;
  readonly headers?: Record<string, string>;
}

const WALLPAPER_SELECTIONS: Record<GraphqlWallpaperSelection, string> = {
  id: 'wallpaperId',
  summary: 'wallpaperId profileId userId uploadedAt updatedAt asset { id url }',
  assetUrl: 'asset { url }',
  assetFull: `asset {
    id url capabilities {
      kind format motion range gamut
      depth { kind bits baseBits mapBits }
      alpha
      coverage {
        width height
        limits { maxWidth maxHeight maxPixels maxAnimationFrames maxAnimationPixels maxOutputBytes fits }
      }
    }
  }`,
  details: `wallpaperId profileId uploadedAt updatedAt
    profile { id version handle displayName picture { id } canonicalPath }
    asset {
      id url capabilities {
        kind format motion range gamut
        depth { kind bits baseBits mapBits }
        alpha
        coverage { width height limits { maxWidth maxHeight maxPixels fits } }
      }
    }`,
  profilePicture: 'profile { picture { id hdr { format motion gamut } } }',
};

const WALLPAPER_SEARCH_SELECTIONS: Record<GraphqlWallpaperSearchSelection, string> = {
  id: 'edges { node { wallpaperId } }',
  legacyUserId: 'edges { node { userId profileId } }',
  withProfile: 'edges { node { wallpaperId profile { id } } }',
};

const PROFILE_SELECTIONS = {
  id: 'id',
  full: 'id handle displayName biographyMarkdown version createdAt updatedAt canonicalPath picture { id }',
  picture: 'picture { id hdr { format motion gamut } }',
  pictureId: 'picture { id }',
} as const;

const PROFILE_BY_HANDLE_SELECTIONS = {
  id: 'profile { id }',
  resolution:
    'requestedHandle isAlias canonicalHandle profile { id version handle canonicalPath picture { id } }',
  summary: 'profile { id } requestedHandle isAlias canonicalHandle',
  picture: 'profile { picture { id hdr { format motion gamut } } }',
} as const;

const PROFILE_SEARCH_SELECTIONS = {
  id: 'edges { node { id } }',
  page: 'edges { node { id version handle displayName canonicalPath picture { id } } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }',
  picture:
    'edges { node { id version handle displayName canonicalPath picture { id hdr { format motion gamut } } } }',
} as const;

export class GraphqlGatewayDsl {
  constructor(private readonly harness: GraphqlHarness) {}

  get inbound() {
    if (!this.harness.inbound) throw new Error('Expected controlled catalogue inbound adapter');
    return this.harness.inbound;
  }

  get catalogueDriver() {
    if (!this.harness.catalogueDriver) throw new Error('Expected real catalogue driver');
    return this.harness.catalogueDriver;
  }

  get resolvers() {
    if (!this.harness.graphql) throw new Error('Expected direct GraphQL resolvers');
    return this.harness.graphql.resolvers;
  }

  givenWallpaper(outcome: Wallpaper | null | CatalogueUnavailable) {
    this.inbound.wallpaperOutcome = outcome;
    return this;
  }

  givenProfile(outcome: Profile | null | CatalogueUnavailable) {
    this.inbound.profileOutcome = outcome;
    return this;
  }

  givenSearchOutcome(outcome: SearchOutcome | CatalogueUnavailable) {
    this.inbound.searchOutcome = outcome;
    return this;
  }

  givenProfileSearchOutcome(outcome: ProfileSearchOutcome | CatalogueUnavailable) {
    this.inbound.profileSearchOutcome = outcome;
    return this;
  }

  givenBatchProfiles(outcome: Array<Profile | null> | CatalogueUnavailable) {
    this.inbound.batchOutcome = outcome;
    return this;
  }

  givenAllReadsUnavailable(cause?: unknown) {
    this.inbound.failAllReadsUnavailable(cause);
    return this;
  }

  givenUnexpectedDefect() {
    this.inbound.defect = true;
    return this;
  }

  async query(
    document: string,
    options: { variables?: Record<string, unknown>; headers?: Record<string, string> } = {}
  ): Promise<GraphqlResponse> {
    const response = await this.harness.app.inject({
      method: 'POST',
      url: '/graphql',
      headers: options.headers,
      payload: options.variables
        ? { query: document, variables: options.variables }
        : { query: document },
    });
    return { status: response.statusCode, rawBody: response.body, body: response.json() };
  }

  introspectEnum(typeName: string) {
    return this.query(`{ __type(name:"${typeName}") { enumValues { name } } }`);
  }

  rawSearchWallpapers(args: string, selection = 'edges { node { wallpaperId } }') {
    return this.query(`{ searchWallpapers(${args}) { ${selection} } }`);
  }

  browseWallpapers(options: GraphqlWallpaperSearchOptions = {}) {
    const selection = WALLPAPER_SEARCH_SELECTIONS[options.fields ?? 'id'];
    const variables: Record<string, unknown> = {};
    if (options.filter !== undefined) variables.filter = options.filter;
    if (options.sort !== undefined) variables.sort = options.sort;
    if (options.first !== undefined) variables.first = options.first;
    if (options.after !== undefined) variables.after = options.after;
    if (options.last !== undefined) variables.last = options.last;
    if (options.before !== undefined) variables.before = options.before;
    return this.query(
      `query ($filter: WallpaperFilter, $sort: WallpaperSort, $first: Int, $after: String, $last: Int, $before: String) {
        searchWallpapers(filter: $filter, sort: $sort, first: $first, after: $after, last: $last, before: $before) {
          ${selection}
        }
      }`,
      { variables, headers: options.headers }
    );
  }

  getWallpaper(
    id: string,
    options: { fields?: GraphqlWallpaperSelection; headers?: Record<string, string> } = {}
  ) {
    const selection = WALLPAPER_SELECTIONS[options.fields ?? 'id'];
    return this.query(
      `query ($wallpaperId: ID!) { getWallpaper(wallpaperId: $wallpaperId) { ${selection} } }`,
      { variables: { wallpaperId: id }, headers: options.headers }
    );
  }

  getProfile(id: string, options: { fields?: keyof typeof PROFILE_SELECTIONS } = {}) {
    const selection = PROFILE_SELECTIONS[options.fields ?? 'id'];
    return this.query(`query ($id: ID!) { profile(id: $id) { ${selection} } }`, {
      variables: { id },
    });
  }

  getProfileWallpapers(id: string, pagination: { first?: number; after?: string } = {}) {
    return this.query(
      `query ($id: ID!, $first: Int, $after: String) {
        profile(id: $id) {
          wallpapers(first: $first, after: $after) {
            edges { node { wallpaperId } }
          }
        }
      }`,
      { variables: { id, ...pagination } }
    );
  }

  getProfileByHandle(
    handle: string,
    options: { fields?: keyof typeof PROFILE_BY_HANDLE_SELECTIONS } = {}
  ) {
    const selection = PROFILE_BY_HANDLE_SELECTIONS[options.fields ?? 'id'];
    return this.query(
      `query ($handle: String!) { profileByHandle(handle: $handle) { ${selection} } }`,
      { variables: { handle } }
    );
  }

  searchProfiles(options: {
    query: string;
    first?: number | null;
    after?: string | null;
    fields?: keyof typeof PROFILE_SEARCH_SELECTIONS;
  }) {
    const selection = PROFILE_SEARCH_SELECTIONS[options.fields ?? 'id'];
    const variables: Record<string, unknown> = { query: options.query };
    if (options.first !== undefined) variables.first = options.first;
    if (options.after !== undefined) variables.after = options.after;
    return this.query(
      `query ($query: String!, $first: Int, $after: String) {
        searchProfiles(query: $query, first: $first, after: $after) {
          ${selection}
        }
      }`,
      { variables }
    );
  }

  expectNoErrors(response: GraphqlResponse) {
    expect(response.body.errors).toBeUndefined();
    return response.body.data;
  }

  expectErrorCode(response: GraphqlResponse, code: string) {
    expect(response.body.errors?.[0]?.extensions?.code).toBe(code);
    return response.body.errors[0];
  }

  expectError(
    response: GraphqlResponse,
    code: string,
    options: { readonly message?: string; readonly nullData?: boolean } = {}
  ) {
    expect(response.body.errors?.[0]).toMatchObject({
      ...(options.message !== undefined ? { message: options.message } : {}),
      extensions: { code },
    });
    if (options.nullData) {
      expect(response.body.data).toBeNull();
    }
  }

  expectNullField(response: GraphqlResponse, field: string) {
    expect(response.body.data).toEqual({ [field]: null });
  }

  expectNoInboundCalls() {
    expect(this.inbound.calls).toEqual([]);
  }
}
