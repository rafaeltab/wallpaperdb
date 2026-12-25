import { describe, expect, it } from 'vitest';
import { type LayoutItem, layoutGrid } from '@/features/grid-layout';
import { capabilityPropertyTests, capabilityTests } from '../helpers/tags';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const contains = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

function without(free: Rect, used: Rect): Rect[] {
  const right = free.x + free.width;
  const bottom = free.y + free.height;
  const usedRight = used.x + used.width;
  const usedBottom = used.y + used.height;
  if (used.x >= right || usedRight <= free.x || used.y >= bottom || usedBottom <= free.y) {
    return [free];
  }
  return [
    { ...free, width: used.x - free.x },
    { ...free, x: usedRight, width: right - usedRight },
    { ...free, height: used.y - free.y },
    { ...free, y: usedBottom, height: bottom - usedBottom },
  ].filter(({ width, height }) => width > 0 && height > 0);
}

/** The gallery's original packer, which compared all free rectangles after every item. */
function exhaustivePlacements(items: LayoutItem[], gridWidth: number, reserved?: Rect) {
  let free: Rect[] = [{ x: 0, y: 0, width: gridWidth, height: Infinity }];
  let bottom = 0;
  const reserve = (used: Rect) => {
    const split = free.flatMap((rect) => without(rect, used));
    free = split.filter((rect) => !split.some((other) => other !== rect && contains(other, rect)));
    bottom = Math.max(bottom, used.y + used.height);
  };
  if (reserved) reserve(reserved);

  return items.flatMap(({ width, height }) => {
    const best = free
      .filter((rect) => rect.width >= width && rect.height >= height)
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .at(0);
    const { x, y } = best ?? { x: 0, y: bottom };
    reserve({ x, y, width: best ? width : gridWidth, height });
    return [x, y];
  });
}

function seededRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const aspectRatios = [1.78, 1.6, 1.33, 2.37, 0.5625, 1, 2.39, 1.5, 0.46];

/** Cards of one or two columns, with an occasional card wider than the grid. */
function randomGallery(random: () => number) {
  const columns = 1 + Math.floor(random() * 6);
  const gridWidth = columns * (300 + Math.floor(random() * 200)) + 16;
  const cell = (gridWidth - 16) / columns;
  const items = Array.from({ length: 1 + Math.floor(random() * 80) }, (_, index) => {
    const ratio = aspectRatios[Math.floor(random() * aspectRatios.length)];
    const width = cell * (columns > 1 && ratio >= 2 ? 2 : 1);
    return { id: `${index}`, width: width + (random() < 0.02 ? 3000 : 0), height: width / ratio };
  });
  return { gridWidth, items };
}

function placementsAround(expanded: Rect, items: LayoutItem[], gridWidth: number) {
  const { x, y, width, height } = expanded;
  const [reservedX, reservedY, ...placements] = layoutGrid({
    items: [{ id: 'expanded', width, height }, ...items],
    gridWidth,
    expandedItemId: 'expanded',
    viewportCenter: { x: x + width / 2, y: y + height / 2 },
  }).slots;
  return { placements, reserved: { x: reservedX, y: reservedY, width, height } };
}

describe('grid placements across random galleries', capabilityPropertyTests, () => {
  it('match the exhaustive packer', () => {
    const random = seededRandom(7);
    for (let gallery = 0; gallery < 300; gallery++) {
      const { gridWidth, items } = randomGallery(random);
      expect(layoutGrid({ items, gridWidth }).slots, `gallery ${gallery}`).toEqual(
        exhaustivePlacements(items, gridWidth)
      );
    }
  });

  it('match the exhaustive packer around an expanded card', () => {
    const random = seededRandom(11);
    for (let gallery = 0; gallery < 300; gallery++) {
      const { gridWidth, items } = randomGallery(random);
      const width = Math.min(gridWidth, 300 + random() * 600);
      const expanded = {
        x: random() * (gridWidth - width),
        y: random() * 3000,
        width,
        height: 300 + random() * 500,
      };
      const { placements, reserved } = placementsAround(expanded, items, gridWidth);
      expect(placements, `gallery ${gallery}`).toEqual(
        exhaustivePlacements(items, gridWidth, reserved)
      );
    }
  });
});

describe('grid placements with rounding errors', capabilityTests, () => {
  it('skip a gap that two identical free rectangles describe', () => {
    const items = [
      [475, 475],
      [475, 273.86516853932585],
      [475, 361.1127819548872],
      [475, 273.86516853932585],
      [475, 273.86516853932585],
      [950, 406.79497907949786],
    ].map(([width, height], index) => ({ id: `${index}`, width, height }));
    const expanded = {
      x: 1244.5654463603,
      y: 2690.7702696932342,
      width: 703.3143283814725,
      height: 373.87131456000327,
    };

    const { placements } = placementsAround(expanded, items, 2866);

    expect(placements.slice(-2)).toEqual([1900, 273.86516853932585]);
  });
});
