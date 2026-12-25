import type { LayoutFunction, MuuriItemInstance } from '@wallpaperdb/react-muuri';
import { layoutGrid } from '../index';

export interface GridLayoutState {
  expandedItemKey: string | null;
  viewportCenter: { x: number; y: number } | null;
  marginOffset: number;
}

type MeasuredItem = Pick<MuuriItemInstance, 'getElement' | 'getWidth' | 'getHeight'>;

/**
 * Measuring a card while it moves adds a tiny error, and identical cards must stay identical.
 * Browsers size boxes in steps of 1/64 device pixel, so snap to the step the card really has.
 */
function toLayoutStep(size: number) {
  const stepsPerPixel = 64 * window.devicePixelRatio;
  return Math.round(size * stepsPerPixel) / stepsPerPixel;
}

export function createMuuriLayout(readState: () => GridLayoutState) {
  return (<TItem extends MeasuredItem>(
    _grid: unknown,
    layoutId: number,
    items: TItem[],
    gridWidth: number,
    _gridHeight: number,
    callback: (result: {
      id: number;
      items: TItem[];
      slots: number[];
      styles: { height: string };
    }) => void
  ) => {
    const { expandedItemKey, viewportCenter, marginOffset } = readState();
    const measured = items.map((item, index) => ({
      id:
        item.getElement()?.querySelector('[data-item-id]')?.getAttribute('data-item-id') ??
        `muuri-${index}`,
      width: toLayoutStep(item.getWidth()),
      height: toLayoutStep(item.getHeight()),
    }));
    const { slots, height } = layoutGrid({
      items: measured,
      gridWidth,
      expandedItemId: expandedItemKey,
      viewportCenter,
      marginOffset,
    });
    callback({ id: layoutId, items, slots, styles: { height: `${height}px` } });
  }) satisfies LayoutFunction;
}
