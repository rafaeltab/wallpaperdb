import type { AssetCapability, WallpaperAsset } from '@/lib/graphql/types';

type Size = { readonly width: number; readonly height: number };

interface WallpaperImage extends Size {
  readonly src: string;
  readonly srcSet?: string;
}

const renditionWidths = [480, 960, 1920, 2560, 3840];

const largest = (sizes: readonly Size[]) =>
  sizes.reduce((best, size) => (size.width * size.height > best.width * best.height ? size : best));

/** What every matching Source can become. Asset stills any animation it transforms, and WebP keeps
 * transparency, so motion and alpha never narrow the choice. */
function browserRendition(capabilities: readonly AssetCapability[]) {
  const rows = capabilities.filter(
    ({ kind, format, range }) => kind === 'QUALIFIED' && format === 'WEBP' && range === 'SDR'
  );
  const gamut = (rows.find((row) => row.gamut === 'SRGB') ?? rows[0])?.gamut;
  if (!gamut) return undefined;
  const coverage = rows.filter((row) => row.gamut === gamut).flatMap((row) => row.coverage);
  return { gamut: gamut.toLowerCase(), native: largest(coverage) };
}

/** Images in several widths, none larger than the native size they are made from. The size is that
 * of the largest Source: Sources of one Asset differ in resolution, and hardly in shape. */
export function wallpaperImage(
  { url, capabilities }: Pick<WallpaperAsset, 'url' | 'capabilities'>,
  largestWidth = 1920
): WallpaperImage {
  const { width, height } = largest(capabilities.flatMap(({ coverage }) => coverage));
  const rendition = browserRendition(capabilities);
  if (!rendition) return { src: url, width, height };
  const { gamut, native } = rendition;
  const widest = Math.min(native.width, largestWidth);
  const renditions = [...renditionWidths.filter((candidate) => candidate < widest), widest].map(
    (candidate) => {
      const box = Math.max(1, Math.round((native.height * candidate) / native.width));
      const selectors = `w=${candidate}&h=${box}&fit=inside&format=webp&range=sdr&gamut=${gamut}&motion=static&transparency=coerce`;
      return { width: candidate, url: `${url}?${selectors}` };
    }
  );
  return {
    src: renditions[0].url,
    srcSet: renditions.map((candidate) => `${candidate.url} ${candidate.width}w`).join(', '),
    width,
    height,
  };
}
