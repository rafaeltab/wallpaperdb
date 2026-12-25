import type { Variant, Wallpaper } from '@/lib/graphql/types';
import type { GridItem, ItemSpan } from './items';

/**
 * Aspect ratios used for skeleton items to create visual variety.
 */
const SKELETON_ASPECT_RATIOS = [
  1.78, // 16:9 standard
  1.6, // 16:10
  1.33, // 4:3
  2.33, // 21:9 ultrawide
  0.56, // 9:16 portrait
  1.0, // 1:1 square
];

/**
 * Generates skeleton placeholder GridItems for loading states.
 * These items have varied aspect ratios to look natural in the grid.
 */
export function generateSkeletonItems(count: number, startIndex = 0): GridItem[] {
  return Array.from({ length: count }, (_, i) => {
    const aspectRatio = SKELETON_ASPECT_RATIOS[(startIndex + i) % SKELETON_ASPECT_RATIOS.length];
    // Use reasonable dimensions that match the aspect ratio
    const width = 1920;
    const height = Math.round(width / aspectRatio);

    return {
      id: `skeleton-${startIndex + i}`,
      src: '',
      width,
      height,
      aspectRatio,
      isSkeleton: true,
    };
  });
}

/**
 * Aspect ratio thresholds for determining item spans.
 * These can be adjusted based on visual preferences.
 */
const ASPECT_RATIO_THRESHOLDS = {
  /** Aspect ratio above which an image is considered ultrawide (e.g., 21:9 = 2.33) */
  ULTRAWIDE: 2.0,
  /** Aspect ratio below which an image is considered portrait (e.g., 9:16 = 0.5625) */
  PORTRAIT: 0.6,
} as const;

/**
 * Calculate the span for an item based on its aspect ratio.
 *
 * - Ultrawide images (AR >= 2.0): span 2 columns, 1 row
 * - Portrait images (AR <= 0.6): span 1 column, 2 rows
 * - Standard images: span 1 column, 1 row
 */
export function getDefaultSpan(item: GridItem): ItemSpan {
  const { aspectRatio } = item;

  if (aspectRatio >= ASPECT_RATIO_THRESHOLDS.ULTRAWIDE) {
    // Ultrawide (21:9, 32:9, etc.) → 2 columns, 1 row
    return { cols: 2, rows: 1 };
  }

  if (aspectRatio <= ASPECT_RATIO_THRESHOLDS.PORTRAIT) {
    // Portrait (9:16, 9:21, etc.) → 1 column, 2 rows
    return { cols: 1, rows: 2 };
  }

  // Standard (16:9, 4:3, 1:1, etc.) → 1 column, 1 row
  return { cols: 1, rows: 1 };
}

/**
 * Calculate the span for an expanded item.
 * Expanded items double their span in both dimensions.
 */
function clampSpan(value: number): ItemSpan['cols'] {
  return value >= 2 ? 2 : 1;
}

export function getExpandedSpan(baseSpan: ItemSpan): ItemSpan {
  return {
    cols: clampSpan(baseSpan.cols * 2),
    rows: clampSpan(baseSpan.rows * 2),
  };
}

/** Rounding to whole pixels moves a small Variant's ratio by well under this fraction. */
const SAME_RATIO_TOLERANCE = 0.02;

/**
 * Lists the Variants that can stand in for the primary one. Another ratio would be cropped
 * differently (an EXIF-rotated original, for example), and `srcset` cannot say that a browser
 * may not support another format.
 */
function interchangeableSrcSet(primary: Variant, variants: Variant[]): string | undefined {
  const ratio = primary.width / primary.height;
  const candidates = variants.filter(
    (variant) =>
      variant.format === primary.format &&
      Math.abs(variant.width / variant.height / ratio - 1) <= SAME_RATIO_TOLERANCE
  );
  if (candidates.length < 2) return undefined;
  return candidates.map((variant) => `${variant.url} ${variant.width}w`).join(', ');
}

/**
 * Convert a Wallpaper from the GraphQL API to a GridItem.
 * Uses the first variant for dimensions and URL.
 */
function wallpaperToGridItem(wallpaper: Wallpaper): GridItem | null {
  const variant = wallpaper.variants[0];
  if (!variant) {
    return null;
  }

  return {
    id: wallpaper.wallpaperId,
    src: variant.url,
    srcSet: interchangeableSrcSet(variant, wallpaper.variants),
    width: variant.width,
    height: variant.height,
    aspectRatio: variant.aspectRatio,
    metadata: {
      profileId: wallpaper.profileId,
      uploadedAt: wallpaper.uploadedAt,
      variantCount: wallpaper.variants.length,
      wallpaper: wallpaper, // Store full wallpaper for actions (download, share, view)
    },
  };
}

/**
 * Convert an array of Wallpapers to GridItems.
 * Filters out wallpapers without variants.
 */
export function wallpapersToGridItems(wallpapers: Wallpaper[]): GridItem[] {
  return wallpapers.map(wallpaperToGridItem).filter((item): item is GridItem => item !== null);
}

/**
 * Configuration for image expansion behavior.
 */
export interface ExpansionConfig {
  /** Target area increase multiplier (e.g., 4.0 = 4x area, 2x dimensions) */
  areaMultiplier: number;
  /** Max width as fraction of container (e.g., 0.95) */
  maxWidthFraction: number;
  /** Max height as fraction of viewport (e.g., 0.85) */
  maxHeightFraction: number;
}

/**
 * Default expansion configuration.
 * Provides balanced growth for all aspect ratios.
 * Images are also capped at their native resolution to prevent upscaling.
 */
const DEFAULT_EXPANSION_CONFIG: ExpansionConfig = {
  areaMultiplier: 4.0,
  maxWidthFraction: 0.95,
  maxHeightFraction: 0.85,
};

/**
 * Calculate expanded dimensions using area-based scaling with dimension caps.
 *
 * This algorithm ensures visually similar growth for all aspect ratios by:
 * 1. Targeting a consistent area increase (rather than linear width scaling)
 * 2. Capping both width AND height to prevent any image from dominating
 * 3. Scaling down proportionally when hitting either constraint
 *
 * @param baseWidth - Base width before expansion
 * @param baseHeight - Base height before expansion
 * @param aspectRatio - Image aspect ratio (width / height)
 * @param maxWidth - Maximum allowed width
 * @param maxHeight - Maximum allowed height
 * @param areaMultiplier - Target area increase (e.g., 2.25 for 2.25x area)
 */
function calculateExpandedDimensions(
  baseWidth: number,
  baseHeight: number,
  aspectRatio: number,
  maxWidth: number,
  maxHeight: number,
  areaMultiplier: number
): { width: number; height: number } {
  if (baseWidth <= 0 || baseHeight <= 0 || maxWidth <= 0 || maxHeight <= 0) {
    return { width: 0, height: 0 };
  }

  // Step 1: Calculate target area
  const baseArea = baseWidth * baseHeight;
  const targetArea = baseArea * areaMultiplier;

  // Step 2: Calculate ideal dimensions from target area preserving aspect ratio
  // Area = w * h, AR = w / h
  // Solving: w = sqrt(Area * AR), h = sqrt(Area / AR)
  const idealWidth = Math.sqrt(targetArea * aspectRatio);
  const idealHeight = Math.sqrt(targetArea / aspectRatio);

  // Step 3: Calculate scale factors for each constraint
  const widthScale = maxWidth / idealWidth;
  const heightScale = maxHeight / idealHeight;

  // Step 4: Use the more restrictive constraint (but don't scale up beyond ideal)
  const scaleFactor = Math.min(widthScale, heightScale, 1);

  return {
    width: idealWidth * scaleFactor,
    height: idealHeight * scaleFactor,
  };
}

export function gridCellSize(containerWidth: number, baseSize: number, gap: number): number {
  const availableWidth = Math.max(0, containerWidth - gap);
  const columns = Math.max(1, Math.floor(availableWidth / (baseSize + gap)));
  return Math.max(0, availableWidth / columns - gap);
}

export interface GridItemDimensionsOptions {
  item: GridItem;
  span: ItemSpan;
  isExpanded: boolean;
  cellSize: number;
  gap: number;
  containerWidth: number;
  viewportHeight: number;
}
export function gridItemDimensions({
  item,
  span,
  isExpanded,
  cellSize,
  gap,
  containerWidth,
  viewportHeight,
}: GridItemDimensionsOptions): { width: number; height: number; margin: number } {
  let width = span.cols * cellSize + (span.cols - 1) * gap;
  let height = width / item.aspectRatio;
  if (isExpanded) {
    const config = DEFAULT_EXPANSION_CONFIG;
    const expanded = calculateExpandedDimensions(
      width,
      height,
      item.aspectRatio,
      Math.max(0, Math.min(containerWidth * config.maxWidthFraction - gap, item.width)),
      Math.max(0, Math.min(viewportHeight * config.maxHeightFraction, item.height)),
      config.areaMultiplier
    );
    width = expanded.width;
    height = expanded.height;
  }
  return { width: width + gap, height: height + gap, margin: gap / 2 };
}
