import { Schema } from 'effect';
import type {
  AssetCapability,
  ColorQuery,
  Profile,
  ProfileSearchOutcome,
  RenditionFilter,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { CatalogueOutcome, ProfileByHandleLookup } from '../protocols/catalogue-protocol.js';

export interface GraphqlQueryResponse {
  readonly status: number;
  readonly body: unknown;
}

export type GraphqlExecutor = (
  query: string,
  variables?: Record<string, unknown>
) => Promise<GraphqlQueryResponse>;

const WALLPAPER_SUMMARY_FIELDS = `
  wallpaperId
  profileId
  uploadedAt
  updatedAt
  asset {
    id
  }
`;

const WALLPAPER_FIELDS = `
  wallpaperId
  profileId
  uploadedAt
  updatedAt
  asset {
    id
    capabilities {
      kind
      format
      motion
      range
      gamut
      alpha
      depth { kind bits baseBits mapBits }
      coverage {
        width
        height
        limits {
          maxWidth
          maxHeight
          maxPixels
          maxAnimationFrames
          maxAnimationPixels
          maxOutputBytes
          fits
        }
      }
    }
  }
`;

const WALLPAPER_LIST_FIELDS = `
  wallpaperId
  profileId
  uploadedAt
  updatedAt
  asset {
    id
    capabilities {
      kind
      format
      motion
      range
      gamut
      alpha
      depth { kind bits baseBits mapBits }
      coverage {
        width
        height
      }
    }
  }
`;

const PROFILE_FIELDS = `
  id
  handle
  displayName
  biographyMarkdown
  version
  createdAt
  updatedAt
  picture {
    id
    hdr { format motion gamut }
  }
`;

const PAGE_INFO_FIELDS = `
  hasNextPage
  hasPreviousPage
  startCursor
  endCursor
`;

const GraphqlErrorSchema = Schema.Struct({
  message: Schema.String,
  extensions: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.String),
    })
  ),
});

const PageInfoSchema = Schema.Struct({
  hasNextPage: Schema.Boolean,
  hasPreviousPage: Schema.Boolean,
  startCursor: Schema.NullOr(Schema.String),
  endCursor: Schema.NullOr(Schema.String),
});

const AssetLimitsSchema = Schema.Struct({
  maxWidth: Schema.Number,
  maxHeight: Schema.Number,
  maxPixels: Schema.Number,
  maxAnimationFrames: Schema.Number,
  maxAnimationPixels: Schema.Number,
  maxOutputBytes: Schema.Number,
  fits: Schema.Array(Schema.Literals(['INSIDE', 'CONTAIN', 'COVER', 'FILL'])),
});

const AssetDepthSchema = Schema.Struct({
  kind: Schema.Literals(['SINGLE', 'GAIN_MAP']),
  bits: Schema.optional(Schema.NullOr(Schema.Number)),
  baseBits: Schema.optional(Schema.NullOr(Schema.Number)),
  mapBits: Schema.optional(Schema.NullOr(Schema.Number)),
});

const AssetCapabilitySchema = Schema.Struct({
  kind: Schema.Literals(['QUALIFIED', 'ORIGINAL_ONLY']),
  format: Schema.Literals(['JPG', 'PNG', 'WEBP', 'AVIF', 'GIF']),
  motion: Schema.NullOr(Schema.Literals(['STATIC', 'ANIMATED'])),
  range: Schema.NullOr(Schema.Literals(['SDR', 'HDR'])),
  gamut: Schema.NullOr(Schema.Literals(['SRGB', 'P3', 'REC2020'])),
  alpha: Schema.NullOr(Schema.Literals(['OPAQUE', 'BINARY', 'FRACTIONAL'])),
  depth: Schema.NullOr(AssetDepthSchema),
  coverage: Schema.Array(
    Schema.Struct({
      width: Schema.Number,
      height: Schema.Number,
      limits: Schema.optional(Schema.NullOr(AssetLimitsSchema)),
    })
  ),
});

const WallpaperSummaryNodeSchema = Schema.Struct({
  wallpaperId: Schema.String,
  profileId: Schema.String,
  uploadedAt: Schema.String,
  updatedAt: Schema.String,
  asset: Schema.Struct({
    id: Schema.String,
  }),
});

export type WallpaperSummary = typeof WallpaperSummaryNodeSchema.Type;

export interface WallpaperSummaryPage {
  readonly wallpapers: readonly WallpaperSummary[];
  readonly pageInfo: typeof PageInfoSchema.Type;
}

const WallpaperNodeSchema = Schema.Struct({
  wallpaperId: Schema.String,
  profileId: Schema.String,
  uploadedAt: Schema.String,
  updatedAt: Schema.String,
  asset: Schema.Struct({
    id: Schema.String,
    capabilities: Schema.Array(AssetCapabilitySchema),
  }),
});

const ProfileNodeSchema = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  displayName: Schema.String,
  biographyMarkdown: Schema.String,
  version: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  picture: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      hdr: Schema.NullOr(
        Schema.Struct({
          format: Schema.Literals(['AVIF', 'JPG', 'PNG', 'WEBP']),
          motion: Schema.Literals(['STATIC', 'ANIMATED']),
          gamut: Schema.Literals(['SRGB', 'P3', 'REC2020']),
        })
      ),
    })
  ),
});

const EnvelopeSchema = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  errors: Schema.optional(Schema.Array(GraphqlErrorSchema)),
});

const fitMap = {
  INSIDE: 'inside',
  CONTAIN: 'contain',
  COVER: 'cover',
  FILL: 'fill',
} as const;
const kindMap = { QUALIFIED: 'qualified', ORIGINAL_ONLY: 'original-only' } as const;
const formatMap = { JPG: 'jpg', PNG: 'png', WEBP: 'webp', AVIF: 'avif', GIF: 'gif' } as const;
const hdrFormatMap = { AVIF: 'avif', JPG: 'jpg', PNG: 'png', WEBP: 'webp' } as const;
const motionMap = { STATIC: 'static', ANIMATED: 'animated' } as const;
const rangeMap = { SDR: 'sdr', HDR: 'hdr' } as const;
const gamutMap = { SRGB: 'srgb', P3: 'p3', REC2020: 'rec2020' } as const;
const alphaMap = { OPAQUE: 'opaque', BINARY: 'binary', FRACTIONAL: 'fractional' } as const;

function decodeWallpaper(raw: typeof WallpaperNodeSchema.Type): Wallpaper {
  const capabilities: AssetCapability[] = raw.asset.capabilities.map((cap) => ({
    kind: kindMap[cap.kind],
    format: formatMap[cap.format],
    motion: cap.motion ? motionMap[cap.motion] : null,
    range: cap.range ? rangeMap[cap.range] : null,
    gamut: cap.gamut ? gamutMap[cap.gamut] : null,
    alpha: cap.alpha ? alphaMap[cap.alpha] : null,
    depth: cap.depth
      ? cap.depth.kind === 'SINGLE'
        ? { kind: 'single', bits: cap.depth.bits ?? 8 }
        : {
            kind: 'gain-map',
            baseBits: cap.depth.baseBits ?? 8,
            mapBits: cap.depth.mapBits ?? 8,
          }
      : null,
    coverage: cap.coverage.map((cov) => ({
      width: cov.width,
      height: cov.height,
      limits: cov.limits
        ? {
            ...cov.limits,
            fits: cov.limits.fits.map((fit) => fitMap[fit]),
          }
        : null,
    })),
  }));
  return {
    wallpaperId: raw.wallpaperId,
    profileId: raw.profileId,
    uploadedAt: raw.uploadedAt,
    updatedAt: raw.updatedAt,
    asset: { id: raw.asset.id, capabilities },
  };
}

function decodeProfile(raw: typeof ProfileNodeSchema.Type): Profile {
  const hdr = raw.picture?.hdr
    ? {
        format: hdrFormatMap[raw.picture.hdr.format],
        motion: motionMap[raw.picture.hdr.motion],
        gamut: gamutMap[raw.picture.hdr.gamut],
      }
    : undefined;
  return {
    id: raw.id,
    handle: raw.handle,
    displayName: raw.displayName,
    biographyMarkdown: raw.biographyMarkdown,
    pictureAssetId: raw.picture?.id ?? null,
    ...(hdr ? { pictureHdr: hdr } : {}),
    version: raw.version,
    claimGeneration: 1,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function parseEnvelope(response: GraphqlQueryResponse) {
  return Schema.decodeUnknownSync(EnvelopeSchema)(response.body);
}

function enumUpper(value: string): string {
  return value.toUpperCase().replaceAll('-', '_');
}

function toGraphqlRenditionFilter(rendition: RenditionFilter): Record<string, unknown> {
  return {
    ...(rendition.format ? { format: enumUpper(rendition.format) } : {}),
    ...(rendition.motion ? { motion: enumUpper(rendition.motion) } : {}),
    ...(rendition.range ? { range: enumUpper(rendition.range) } : {}),
    ...(rendition.transparency ? { transparency: enumUpper(rendition.transparency) } : {}),
    ...(rendition.coverage ? { coverage: rendition.coverage } : {}),
  };
}

function toGraphqlColorQuery(color: ColorQuery): Record<string, unknown> {
  return {
    ...(color.mode ? { mode: enumUpper(color.mode) } : {}),
    ...(color.quality ? { quality: enumUpper(color.quality) } : {}),
    targets: color.targets.map((target) => ({
      ...(target.mode ? { mode: enumUpper(target.mode) } : {}),
      ...(target.quality ? { quality: enumUpper(target.quality) } : {}),
      ...(target.color !== undefined ? { color: target.color } : {}),
      ...(target.name !== undefined ? { name: enumUpper(target.name) } : {}),
      ...(target.percent !== undefined ? { percent: target.percent } : {}),
    })),
  };
}

function toGraphqlSearchVariables(query: SearchWallpapers): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (query.profileId !== undefined) filter.profileId = query.profileId;
  if (query.rendition !== undefined) filter.rendition = toGraphqlRenditionFilter(query.rendition);
  const sort: Record<string, unknown> = {};
  if (query.color !== undefined) sort.color = toGraphqlColorQuery(query.color);
  return {
    ...(Object.keys(filter).length > 0 ? { filter } : {}),
    ...(Object.keys(sort).length > 0 ? { sort } : {}),
    ...(query.first !== undefined ? { first: query.first } : {}),
    ...(query.after !== undefined ? { after: query.after } : {}),
    ...(query.last !== undefined ? { last: query.last } : {}),
    ...(query.before !== undefined ? { before: query.before } : {}),
  };
}

export async function queryWallpaperViaGraphql(
  execute: GraphqlExecutor,
  id: string
): Promise<CatalogueOutcome<Wallpaper | null>> {
  const response = await execute(
    `query ($wallpaperId: ID!) { getWallpaper(wallpaperId: $wallpaperId) { ${WALLPAPER_FIELDS} } }`,
    { wallpaperId: id }
  );
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    if (firstError.extensions?.code === 'SERVICE_UNAVAILABLE') {
      return { _tag: 'Unavailable', cause: firstError.message };
    }
    throw new Error(`GraphQL getWallpaper failed: ${firstError.message}`);
  }
  const node = Schema.decodeUnknownSync(Schema.NullOr(WallpaperNodeSchema))(
    envelope.data?.getWallpaper ?? null
  );
  return { _tag: 'Ok', value: node ? decodeWallpaper(node) : null };
}

export async function browseWallpapersViaGraphql(
  execute: GraphqlExecutor,
  query: SearchWallpapers = {}
): Promise<CatalogueOutcome<SearchOutcome>> {
  const response = await execute(
    `query ($filter: WallpaperFilter, $sort: WallpaperSort, $first: Int, $after: String, $last: Int, $before: String) {
      searchWallpapers(filter: $filter, sort: $sort, first: $first, after: $after, last: $last, before: $before) {
        edges { node { ${WALLPAPER_LIST_FIELDS} } }
        pageInfo { ${PAGE_INFO_FIELDS} }
      }
    }`,
    toGraphqlSearchVariables(query)
  );
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    const code = firstError.extensions?.code;
    if (code === 'SERVICE_UNAVAILABLE') return { _tag: 'Unavailable', cause: firstError.message };
    if (code === 'INVALID_CURSOR') return { _tag: 'Ok', value: { _tag: 'InvalidCursor' } };
    if (code === 'BAD_USER_INPUT') {
      return { _tag: 'Ok', value: { _tag: 'InvalidSearch', reason: firstError.message } };
    }
    throw new Error(`GraphQL searchWallpapers failed: ${firstError.message}`);
  }
  const connection = Schema.decodeUnknownSync(
    Schema.Struct({
      edges: Schema.Array(Schema.Struct({ node: WallpaperNodeSchema })),
      pageInfo: PageInfoSchema,
    })
  )(envelope.data?.searchWallpapers);
  return {
    _tag: 'Ok',
    value: {
      _tag: 'Found',
      value: {
        wallpapers: connection.edges.map((edge) => decodeWallpaper(edge.node)),
        pageInfo: connection.pageInfo,
      },
    },
  };
}

const MAX_FULL_WALLPAPER_PAGE_SIZE = 20;
const MAX_SUMMARY_WALLPAPER_PAGE_SIZE = 50;

export async function queryWallpaperSummaryViaGraphql(
  execute: GraphqlExecutor,
  id: string
): Promise<CatalogueOutcome<WallpaperSummary | null>> {
  const response = await execute(
    `query ($wallpaperId: ID!) { getWallpaper(wallpaperId: $wallpaperId) { ${WALLPAPER_SUMMARY_FIELDS} } }`,
    { wallpaperId: id }
  );
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    if (firstError.extensions?.code === 'SERVICE_UNAVAILABLE') {
      return { _tag: 'Unavailable', cause: firstError.message };
    }
    throw new Error(`GraphQL getWallpaper failed: ${firstError.message}`);
  }
  const node = Schema.decodeUnknownSync(Schema.NullOr(WallpaperSummaryNodeSchema))(
    envelope.data?.getWallpaper ?? null
  );
  return { _tag: 'Ok', value: node };
}

export async function browseWallpaperSummariesViaGraphql(
  execute: GraphqlExecutor,
  query: SearchWallpapers = {}
): Promise<CatalogueOutcome<WallpaperSummaryPage>> {
  const response = await execute(
    `query ($filter: WallpaperFilter, $sort: WallpaperSort, $first: Int, $after: String, $last: Int, $before: String) {
      searchWallpapers(filter: $filter, sort: $sort, first: $first, after: $after, last: $last, before: $before) {
        edges { node { ${WALLPAPER_SUMMARY_FIELDS} } }
        pageInfo { ${PAGE_INFO_FIELDS} }
      }
    }`,
    toGraphqlSearchVariables(query)
  );
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    if (firstError.extensions?.code === 'SERVICE_UNAVAILABLE') {
      return { _tag: 'Unavailable', cause: firstError.message };
    }
    throw new Error(`GraphQL searchWallpapers failed: ${firstError.message}`);
  }
  const connection = Schema.decodeUnknownSync(
    Schema.Struct({
      edges: Schema.Array(Schema.Struct({ node: WallpaperSummaryNodeSchema })),
      pageInfo: PageInfoSchema,
    })
  )(envelope.data?.searchWallpapers);
  return {
    _tag: 'Ok',
    value: {
      wallpapers: connection.edges.map((edge) => edge.node),
      pageInfo: connection.pageInfo,
    },
  };
}

async function collectWallpaperPages<T>(
  maxPageSize: number,
  limit: number | undefined,
  fetchPage: (
    first: number,
    after: string | undefined
  ) => Promise<CatalogueOutcome<{ items: readonly T[]; pageInfo: typeof PageInfoSchema.Type }>>
): Promise<CatalogueOutcome<T[]>> {
  const items: T[] = [];
  const pageSize = Math.min(limit ?? maxPageSize, maxPageSize);
  let after: string | undefined;
  while (true) {
    const remaining = limit !== undefined ? limit - items.length : pageSize;
    if (remaining <= 0) break;
    const outcome = await fetchPage(Math.min(pageSize, remaining), after);
    if (outcome._tag === 'Unavailable') return outcome;
    items.push(...outcome.value.items);
    if (!outcome.value.pageInfo.hasNextPage) break;
    after = outcome.value.pageInfo.endCursor ?? undefined;
    if (!after) break;
  }
  return { _tag: 'Ok', value: items };
}

export function browseAllWallpaperSummariesViaGraphql(
  execute: GraphqlExecutor,
  query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
): Promise<CatalogueOutcome<WallpaperSummary[]>> {
  return collectWallpaperPages(
    MAX_SUMMARY_WALLPAPER_PAGE_SIZE,
    query.first,
    async (first, after) => {
      const outcome = await browseWallpaperSummariesViaGraphql(execute, { ...query, first, after });
      if (outcome._tag === 'Unavailable') return outcome;
      return {
        _tag: 'Ok',
        value: { items: outcome.value.wallpapers, pageInfo: outcome.value.pageInfo },
      };
    }
  );
}

export function browseAllWallpapersViaGraphql(
  execute: GraphqlExecutor,
  query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
): Promise<CatalogueOutcome<Wallpaper[]>> {
  return collectWallpaperPages(MAX_FULL_WALLPAPER_PAGE_SIZE, query.first, async (first, after) => {
    const outcome = await browseWallpapersViaGraphql(execute, { ...query, first, after });
    if (outcome._tag === 'Unavailable') return outcome;
    if (outcome.value._tag !== 'Found') {
      throw new Error(`GraphQL searchWallpapers failed: ${outcome.value._tag}`);
    }
    return {
      _tag: 'Ok',
      value: { items: outcome.value.value.wallpapers, pageInfo: outcome.value.value.pageInfo },
    };
  });
}

export async function queryProfileViaGraphql(
  execute: GraphqlExecutor,
  id: string
): Promise<CatalogueOutcome<Profile | null>> {
  const response = await execute(`query ($id: ID!) { profile(id: $id) { ${PROFILE_FIELDS} } }`, {
    id,
  });
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    if (firstError.extensions?.code === 'SERVICE_UNAVAILABLE') {
      return { _tag: 'Unavailable', cause: firstError.message };
    }
    throw new Error(`GraphQL profile failed: ${firstError.message}`);
  }
  const node = Schema.decodeUnknownSync(Schema.NullOr(ProfileNodeSchema))(
    envelope.data?.profile ?? null
  );
  return { _tag: 'Ok', value: node ? decodeProfile(node) : null };
}

export async function queryProfileByHandleViaGraphql(
  execute: GraphqlExecutor,
  handle: string
): Promise<CatalogueOutcome<ProfileByHandleLookup>> {
  const response = await execute(
    `query ($handle: String!) {
      profileByHandle(handle: $handle) {
        requestedHandle
        isAlias
        canonicalHandle
        profile { ${PROFILE_FIELDS} }
      }
    }`,
    { handle }
  );
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    if (firstError.extensions?.code === 'SERVICE_UNAVAILABLE') {
      return { _tag: 'Unavailable', cause: firstError.message };
    }
    throw new Error(`GraphQL profileByHandle failed: ${firstError.message}`);
  }
  const resolution = Schema.decodeUnknownSync(
    Schema.NullOr(
      Schema.Struct({
        requestedHandle: Schema.String,
        isAlias: Schema.Boolean,
        canonicalHandle: Schema.String,
        profile: ProfileNodeSchema,
      })
    )
  )(envelope.data?.profileByHandle ?? null);
  return {
    _tag: 'Ok',
    value: resolution
      ? {
          requestedHandle: resolution.requestedHandle,
          isAlias: resolution.isAlias,
          canonicalHandle: resolution.canonicalHandle,
          profile: decodeProfile(resolution.profile),
        }
      : null,
  };
}

export async function searchProfilesViaGraphql(
  execute: GraphqlExecutor,
  query: SearchProfiles
): Promise<CatalogueOutcome<ProfileSearchOutcome>> {
  const response = await execute(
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
    }
  );
  const envelope = parseEnvelope(response);
  const firstError = envelope.errors?.[0];
  if (firstError) {
    const code = firstError.extensions?.code;
    if (code === 'SERVICE_UNAVAILABLE') return { _tag: 'Unavailable', cause: firstError.message };
    if (code === 'INVALID_CURSOR') return { _tag: 'Ok', value: { _tag: 'InvalidCursor' } };
    if (code === 'BAD_USER_INPUT') {
      return { _tag: 'Ok', value: { _tag: 'InvalidSearch', reason: firstError.message } };
    }
    throw new Error(`GraphQL searchProfiles failed: ${firstError.message}`);
  }
  const connection = Schema.decodeUnknownSync(
    Schema.Struct({
      edges: Schema.Array(Schema.Struct({ node: ProfileNodeSchema })),
      pageInfo: PageInfoSchema,
    })
  )(envelope.data?.searchProfiles);
  return {
    _tag: 'Ok',
    value: {
      _tag: 'Found',
      value: {
        profiles: connection.edges.map((edge) => decodeProfile(edge.node)),
        pageInfo: connection.pageInfo,
      },
    },
  };
}
