import { Schema } from 'effect';
import type {
  AssetCapability,
  ColorQuery,
  RenditionFilter,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { PublicProfile, WallpaperWithProfile } from '../protocols/catalogue-protocol.js';

const WALLPAPER_IDENTITY_FIELDS = 'wallpaperId profileId uploadedAt updatedAt';
const CAPABILITY_FIELDS =
  'kind format motion range gamut alpha depth { kind bits baseBits mapBits }';
const LIMIT_FIELDS =
  'limits { maxWidth maxHeight maxPixels maxAnimationFrames maxAnimationPixels maxOutputBytes fits }';

export const PROFILE_FIELDS =
  'id handle displayName biographyMarkdown version createdAt updatedAt picture { id hdr { format motion gamut } }';

export const PAGE_INFO_FIELDS = 'hasNextPage hasPreviousPage startCursor endCursor';

export const PageInfoSchema = Schema.Struct({
  hasNextPage: Schema.Boolean,
  hasPreviousPage: Schema.Boolean,
  startCursor: Schema.NullOr(Schema.String),
  endCursor: Schema.NullOr(Schema.String),
});

export type PageInfo = typeof PageInfoSchema.Type;

const AssetLimitsSchema = Schema.Struct({
  maxWidth: Schema.Number,
  maxHeight: Schema.Number,
  maxPixels: Schema.Number,
  maxAnimationFrames: Schema.Number,
  maxAnimationPixels: Schema.Number,
  maxOutputBytes: Schema.Number,
  fits: Schema.Array(Schema.Literals(['INSIDE', 'CONTAIN', 'COVER', 'FILL'])),
});

const AssetDepthSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('SINGLE'),
    bits: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal('GAIN_MAP'),
    baseBits: Schema.Number,
    mapBits: Schema.Number,
  }),
]);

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

const wallpaperIdentity = {
  wallpaperId: Schema.String,
  profileId: Schema.String,
  uploadedAt: Schema.String,
  updatedAt: Schema.String,
};

const WallpaperSummarySchema = Schema.Struct({
  ...wallpaperIdentity,
  asset: Schema.Struct({ id: Schema.String }),
});

export type WallpaperSummary = typeof WallpaperSummarySchema.Type;

const WallpaperNodeSchema = Schema.Struct({
  ...wallpaperIdentity,
  asset: Schema.Struct({ id: Schema.String, capabilities: Schema.Array(AssetCapabilitySchema) }),
});

export const ProfileNodeSchema = Schema.Struct({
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

const WallpaperWithProfileNodeSchema = Schema.Struct({
  wallpaperId: Schema.String,
  profileId: Schema.String,
  profile: Schema.NullOr(ProfileNodeSchema),
});

type FromEnum<T extends string> = T extends `${infer Head}_${infer Tail}`
  ? `${Lowercase<Head>}-${Lowercase<Tail>}`
  : Lowercase<T>;

/** GraphQL enum values are the domain's values in upper snake case. */
function fromEnum<T extends string>(value: T): FromEnum<T> {
  return value.toLowerCase().replaceAll('_', '-') as FromEnum<T>;
}

function toEnum(value: string): string {
  return value.toUpperCase().replaceAll('-', '_');
}

function decodeWallpaper(raw: typeof WallpaperNodeSchema.Type): Wallpaper {
  const capabilities: AssetCapability[] = raw.asset.capabilities.map((cap) => ({
    kind: fromEnum(cap.kind),
    format: fromEnum(cap.format),
    motion: cap.motion && fromEnum(cap.motion),
    range: cap.range && fromEnum(cap.range),
    gamut: cap.gamut && fromEnum(cap.gamut),
    alpha: cap.alpha && fromEnum(cap.alpha),
    depth: cap.depth
      ? cap.depth.kind === 'SINGLE'
        ? { kind: 'single', bits: cap.depth.bits }
        : { kind: 'gain-map', baseBits: cap.depth.baseBits, mapBits: cap.depth.mapBits }
      : null,
    coverage: cap.coverage.map((cov) => ({
      width: cov.width,
      height: cov.height,
      limits: cov.limits ? { ...cov.limits, fits: cov.limits.fits.map(fromEnum) } : null,
    })),
  }));
  return { ...raw, asset: { id: raw.asset.id, capabilities } };
}

export function decodeProfile(raw: typeof ProfileNodeSchema.Type): PublicProfile {
  const hdr = raw.picture?.hdr;
  return {
    id: raw.id,
    handle: raw.handle,
    displayName: raw.displayName,
    biographyMarkdown: raw.biographyMarkdown,
    pictureAssetId: raw.picture?.id ?? null,
    ...(hdr
      ? {
          pictureHdr: {
            format: fromEnum(hdr.format),
            motion: fromEnum(hdr.motion),
            gamut: fromEnum(hdr.gamut),
          },
        }
      : {}),
    version: raw.version,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export interface WallpaperDetail<Node, A> {
  readonly fields: string;
  readonly node: Schema.Decoder<Node>;
  readonly decode: (node: Node) => A;
  readonly maxPageSize: number;
}

function withCapabilities(
  coverage: string
): WallpaperDetail<typeof WallpaperNodeSchema.Type, Wallpaper> {
  return {
    fields: `${WALLPAPER_IDENTITY_FIELDS} asset { id capabilities { ${CAPABILITY_FIELDS} coverage { width height ${coverage} } } }`,
    node: WallpaperNodeSchema,
    decode: decodeWallpaper,
    maxPageSize: 20,
  };
}

export const wallpaperDetails = {
  summary: {
    fields: `${WALLPAPER_IDENTITY_FIELDS} asset { id }`,
    node: WallpaperSummarySchema,
    decode: (node: WallpaperSummary) => node,
    maxPageSize: 50,
  } satisfies WallpaperDetail<WallpaperSummary, WallpaperSummary>,
  withProfile: {
    fields: `wallpaperId profileId profile { ${PROFILE_FIELDS} }`,
    node: WallpaperWithProfileNodeSchema,
    decode: (node): WallpaperWithProfile => ({
      wallpaperId: node.wallpaperId,
      profileId: node.profileId,
      profile: node.profile && decodeProfile(node.profile),
    }),
    maxPageSize: 50,
  } satisfies WallpaperDetail<typeof WallpaperWithProfileNodeSchema.Type, WallpaperWithProfile>,
  single: withCapabilities(LIMIT_FIELDS),
  listed: withCapabilities(''),
};

function encodeRendition(rendition: RenditionFilter): Record<string, unknown> {
  return {
    ...(rendition.format ? { format: toEnum(rendition.format) } : {}),
    ...(rendition.motion ? { motion: toEnum(rendition.motion) } : {}),
    ...(rendition.range ? { range: toEnum(rendition.range) } : {}),
    ...(rendition.transparency ? { transparency: toEnum(rendition.transparency) } : {}),
    ...(rendition.coverage ? { coverage: rendition.coverage } : {}),
  };
}

function encodeColor(color: ColorQuery): Record<string, unknown> {
  return {
    ...(color.mode ? { mode: toEnum(color.mode) } : {}),
    ...(color.quality ? { quality: toEnum(color.quality) } : {}),
    targets: color.targets.map((target) => ({
      ...(target.mode ? { mode: toEnum(target.mode) } : {}),
      ...(target.quality ? { quality: toEnum(target.quality) } : {}),
      ...(target.color !== undefined ? { color: target.color } : {}),
      ...(target.name !== undefined ? { name: toEnum(target.name) } : {}),
      ...(target.percent !== undefined ? { percent: target.percent } : {}),
    })),
  };
}

export function encodeWallpaperSearch(query: SearchWallpapers): Record<string, unknown> {
  const filter = {
    ...(query.profileId !== undefined ? { profileId: query.profileId } : {}),
    ...(query.rendition !== undefined ? { rendition: encodeRendition(query.rendition) } : {}),
  };
  return {
    ...(Object.keys(filter).length > 0 ? { filter } : {}),
    ...(query.color !== undefined ? { sort: { color: encodeColor(query.color) } } : {}),
    ...(query.first !== undefined ? { first: query.first } : {}),
    ...(query.after !== undefined ? { after: query.after } : {}),
    ...(query.last !== undefined ? { last: query.last } : {}),
    ...(query.before !== undefined ? { before: query.before } : {}),
  };
}
