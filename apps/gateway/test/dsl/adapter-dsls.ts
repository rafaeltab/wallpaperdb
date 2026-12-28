import { ConfigProvider, Effect } from 'effect';
import type { MsgHdrs } from 'nats';
import { expect } from 'vitest';
import type { Admission } from '../../src/capabilities/admission/index.js';
import type {
  CatalogueUnavailable,
  Profile,
  ProfileSearchOutcome,
  RenditionFilter,
  SearchOutcome,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionUnavailable,
} from '../../src/capabilities/projection/index.js';
import { gatewayConfig, loadConfig } from '../../src/config.js';
import {
  type GraphqlColorQueryInput,
  toGraphqlColorQuery,
  toGraphqlRenditionFilter,
} from './drivers/graphql-codec.js';
import type { createAdmissionLayer } from './protocols/admission-protocol.js';
import type {
  HttpAvailabilityProtocol,
  HttpAvailabilityResponse,
} from './protocols/availability-protocol.js';
import type { GraphqlProtocol, GraphqlResponse } from './protocols/graphql-protocol.js';
import type {
  EventDeliveryOutcome,
  EventDeliveryProtocol,
  InProcessProjectionProtocol,
  ProjectionResult,
} from './protocols/projection-protocol.js';

export type GraphqlWallpaperSelection =
  | 'id'
  | 'summary'
  | 'assetUrl'
  | 'assetFull'
  | 'details'
  | 'profilePicture';

export type GraphqlWallpaperSearchSelection =
  | 'id'
  | 'page'
  | 'legacyUserId'
  | 'withProfile'
  | 'withCapabilities'
  | 'withCapabilitiesAndLimits';

export interface GraphqlWallpaperSearchOptions {
  readonly filter?: {
    readonly profileId?: string | null;
    readonly userId?: string | null;
    readonly rendition?: RenditionFilter | null;
  } | null;
  readonly color?: GraphqlColorQueryInput | null;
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
  page: 'edges { node { wallpaperId } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }',
  legacyUserId: 'edges { node { userId profileId } }',
  withProfile: 'edges { node { wallpaperId profile { id } } }',
  withCapabilities: `edges { node {
    asset {
      id url capabilities {
        kind format motion range gamut
        depth { kind bits baseBits mapBits }
        alpha
        coverage { width height }
      }
    }
  } }`,
  withCapabilitiesAndLimits: `edges { node {
    asset {
      id url capabilities {
        kind format motion range gamut
        depth { kind bits baseBits mapBits }
        alpha
        coverage {
          width height
          limits { maxWidth maxHeight maxPixels maxAnimationFrames maxAnimationPixels maxOutputBytes fits }
        }
      }
    }
  } }`,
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
  constructor(readonly driver: GraphqlProtocol) {}

  get inbound() {
    if (!this.driver.inbound) throw new Error('Expected controlled catalogue inbound adapter');
    return this.driver.inbound;
  }

  get catalogueDriver() {
    if (!this.driver.catalogueDriver) throw new Error('Expected real catalogue driver');
    return this.driver.catalogueDriver;
  }

  get resolvers() {
    if (!this.driver.graphql) throw new Error('Expected direct GraphQL resolvers');
    return this.driver.graphql.resolvers;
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

  query(
    document: string,
    options: { variables?: Record<string, unknown>; headers?: Record<string, string> } = {}
  ): Promise<GraphqlResponse> {
    return this.driver.execute(document, options);
  }

  introspectEnum(typeName: string) {
    return this.query(`{ __type(name:"${typeName}") { enumValues { name } } }`);
  }

  browseWallpapers(options: GraphqlWallpaperSearchOptions = {}) {
    const selection = WALLPAPER_SEARCH_SELECTIONS[options.fields ?? 'id'];
    const variables: Record<string, unknown> = {};
    if (options.filter === null) {
      variables.filter = null;
    } else if (options.filter !== undefined) {
      const filter: Record<string, unknown> = {};
      if (options.filter.profileId !== undefined) filter.profileId = options.filter.profileId;
      if (options.filter.userId !== undefined) filter.userId = options.filter.userId;
      if (options.filter.rendition === null) {
        filter.rendition = null;
      } else if (options.filter.rendition !== undefined) {
        filter.rendition = toGraphqlRenditionFilter(options.filter.rendition);
      }
      variables.filter = filter;
    }
    if (options.color === null) {
      variables.sort = null;
    } else if (options.color !== undefined) {
      variables.sort = { color: toGraphqlColorQuery(options.color) };
    }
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
    return this.driver.expectNoErrors(response);
  }

  expectErrorCode(response: GraphqlResponse, code: string) {
    return this.driver.expectErrorCode(response, code);
  }

  expectNoInboundCalls() {
    expect(this.inbound.calls).toEqual([]);
  }
}

export class ProjectionDsl {
  constructor(readonly driver: InProcessProjectionProtocol) {}

  record(change: ProjectionChange) {
    return this.driver.record(change);
  }

  get recordedChanges() {
    return this.driver.recordedChanges;
  }

  expectCompleted(result: ProjectionResult) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Completed' } });
  }

  expectRejected(result: ProjectionResult, reason: string) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Rejected', reason } });
  }

  expectUnavailable(result: ProjectionResult, expectedError?: ProjectionUnavailable) {
    expect(result._tag).toBe('Unavailable');
    if (result._tag === 'Unavailable' && expectedError !== undefined) {
      expect(result.error).toBe(expectedError);
    }
  }

  expectNoChanges() {
    expect(this.driver.recordedChanges).toEqual([]);
  }
}

export class EventDeliveryDsl {
  constructor(readonly driver: EventDeliveryProtocol) {}

  get projectedChanges() {
    return this.driver.changes;
  }

  get loggedLines() {
    return this.driver.logs;
  }

  deliver(subject: string, event: unknown, options?: { attempt?: number; headers?: MsgHdrs }) {
    return this.driver.deliverJson(subject, event, options);
  }

  deliverText(subject: string, text: string, options?: { attempt?: number; headers?: MsgHdrs }) {
    return this.driver.deliverText(subject, text, options);
  }

  deliverBytes(
    subject: string,
    payload: Uint8Array,
    options?: { attempt?: number; headers?: MsgHdrs }
  ) {
    return this.driver.deliverBytes(subject, payload, options);
  }

  expectCompleted(decision: EventDeliveryOutcome) {
    expect(decision).toEqual({ _tag: 'Completed' });
  }

  expectInvalid(decision: EventDeliveryOutcome) {
    expect(decision).toEqual({ _tag: 'Invalid' });
  }

  expectDecision(decision: EventDeliveryOutcome, expected: EventDeliveryOutcome) {
    expect(decision).toEqual(expected);
  }

  expectNoChanges() {
    expect(this.driver.changes).toEqual([]);
  }
}

export class HttpAvailabilityDsl {
  constructor(readonly driver: HttpAvailabilityProtocol) {}

  health() {
    return this.driver.get('/health');
  }

  ready() {
    return this.driver.get('/ready');
  }

  openApiDocument() {
    return this.driver.get('/documentation/json');
  }

  getPath(url: string) {
    return this.driver.get(url);
  }

  markInitialized() {
    this.driver.markInitialized(true);
  }

  beginShutdown() {
    this.driver.beginShutdown(true);
  }

  expectProblemDetails(
    response: HttpAvailabilityResponse,
    status: number,
    fields: Record<string, unknown>
  ) {
    expect(response.status).toBe(status);
    expect(response.contentType).toContain('application/problem+json');
    expect(response.body).toMatchObject({ status, ...fields });
  }

  close() {
    return this.driver.close();
  }
}

export class InProcessAdmissionDsl {
  constructor(
    readonly admission: Admission,
    readonly events: ReturnType<typeof createAdmissionLayer>['events']
  ) {}

  charge(visitor: string, cost: number) {
    return this.admission.admit(visitor, { _tag: 'Valid', cost });
  }

  rejectInspection(visitor: string) {
    return this.admission.admit(visitor, { _tag: 'Rejected' });
  }
}

/** Every setting without a default, with addresses that answer nothing. */
export const gatewayEnvironment = {
  OPENSEARCH_URL: 'http://127.0.0.1:9200',
  NATS_URL: 'nats://127.0.0.1:4222',
  ASSET_SERVICE_URL: 'http://127.0.0.1:3003',
  USER_SERVICE_URL: 'http://127.0.0.1:3009',
  WALLPAPER_SERVICE_URL: 'http://127.0.0.1:3010',
  COLOR_EXTRACTOR_SERVICE_URL: 'http://127.0.0.1:3007',
  ASSET_PRIVATE_URL: 'http://127.0.0.1:3013',
  CURSOR_SECRET: 'test-secret-000000000000000000000000',
};

const baseEnvironment = { ...gatewayEnvironment, REDIS_ENABLED: 'false' };

export const configHelpers = {
  gatewayEnvironment,
  baseEnvironment,

  load(overrides: Record<string, string | undefined> = {}) {
    return loadConfig({ ...baseEnvironment, ...overrides });
  },

  loadFailure(
    overrides: Record<string, string | undefined>,
    options: { preserveEmptyStrings?: boolean } = {}
  ) {
    return Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...baseEnvironment, ...overrides }, options)
        ),
        Effect.flip
      )
    );
  },

  loadFromFailingProvider(message: string) {
    const provider = ConfigProvider.make(() =>
      Effect.fail(new ConfigProvider.SourceError({ message }))
    );
    return Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
        Effect.flip
      )
    );
  },
};
