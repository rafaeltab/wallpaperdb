import type { IncomingHttpHeaders } from 'node:http';
import { Clock, Effect, Exit, Result, Schema } from 'effect';
import { GraphQLError } from 'graphql';
import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import type { HttpExecution } from '../runtime.js';
import { Catalogue, type CatalogueUnavailable } from '../capabilities/catalogue/index.js';
import { colorModes, colorQualities, colorTargetNames } from './schema.js';
import type {
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchWallpapers,
  Wallpaper,
} from '../capabilities/catalogue/index.js';

export interface AssetUrls {
  assetServiceUrl: string;
  assetPublicBaseUrl?: string;
  assetPublicPath: string;
}
interface GraphqlContext {
  reply?: { request?: { headers: IncomingHttpHeaders; gatewaySignal?: AbortSignal } };
}
interface VariantView {
  width: number;
  height: number;
  aspectRatio: number;
  format: string;
  fileSizeBytes: number;
  createdAt: string;
  wallpaperId: string;
}
interface WallpaperView {
  wallpaperId: string;
  profileId: string;
  asset: ReturnType<typeof assetView> | null;
  variants: VariantView[];
  uploadedAt: string;
  updatedAt: string;
}
interface ProfileView {
  id: string;
  handle: string;
  displayName: string;
  biographyMarkdown: string;
  pictureAssetId: string | null;
  pictureHdr?: Profile['pictureHdr'];
  version: number;
  createdAt: string;
  updatedAt: string;
}
const nullableOptional = <S extends Schema.Constraint>(schema: S) =>
  Schema.optional(Schema.NullOr(schema));
const searchArguments = Schema.Struct({
  first: nullableOptional(Schema.Number),
  last: nullableOptional(Schema.Number),
  after: nullableOptional(Schema.String),
  before: nullableOptional(Schema.String),
  filter: nullableOptional(
    Schema.Struct({
      profileId: nullableOptional(Schema.String),
      userId: nullableOptional(Schema.String),
      rendition: nullableOptional(
        Schema.Struct({
          format: nullableOptional(Schema.Literals(['JPG', 'PNG', 'WEBP', 'AVIF', 'GIF'])),
          motion: nullableOptional(Schema.Literals(['STATIC', 'ANIMATED'])),
          range: nullableOptional(Schema.Literals(['SDR', 'HDR'])),
          transparency: nullableOptional(Schema.Literals(['OPAQUE', 'TRANSPARENT'])),
          coverage: nullableOptional(
            Schema.Struct({
              minWidth: nullableOptional(Schema.Number),
              minHeight: nullableOptional(Schema.Number),
              aspectRatio: nullableOptional(
                Schema.Struct({ width: Schema.Number, height: Schema.Number })
              ),
            })
          ),
        })
      ),
      variants: nullableOptional(
        Schema.Struct({
          width: nullableOptional(Schema.Number),
          height: nullableOptional(Schema.Number),
        })
      ),
    })
  ),
  sort: nullableOptional(
    Schema.Struct({
      color: nullableOptional(
        Schema.Struct({
          mode: nullableOptional(Schema.Literals(colorModes)),
          quality: nullableOptional(Schema.Literals(colorQualities)),
          targets: Schema.Array(
            Schema.Struct({
              mode: nullableOptional(Schema.Literals(colorModes)),
              quality: nullableOptional(Schema.Literals(colorQualities)),
              color: nullableOptional(Schema.String),
              name: nullableOptional(Schema.Literals(colorTargetNames)),
              percent: nullableOptional(Schema.Finite),
            })
          ),
        })
      ),
    })
  ),
});
const profileSearchArguments = Schema.Struct({
  query: Schema.String,
  first: nullableOptional(Schema.Number),
  after: nullableOptional(Schema.String),
});
function parse<A>(schema: Schema.ConstraintDecoder<A>, input: unknown): A {
  const result = Schema.decodeUnknownExit(schema)(input);
  if (Exit.isFailure(result))
    throw new GraphQLError('Invalid query arguments', { extensions: { code: 'BAD_USER_INPUT' } });
  return result.value;
}
type SearchArguments = typeof searchArguments.Type;
const colorRankingModes = { VIBE: 'vibe', PROPORTIONS: 'proportions' } as const;
const colorRankingQualities = {
  RELAXED: 'relaxed',
  FAVORITE: 'favorite',
  STRICT: 'strict',
} as const;

const renditionFormats = {
  JPG: 'jpg',
  PNG: 'png',
  WEBP: 'webp',
  AVIF: 'avif',
  GIF: 'gif',
} as const;
const renditionMotions = { STATIC: 'static', ANIMATED: 'animated' } as const;
const renditionRanges = { SDR: 'sdr', HDR: 'hdr' } as const;
const renditionTransparencies = { OPAQUE: 'opaque', TRANSPARENT: 'transparent' } as const;

type RenditionArguments = NonNullable<NonNullable<SearchArguments['filter']>['rendition']>;

function coverageFilter({
  minWidth,
  minHeight,
  aspectRatio,
}: NonNullable<RenditionArguments['coverage']>) {
  return {
    minWidth: minWidth ?? undefined,
    minHeight: minHeight ?? undefined,
    aspectRatio: aspectRatio ?? undefined,
  };
}

function renditionFilter(
  rendition: RenditionArguments | null | undefined
): SearchWallpapers['rendition'] {
  if (!rendition) return undefined;
  const { format, motion, range, transparency, coverage } = rendition;
  return {
    ...(format ? { format: renditionFormats[format] } : {}),
    ...(motion ? { motion: renditionMotions[motion] } : {}),
    ...(range ? { range: renditionRanges[range] } : {}),
    ...(transparency ? { transparency: renditionTransparencies[transparency] } : {}),
    ...(coverage ? { coverage: coverageFilter(coverage) } : {}),
  };
}

function variantFilters(
  variants: NonNullable<SearchArguments['filter']>['variants']
): SearchWallpapers['variants'] {
  if (!variants) return undefined;
  return {
    width: variants.width ?? undefined,
    height: variants.height ?? undefined,
  };
}

function colorSort(
  color: NonNullable<SearchArguments['sort']>['color']
): SearchWallpapers['color'] {
  if (!color) return undefined;
  return {
    mode: color.mode ? colorRankingModes[color.mode] : undefined,
    quality: color.quality ? colorRankingQualities[color.quality] : undefined,
    targets: color.targets.map((target) => ({
      ...(target.mode ? { mode: colorRankingModes[target.mode] } : {}),
      ...(target.quality ? { quality: colorRankingQualities[target.quality] } : {}),
      color: target.color ?? undefined,
      name: target.name?.toLowerCase(),
      percent: target.percent ?? undefined,
    })),
  };
}

function searchInput(input: unknown): SearchWallpapers {
  const args = parse(searchArguments, input);
  return {
    first: args.first ?? undefined,
    last: args.last ?? undefined,
    after: args.after ?? undefined,
    before: args.before ?? undefined,
    profileId: args.filter?.profileId ?? args.filter?.userId ?? undefined,
    rendition: renditionFilter(args.filter?.rendition),
    variants: variantFilters(args.filter?.variants),
    color: colorSort(args.sort?.color),
  };
}
const enumName = (value: string) => value.toUpperCase().replaceAll('-', '_');
const knownName = (value: string | null) => (value === null ? null : enumName(value));

function assetView({ id, capabilities }: NonNullable<Wallpaper['asset']>) {
  return {
    id,
    capabilities: capabilities.map((capability) => ({
      kind: enumName(capability.kind),
      format: enumName(capability.format),
      motion: knownName(capability.motion),
      range: knownName(capability.range),
      gamut: knownName(capability.gamut),
      depth: capability.depth && { ...capability.depth, kind: enumName(capability.depth.kind) },
      alpha: knownName(capability.alpha),
      coverage: capability.coverage.map(({ limits, ...size }) => ({
        ...size,
        limits: limits && { ...limits, fits: limits.fits.map(enumName) },
      })),
    })),
  };
}
function wallpaperView(wallpaper: Wallpaper): WallpaperView {
  return {
    wallpaperId: wallpaper.wallpaperId,
    profileId: wallpaper.profileId,
    uploadedAt: wallpaper.uploadedAt,
    updatedAt: wallpaper.updatedAt,
    asset: wallpaper.asset && assetView(wallpaper.asset),
    variants: wallpaper.variants.map((variant) => ({
      width: variant.width,
      height: variant.height,
      aspectRatio: variant.aspectRatio,
      format: variant.format,
      fileSizeBytes: variant.fileSizeBytes,
      createdAt: variant.createdAt,
      wallpaperId: wallpaper.wallpaperId,
    })),
  };
}
function profileView(profile: Profile): ProfileView {
  return {
    id: profile.id,
    handle: profile.handle,
    displayName: profile.displayName,
    biographyMarkdown: profile.biographyMarkdown,
    pictureAssetId: profile.pictureAssetId,
    pictureHdr: profile.pictureHdr,
    version: profile.version,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}
function searchValue(result: SearchOutcome) {
  switch (result._tag) {
    case 'Found':
      return {
        edges: result.value.wallpapers.map((wallpaper) => ({ node: wallpaperView(wallpaper) })),
        pageInfo: { ...result.value.pageInfo },
      };
    case 'InvalidCursor':
      throw new GraphQLError('Invalid or expired cursor', {
        extensions: { code: 'INVALID_CURSOR' },
      });
    case 'InvalidSearch':
      throw new GraphQLError(result.reason, { extensions: { code: 'BAD_USER_INPUT' } });
  }
}
function profileSearchValue(result: ProfileSearchOutcome) {
  switch (result._tag) {
    case 'Found':
      return {
        edges: result.value.profiles.map((profile) => ({ node: profileView(profile) })),
        pageInfo: { ...result.value.pageInfo },
      };
    case 'InvalidCursor':
      throw new GraphQLError('Invalid or expired cursor', {
        extensions: { code: 'INVALID_CURSOR' },
      });
    case 'InvalidSearch':
      throw new GraphQLError(result.reason, { extensions: { code: 'BAD_USER_INPUT' } });
  }
}
const wallpaperQuery = Effect.fn('graphql.getWallpaper')(function* (id: string) {
  const started = yield* Clock.currentTimeMillis;
  const catalogue = yield* Catalogue;
  const value = yield* catalogue.wallpaper(id);
  const finished = yield* Clock.currentTimeMillis;
  recordQuery('getWallpaper', finished - started, value ? 1 : 0, Boolean(value));
  return value ? wallpaperView(value) : null;
});
const searchQuery = Effect.fn('graphql.searchWallpapers')(function* (input: SearchWallpapers) {
  const started = yield* Clock.currentTimeMillis;
  const catalogue = yield* Catalogue;
  const outcome = yield* catalogue.search(input);
  const finished = yield* Clock.currentTimeMillis;
  if (outcome._tag === 'Found')
    recordQuery('searchWallpapers', finished - started, outcome.value.wallpapers.length);
  return outcome;
});
export class GraphqlAdapter {
  constructor(
    private readonly execution: HttpExecution['Service'],
    private readonly asset: AssetUrls
  ) {}
  resolvers() {
    return {
      Query: {
        searchProfiles: async (_parent: unknown, args: unknown, context?: GraphqlContext) => {
          const input = parse(profileSearchArguments, args);
          const result = await this.run(
            Catalogue.use((catalogue) =>
              catalogue.searchProfiles({
                query: input.query,
                first: input.first ?? undefined,
                after: input.after ?? undefined,
              })
            ),
            context
          );
          return profileSearchValue(result);
        },
        searchWallpapers: async (_parent: unknown, args: unknown, context?: GraphqlContext) =>
          this.search(searchInput(args), context),
        getWallpaper: async (_parent: unknown, args: unknown, context: GraphqlContext) => {
          const { wallpaperId } = parse(Schema.Struct({ wallpaperId: Schema.String }), args);
          if (!wallpaperId.trim())
            throw new GraphQLError('wallpaperId cannot be empty', {
              extensions: { code: 'BAD_USER_INPUT' },
            });
          if (!/^wlpr?_/.test(wallpaperId))
            throw new GraphQLError('wallpaperId must start with "wlp_" or "wlpr_"', {
              extensions: { code: 'BAD_USER_INPUT' },
            });
          return this.run(wallpaperQuery(wallpaperId), context);
        },
        profile: async (_parent: unknown, args: unknown, context: GraphqlContext) => {
          const { id } = parse(Schema.Struct({ id: Schema.NonEmptyString }), args);
          const value = await this.run(
            Catalogue.use((catalogue) => catalogue.profile(id)),
            context
          );
          return value ? profileView(value) : null;
        },
        profileByHandle: async (_parent: unknown, args: unknown, context: GraphqlContext) => {
          const { handle } = parse(Schema.Struct({ handle: Schema.NonEmptyString }), args);
          const value = await this.run(
            Catalogue.use((catalogue) => catalogue.profileByHandle(handle)),
            context
          );
          return value ? { ...value, profile: profileView(value.profile) } : null;
        },
      },
      Profile: {
        canonicalPath: (profile: ProfileView) => `/profiles/@${profile.handle}`,
        picture: (profile: ProfileView, _args: unknown, context: GraphqlContext) =>
          profile.pictureAssetId
            ? {
                id: profile.pictureAssetId,
                url: `${this.assetBase(context)}/profile-pictures/${profile.pictureAssetId}`,
                hdr: profile.pictureHdr
                  ? {
                      format: enumName(profile.pictureHdr.format),
                      motion: enumName(profile.pictureHdr.motion),
                      gamut: enumName(profile.pictureHdr.gamut),
                    }
                  : null,
              }
            : null,
        wallpapers: async (profile: ProfileView, args: unknown, context: GraphqlContext) =>
          this.search({ ...searchInput(args), profileId: profile.id }, context),
      },
      Wallpaper: { userId: (wallpaper: WallpaperView) => wallpaper.profileId },
      WallpaperAsset: {
        url: ({ id }: { id: string }, _args: unknown, context: GraphqlContext) =>
          `${this.assetBase(context)}/assets/${encodeURIComponent(id)}`,
      },
      Variant: {
        url: (variant: VariantView, _args: unknown, context: GraphqlContext) =>
          `${this.assetBase(context)}/wallpapers/${variant.wallpaperId}?w=${variant.width}&h=${variant.height}&format=${variant.format}`,
      },
    };
  }
  loaders() {
    return {
      Wallpaper: {
        profile: async (queries: Array<{ obj: WallpaperView }>, context: GraphqlContext) =>
          (
            await this.run(
              Catalogue.use((catalogue) =>
                catalogue.profiles(queries.map(({ obj }) => obj.profileId))
              ),
              context
            )
          ).map((profile) => (profile ? profileView(profile) : null)),
      },
    };
  }
  private async run<A>(
    effect: Effect.Effect<A, CatalogueUnavailable, Catalogue>,
    context?: GraphqlContext
  ): Promise<A> {
    const result = await this.execution
      .run(Effect.result(effect), {
        signal: context?.reply?.request?.gatewaySignal,
      })
      .catch(() => {
        throw new GraphQLError('An unexpected error occurred', {
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      });
    if (Result.isFailure(result)) {
      throw new GraphQLError('The catalogue is temporarily unavailable', {
        extensions: { code: 'SERVICE_UNAVAILABLE' },
      });
    }
    return result.success;
  }
  private search(input: SearchWallpapers, context?: GraphqlContext) {
    return this.run(searchQuery(input), context).then(searchValue);
  }
  private assetBase(context?: GraphqlContext): string {
    if (this.asset.assetPublicBaseUrl) return trimTrailingSlash(this.asset.assetPublicBaseUrl);
    const origin = requestOrigin(context);
    if (!origin) return trimTrailingSlash(this.asset.assetServiceUrl);
    const path = this.asset.assetPublicPath.startsWith('/')
      ? this.asset.assetPublicPath
      : `/${this.asset.assetPublicPath}`;
    return `${origin}${trimTrailingSlash(path)}`;
  }
}
function requestOrigin(context?: GraphqlContext): string | undefined {
  const request = context?.reply?.request;
  if (!request) return undefined;
  const origin = firstHeader(request.headers.origin);
  if (origin && isHttpOrigin(origin)) return trimTrailingSlash(origin);
  const protocol = firstForwardedHeader(request.headers['x-forwarded-proto']);
  const host = firstForwardedHeader(request.headers['x-forwarded-host']);
  if (!protocol || !host) return undefined;
  const forwardedOrigin = `${protocol}://${host}`;
  return isHttpOrigin(forwardedOrigin) ? forwardedOrigin : undefined;
}
function firstForwardedHeader(value: string | string[] | undefined): string | undefined {
  return firstHeader(value)?.split(',')[0]?.trim();
}
function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
function isHttpOrigin(value: string): boolean {
  const decoded = Schema.decodeUnknownExit(Schema.URLFromString)(value);
  if (Exit.isFailure(decoded)) return false;
  const url = decoded.value;
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.pathname === '/';
}
function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Metrics remain at the GraphQL operation boundary and cannot change query results. */
function recordQuery(operation: string, durationMs: number, count: number, found?: boolean): void {
  try {
    recordCounter('graphql.query.total', 1, {
      operation,
      ...(found === undefined ? {} : { found: String(found) }),
    });
    recordHistogram('graphql.query.duration_ms', durationMs, { operation });
    recordHistogram('graphql.query.result_count', count, { operation });
  } catch {
    // Telemetry is best effort; the catalogue outcome remains authoritative.
  }
}
