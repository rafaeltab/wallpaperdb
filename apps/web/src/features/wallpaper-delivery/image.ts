import type { AssetCapability, WallpaperAsset } from '@/lib/graphql/types';

type Size = { readonly width: number; readonly height: number };

export interface WallpaperImage extends Size {
  readonly src: string;
  readonly srcSet?: string;
}

const renditionWidths = [480, 960, 1920];

const largest = (sizes: readonly Size[]) =>
  sizes.reduce((best, size) => (size.width * size.height > best.width * best.height ? size : best));

function browserRendition(capabilities: readonly AssetCapability[]) {
  const rows = capabilities.filter(
    ({ kind, format, range }) => kind === 'QUALIFIED' && format === 'WEBP' && range === 'SDR'
  );
  return rows.find(({ gamut }) => gamut === 'SRGB') ?? rows[0];
}

/** Images in several widths, none larger than the native size they are made from. The size is that
 * of the largest Source: Sources of one Asset differ in resolution, and hardly in shape. */
export function wallpaperImage({ url, capabilities }: WallpaperAsset): WallpaperImage {
  const { width, height } = largest(capabilities.flatMap(({ coverage }) => coverage));
  const row = browserRendition(capabilities);
  if (!row?.gamut) return { src: url, width, height };
  const native = largest(row.coverage);
  const widest = Math.min(native.width, renditionWidths[renditionWidths.length - 1]);
  const renditions = [...renditionWidths.filter((candidate) => candidate < widest), widest].map(
    (candidate) => {
      const box = Math.max(1, Math.round((native.height * candidate) / native.width));
      const selectors = `w=${candidate}&h=${box}&fit=inside&format=webp&range=sdr&gamut=${row.gamut?.toLowerCase()}`;
      return { width: candidate, url: `${url}?${selectors}` };
    }
  );
  return {
    src: renditions[0].url,
    srcSet: renditions.map((rendition) => `${rendition.url} ${rendition.width}w`).join(', '),
    width,
    height,
  };
}
