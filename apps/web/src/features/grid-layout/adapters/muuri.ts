import type { LayoutFunction, MuuriItemInstance } from '@wallpaperdb/react-muuri';
import { layoutGrid } from '../index';
import { createBoxSizes } from './box-sizes';

export interface GridLayoutState {
  expandedItemKey: string | null;
  viewportCenter: { x: number; y: number } | null;
  marginOffset: number;
  /** The sizes the cards are styled with. */
  itemSizes: ReadonlyMap<string, { width: number; height: number }>;
}

type MeasuredItem = Pick<MuuriItemInstance, 'getElement' | 'getWidth' | 'getHeight'>;

export function createMuuriLayout(readState: () => GridLayoutState) {
  const boxSizes = createBoxSizes();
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
    const styledSizes = [...itemSizes.values()].flatMap(({ width, height }) => [width, height]);
    const boxes = boxSizes(new Set(styledSizes));
    const measured = items.map((item, index) => {
      const id =
        item.getElement()?.querySelector('[data-item-id]')?.getAttribute('data-item-id') ??
        `muuri-${index}`;
      const styled = itemSizes.get(id);
      return {
        id,
        width: (styled && boxes.get(styled.width)) ?? item.getWidth(),
        height: (styled && boxes.get(styled.height)) ?? item.getHeight(),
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
