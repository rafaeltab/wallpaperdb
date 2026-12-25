import type { ProfilePictureHdr } from './picture-hdr-policy';

export type ProfilePictureSlot = 'profile' | 'menu' | 'filter' | 'contributor';

/** Width of the image in CSS pixels, inside any border, widest breakpoint first. */
const slotWidths: Record<
  ProfilePictureSlot,
  readonly { readonly width: number; readonly minViewport?: string }[]
> = {
  profile: [{ width: 104, minViewport: '40rem' }, { width: 88 }],
  menu: [{ width: 24 }],
  filter: [{ width: 40 }],
  contributor: [{ width: 48 }],
};
const screenDensities = [1, 2, 3];

export const isPictureAsset = (pictureId: string) => pictureId.startsWith('asset_');

/** Asset's picture policy lists exactly these requests, so static ones are ready ahead of time. */
const sdrRenditionUrl = (assetUrl: string, assetId: string, width: number) =>
  `${assetUrl}/assets/${encodeURIComponent(assetId)}?w=${width}&h=${width}&format=webp&range=sdr&gamut=srgb`;

const hdrRenditionUrl = (
  assetUrl: string,
  assetId: string,
  width: number,
  hdr: ProfilePictureHdr
) =>
  `${assetUrl}/assets/${encodeURIComponent(assetId)}?w=${width}&h=${width}&format=${hdr.format}&motion=${hdr.motion}&range=hdr&gamut=${hdr.gamut}`;

export function profilePictureImage(
  pictureId: string,
  slot: ProfilePictureSlot,
  assetBaseUrl: string,
  /** Another number keeps the browser from reusing an image it loaded before for this URL. */
  generation = 0,
  /** Accepted HDR representation for this display; null or omitted requests explicit SDR WebP. */
  hdr: ProfilePictureHdr | null = null
): { src: string; srcSet?: string; sizes?: string } {
  const assetUrl = assetBaseUrl.replace(/\/+$/, '');
  // Pictures in User's old storage keep their single-file URL until #1465 removes it.
  if (!isPictureAsset(pictureId))
    return { src: `${assetUrl}/profile-pictures/${encodeURIComponent(pictureId)}` };
  const displayed = slotWidths[slot];
  const url = (width: number) =>
    (hdr
      ? hdrRenditionUrl(assetUrl, pictureId, width, hdr)
      : sdrRenditionUrl(assetUrl, pictureId, width)) + (generation ? `#${generation}` : '');
  const widths = displayed
    .flatMap(({ width }) => screenDensities.map((density) => width * density))
    .sort((a, b) => a - b);
  return {
    srcSet: widths.map((width) => `${url(width)} ${width}w`).join(', '),
    sizes: displayed
      .map(({ width, minViewport }) =>
        minViewport ? `(min-width: ${minViewport}) ${width}px` : `${width}px`
      )
      .join(', '),
    src: url(widths[0]),
  };
}
