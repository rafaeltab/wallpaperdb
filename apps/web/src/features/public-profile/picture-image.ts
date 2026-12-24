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

/** Asset stores exactly these requests ahead of time. */
const renditionUrl = (assetUrl: string, assetId: string, width: number) =>
  `${assetUrl}/assets/${encodeURIComponent(assetId)}?w=${width}&h=${width}&format=webp&range=sdr&gamut=srgb`;

export function profilePictureImage(
  pictureId: string,
  slot: ProfilePictureSlot,
  assetBaseUrl: string
): { src: string; srcSet?: string; sizes?: string } {
  const assetUrl = assetBaseUrl.replace(/\/+$/, '');
  // Pictures in User's old storage keep their single-file URL until #1465 removes it.
  if (!pictureId.startsWith('asset_'))
    return { src: `${assetUrl}/profile-pictures/${encodeURIComponent(pictureId)}` };
  const displayed = slotWidths[slot];
  const widths = displayed
    .flatMap(({ width }) => screenDensities.map((density) => width * density))
    .sort((a, b) => a - b);
  return {
    srcSet: widths
      .map((width) => `${renditionUrl(assetUrl, pictureId, width)} ${width}w`)
      .join(', '),
    sizes: displayed
      .map(({ width, minViewport }) =>
        minViewport ? `(min-width: ${minViewport}) ${width}px` : `${width}px`
      )
      .join(', '),
    // React sets attributes in this order; `src` last avoids a first request for the wrong width.
    src: renditionUrl(assetUrl, pictureId, widths[0]),
  };
}
