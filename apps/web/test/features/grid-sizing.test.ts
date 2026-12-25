import { expect, it } from 'vitest';
import {
  generateSkeletonItems,
  getDefaultSpan,
  gridCellSize,
  gridItemDimensions,
  wallpapersToGridItems,
} from '@/features/grid-layout';
import type { Variant } from '@/lib/graphql/types';
import { capabilityTests } from '../helpers/tags';

function gridItem(...sizes: Array<[width: number, height: number, format?: string]>) {
  const variants = sizes.map(
    ([width, height, format = 'image/jpeg']): Variant => ({
      width,
      height,
      aspectRatio: width / height,
      format,
      fileSizeBytes: 1,
      createdAt: '2024-01-15T10:30:00Z',
      url: `/w?w=${width}&h=${height}`,
    })
  );
  const [item] = wallpapersToGridItems([
    { wallpaperId: 'a', profileId: 'p', variants, uploadedAt: '', updatedAt: '' },
  ]);
  return item;
}

it('offers every Variant of the same picture next to the original', capabilityTests, () => {
  // 853x480 and 3362x1440 carry the pixel rounding Variant Generator produces.
  expect(gridItem([3840, 2160], [853, 480], [640, 360]).srcSet).toBe(
    '/w?w=3840&h=2160 3840w, /w?w=853&h=480 853w, /w?w=640&h=360 640w'
  );
  expect(gridItem([5160, 2210], [3362, 1440]).srcSet).toBe(
    '/w?w=5160&h=2210 5160w, /w?w=3362&h=1440 3362w'
  );
});

it('leaves out Variants that would show another crop or format', capabilityTests, () => {
  expect(gridItem([4000, 2250], [1080, 1920], [1280, 720], [640, 360, 'image/avif']).srcSet).toBe(
    '/w?w=4000&h=2250 4000w, /w?w=1280&h=720 1280w'
  );
});

it('shows the original when nothing can stand in for it', capabilityTests, () => {
  const alone = gridItem([6000, 4000]);
  expect(alone.src).toBe('/w?w=6000&h=4000');
  expect(alone.srcSet).toBeUndefined();
  // An EXIF-rotated original is stored sideways; its Variants are upright.
  const rotated = gridItem([4000, 2250], [1080, 1920], [720, 1280]);
  expect(rotated.src).toBe('/w?w=4000&h=2250');
  expect(rotated.srcSet).toBeUndefined();
});

it('distributes columns across the available width including gaps', capabilityTests, () => {
  expect(gridCellSize(1000, 200, 10)).toBe(237.5);
  expect(gridCellSize(180, 200, 10)).toBe(160);
  expect(gridCellSize(0, 200, 10)).toBe(0);
  expect(gridCellSize(15, 200, 10)).toBe(0);
});

it(
  'preserves aspect ratio and caps expanded images at native and viewport dimensions',
  capabilityTests,
  () => {
    const item = { id: 'a', src: '/a', width: 500, height: 250, aspectRatio: 2 };
    expect(getDefaultSpan(item)).toEqual({ cols: 2, rows: 1 });
    const base = gridItemDimensions({
      item,
      span: { cols: 2, rows: 1 },
      isExpanded: false,
      cellSize: 200,
      gap: 10,
      containerWidth: 1000,
      viewportHeight: 800,
    });
    expect(base).toEqual({ width: 420, height: 215, margin: 5 });
    const expanded = gridItemDimensions({
      item,
      span: { cols: 2, rows: 1 },
      isExpanded: true,
      cellSize: 200,
      gap: 10,
      containerWidth: 1000,
      viewportHeight: 800,
    });
    expect(expanded).toEqual({ width: 510, height: 260, margin: 5 });
    const limited = gridItemDimensions({
      item,
      span: { cols: 1, rows: 1 },
      isExpanded: true,
      cellSize: 200,
      gap: 10,
      containerWidth: 250,
      viewportHeight: 200,
    });
    expect(limited.width - 10).toBeCloseTo(227.5);
    expect((limited.width - 10) / (limited.height - 10)).toBeCloseTo(2);
  }
);

it('creates stable varied skeleton identities across appended pages', capabilityTests, () => {
  const initial = generateSkeletonItems(6);
  const appended = generateSkeletonItems(2, 6);
  expect(new Set([...initial, ...appended].map((item) => item.id)).size).toBe(8);
  expect(new Set(initial.map((item) => item.aspectRatio)).size).toBe(6);
  expect(appended[0].aspectRatio).toBe(initial[0].aspectRatio);
});

it('returns finite empty content dimensions for expanded zero-width cells', capabilityTests, () => {
  const item = { id: 'a', src: '/a', width: 500, height: 250, aspectRatio: 2 };
  expect(
    gridItemDimensions({
      item,
      span: { cols: 1, rows: 1 },
      isExpanded: true,
      cellSize: 0,
      gap: 10,
      containerWidth: 0,
      viewportHeight: 800,
    })
  ).toEqual({ width: 10, height: 10, margin: 5 });
  expect(
    gridItemDimensions({
      item,
      span: { cols: 1, rows: 1 },
      isExpanded: true,
      cellSize: 0,
      gap: 0,
      containerWidth: 0,
      viewportHeight: 800,
    })
  ).toEqual({ width: 0, height: 0, margin: 0 });
});
