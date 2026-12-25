import { expect, it } from 'vitest';
import { getDefaultSpan, wallpapersToGridItems } from '@/features/grid-layout';
import { wallpaperImage } from '@/features/wallpaper-delivery';
import type { AssetCapability, ListedWallpaper } from '@/lib/graphql/types';
import { capabilityTests } from '../helpers/tags';

const url = 'https://asset.example/assets/a';
const native = { width: 3840, height: 2160 };
const webp: AssetCapability = {
  kind: 'QUALIFIED',
  format: 'WEBP',
  range: 'SDR',
  gamut: 'SRGB',
  coverage: [native],
};
const original: AssetCapability = {
  kind: 'ORIGINAL_ONLY',
  format: 'PNG',
  range: null,
  gamut: null,
  coverage: [native],
};
const image = (...capabilities: AssetCapability[]) => wallpaperImage({ url, capabilities });
const rendition = (w: number, h: number, gamut = 'srgb') =>
  `${url}?w=${w}&h=${h}&fit=inside&format=webp&range=sdr&gamut=${gamut}&motion=static&transparency=coerce`;

it('asks for explicit SDR images in several widths', capabilityTests, () => {
  expect(image(original, webp)).toEqual({
    src: rendition(480, 270),
    srcSet: `${rendition(480, 270)} 480w, ${rendition(960, 540)} 960w, ${rendition(1920, 1080)} 1920w`,
    ...native,
  });
});

it('offers larger images to a view that can show them', capabilityTests, () => {
  const widths = (width: number, largestWidth?: number) =>
    wallpaperImage(
      { url, capabilities: [{ ...webp, coverage: [{ width, height: 100 }] }] },
      largestWidth
    )
      .srcSet?.split(', ')
      .map((candidate) => candidate.split(' ')[1]);
  expect(widths(7680)).toEqual(['480w', '960w', '1920w']);
  expect(widths(7680, 3840)).toEqual(['480w', '960w', '1920w', '2560w', '3840w']);
  expect(widths(3000, 3840)).toEqual(['480w', '960w', '1920w', '2560w', '3000w']);
});

it('never asks for more pixels than a Source has', capabilityTests, () => {
  expect(image({ ...webp, coverage: [{ width: 600, height: 901 }] }).srcSet).toBe(
    `${rendition(480, 721)} 480w, ${rendition(600, 901)} 600w`
  );
  expect(image({ ...webp, coverage: [{ width: 200, height: 100 }] }).srcSet).toBe(
    `${rendition(200, 100)} 200w`
  );
  expect(image({ ...webp, coverage: [{ width: 5000, height: 1 }] }).src).toBe(rendition(480, 1));
});

it('keeps the gamut that Asset can deliver, and prefers sRGB', capabilityTests, () => {
  const wide: AssetCapability = { ...webp, gamut: 'P3' };
  expect(image(wide).src).toBe(rendition(480, 270, 'p3'));
  expect(image(wide, webp).src).toBe(rendition(480, 270));
});

it('uses the largest Source that any matching capability covers', capabilityTests, () => {
  const small: AssetCapability = { ...webp, coverage: [{ width: 640, height: 360 }] };
  const wide: AssetCapability = { ...webp, gamut: 'P3', coverage: [{ width: 7680, height: 4320 }] };
  expect(image(small, wide, webp).srcSet).toBe(image(webp).srcSet);
  expect(image(small, wide).srcSet).toContain(' 640w');
  expect(image(small, wide).srcSet).not.toContain(' 960w');
});

it.each([
  ['nothing can be transformed', original],
  ['the original happens to be SDR WebP', { ...webp, kind: 'ORIGINAL_ONLY' as const }],
  ['only HDR can be delivered', { ...webp, range: 'HDR' as const }],
  ['no browser format can be delivered', { ...webp, format: 'AVIF' as const }],
])('shows the original when %s', capabilityTests, (_name, capability) => {
  expect(image(capability)).toEqual({ src: url, ...native });
});

const listed = (wallpaperId: string, facts: Partial<ListedWallpaper>): ListedWallpaper => ({
  wallpaperId,
  profileId: 'owner',
  variants: [],
  ...facts,
});

it.each([
  [
    'the largest first',
    [
      { width: 3440, height: 1440 },
      { width: 1290, height: 540 },
    ],
  ],
  [
    'the smallest first',
    [
      { width: 1290, height: 540 },
      { width: 3440, height: 1440 },
    ],
  ],
])(
  'lays an Asset with several Sources out by its largest, listed %s',
  capabilityTests,
  (_name, coverage) => {
    const [item] = wallpapersToGridItems([
      listed('several', {
        // Only the smaller Source can be transformed here.
        asset: {
          url,
          capabilities: [
            { ...webp, coverage: [{ width: 1290, height: 540 }] },
            { ...original, coverage },
          ],
        },
      }),
    ]);
    expect(item).toMatchObject({ width: 3440, height: 1440, fallbackSrc: url });
    expect(item.srcSet).toContain(' 1290w');
    expect(item.srcSet).not.toContain(' 1920w');
    expect(getDefaultSpan(item)).toEqual({ cols: 2, rows: 1 });
  }
);

it('keeps showing Wallpapers that have variants, and skips empty ones', capabilityTests, () => {
  const variants = [{ url: '/legacy', width: 1200, height: 800, format: 'image/jpeg' }];
  const items = wallpapersToGridItems([
    listed('legacy', { asset: null, variants }),
    listed('empty', { asset: null }),
  ]);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: 'legacy', src: '/legacy', aspectRatio: 1.5 });
  expect(items[0].srcSet).toBeUndefined();
});
