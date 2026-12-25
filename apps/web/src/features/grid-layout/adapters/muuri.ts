import type { LayoutFunction, MuuriItemInstance } from '@wallpaperdb/react-muuri';
import { layoutGrid } from '../index';

export interface GridLayoutState {
  expandedItemKey: string | null;
  viewportCenter: { x: number; y: number } | null;
  marginOffset: number;
  /** The sizes the cards are styled with. */
  itemSizes: ReadonlyMap<string, { width: number; height: number }>;
}

type MeasuredItem = Pick<MuuriItemInstance, 'getElement' | 'getWidth' | 'getHeight'>;

/**
 * The size a browser gives a box styled with this size, in whole steps of 1/64 device pixel.
 * Measuring it instead adds an error while the card moves, which grows further down the page.
 */
function boxSize(styledSize: number) {
  const stepsPerPixel = 64 * window.devicePixelRatio;
  const floatError = 1e-6;
  return Math.floor(styledSize * stepsPerPixel + floatError) / stepsPerPixel;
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
    const { expandedItemKey, viewportCenter, marginOffset, itemSizes } = readState();
    const measured = items.map((item, index) => {
      const id =
        item.getElement()?.querySelector('[data-item-id]')?.getAttribute('data-item-id') ??
        `muuri-${index}`;
      const styled = itemSizes.get(id);
      return {
        id,
        width: styled ? boxSize(styled.width) : item.getWidth(),
        height: styled ? boxSize(styled.height) : item.getHeight(),
      };
    });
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
