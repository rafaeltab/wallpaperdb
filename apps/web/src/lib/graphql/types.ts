// Manual types matching Gateway schema (apps/gateway/src/graphql/schema.ts)

export interface Wallpaper {
  wallpaperId: string;
  profileId: string;
  profile?: Profile | null;
  /** Null for a Wallpaper from the old upload pipeline. */
  asset: IdentifiedWallpaperAsset | null;
  uploadedAt: string;
  updatedAt: string;
}

export interface Variant {
  width: number;
  height: number;
  aspectRatio: number;
  format: string;
  fileSizeBytes: number;
  createdAt: string;
  url: string; // Computed by Gateway - no need to construct URLs manually
}

/** The delivery facts that choosing an image needs. Null means unknown. */
export interface AssetCapability {
  kind: 'QUALIFIED' | 'ORIGINAL_ONLY';
  format: 'JPG' | 'PNG' | 'WEBP' | 'AVIF' | 'GIF';
  range: 'SDR' | 'HDR' | null;
  gamut: 'SRGB' | 'P3' | 'REC2020' | null;
  coverage: Array<{ width: number; height: number }>;
}

export interface WallpaperAsset {
  /** The original. Asset's query parameters select a Rendition of it. */
  url: string;
  capabilities: AssetCapability[];
}

/** Everything Asset announces about one output, and about each native size it is made from. */
export interface DetailedAssetCapability extends AssetCapability {
  motion: 'STATIC' | 'ANIMATED' | null;
  depth: {
    kind: 'SINGLE' | 'GAIN_MAP';
    bits: number | null;
    baseBits: number | null;
    mapBits: number | null;
  } | null;
  alpha: 'OPAQUE' | 'BINARY' | 'FRACTIONAL' | null;
  coverage: Array<{
    width: number;
    height: number;
    /** Null for an unchanged original. */
    limits: {
      maxWidth: number;
      maxHeight: number;
      maxPixels: number;
      fits: Array<'INSIDE' | 'CONTAIN' | 'COVER' | 'FILL'>;
    } | null;
  }>;
}

export interface IdentifiedWallpaperAsset extends WallpaperAsset {
  id: string;
  capabilities: DetailedAssetCapability[];
}

/** A Wallpaper as search results list it. It has either an Asset or variants. */
export interface ListedWallpaper extends Pick<Wallpaper, 'wallpaperId' | 'profileId'> {
  asset?: WallpaperAsset | null;
  variants: Array<Pick<Variant, 'width' | 'height' | 'format' | 'url'>>;
}

export interface PageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor?: string;
  endCursor?: string;
}

export interface WallpaperEdge {
  node: ListedWallpaper;
}

export interface WallpaperConnection {
  edges: WallpaperEdge[];
  pageInfo: PageInfo;
}

export interface WallpaperFilter {
  profileId?: string;
  rendition?: RenditionFilter;
}

/** One deliverable output must have all of these. */
export interface RenditionFilter {
  format?: AssetCapability['format'];
  motion?: 'STATIC' | 'ANIMATED';
  range?: NonNullable<AssetCapability['range']>;
  transparency?: 'OPAQUE' | 'TRANSPARENT';
  coverage?: CoverageFilter;
}

export interface CoverageFilter {
  minWidth?: number;
  minHeight?: number;
  aspectRatio?: { width: number; height: number };
}

export interface WallpaperSort {
  color?: ColorSort;
}

export interface ColorSort {
  mode?: 'VIBE' | 'PROPORTIONS';
  quality?: 'RELAXED' | 'FAVORITE' | 'STRICT';
  targets: ColorTarget[];
}

export type ColorTargetName =
  | 'RED'
  | 'ORANGE'
  | 'YELLOW'
  | 'GREEN'
  | 'TEAL'
  | 'CYAN'
  | 'BLUE'
  | 'PURPLE'
  | 'PINK'
  | 'BROWN'
  | 'BLACK'
  | 'GRAY'
  | 'WHITE'
  | 'GRAYSCALE'
  | 'STRICT_GRAYSCALE'
  | 'NEAR_NEUTRAL'
  | 'DARK'
  | 'LIGHT'
  | 'BRIGHT'
  | 'VIVID'
  | 'MUTED'
  | 'MONOCHROMATIC'
  | 'RAINBOW';

export interface ColorTarget {
  mode?: 'VIBE' | 'PROPORTIONS';
  quality?: 'RELAXED' | 'FAVORITE' | 'STRICT';
  color?: string;
  name?: ColorTargetName;
  percent?: number;
}

export interface ProfilePictureHdr {
  format: 'AVIF' | 'JPG' | 'PNG' | 'WEBP';
  motion: 'STATIC' | 'ANIMATED';
  gamut: 'SRGB' | 'P3' | 'REC2020';
}

export interface ProfilePicture {
  id: string;
  hdr?: ProfilePictureHdr | null;
}

export interface Profile {
  id: string;
  version?: number;
  handle: string;
  displayName: string;
  biographyMarkdown: string;
  picture: ProfilePicture | null;
  canonicalPath: string;
}

export interface HandleResolution {
  profile: Profile;
  requestedHandle: string;
  isAlias: boolean;
  canonicalHandle: string;
}

export type ProfileSearchResult = Omit<Profile, 'biographyMarkdown'>;

export interface ProfileConnection {
  edges: Array<{ node: ProfileSearchResult }>;
  pageInfo: PageInfo;
}
