import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuuriLayout, type GridLayoutState } from '@/features/grid-layout/adapters/muuri';
import { drivenAdapterUnitTests } from '../helpers/tags';

function item(id: string, width: number, height: number) {
  const root = document.createElement('div');
  const content = document.createElement('div');
  content.dataset.itemId = id;
  root.append(content);
  return { getElement: () => root, getWidth: () => width, getHeight: () => height };
}

afterEach(() => vi.restoreAllMocks());

// jsdom does not lay out, so give boxes their styled width, rounded like Firefox to 1/60 px.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const width = Math.round(Number.parseFloat(this.style.width) * 60) / 60;
    return new DOMRect(0, 0, width, 0);
  });
});

describe('Muuri layout adapter', drivenAdapterUnitTests, () => {
  it('translates measured DOM items and rereads expansion state with the same layout callback', () => {
    const items = [item('a', 50, 20), item('b', 50, 30)];
    const itemSizes = new Map([
      ['a', { width: 50, height: 20 }],
      ['b', { width: 50, height: 30 }],
    ]);
    let state: GridLayoutState = {
      expandedItemKey: null,
      viewportCenter: null,
      marginOffset: 8,
      itemSizes,
    };
    const layout = createMuuriLayout(() => state);
    const results: {
      id: number;
      items: typeof items;
      slots: number[];
      styles: { height: string };
    }[] = [];
    layout(null, 1, items, 100, 0, (result) => {
      results.push(result);
    });
    expect(results[0]).toEqual({ id: 1, items, slots: [8, 0, 58, 0], styles: { height: '30px' } });
    expect(results[0].items).toBe(items);
    state = { expandedItemKey: 'b', viewportCenter: { x: 50, y: 50 }, marginOffset: 8, itemSizes };
    layout(null, 2, items, 100, 0, (result) => {
      results.push(result);
    });
    expect(results[1].slots.slice(2, 4)).toEqual([33, 35]);
    expect(results[1].styles.height).toBe('65px');
  });

  it('places cards by the size their styles give them, not by what they measure while moving', () => {
    const moving = [
      item('a', 100.0234375, 20.0078125),
      item('b', 99.9921875, 20),
      item('c', 200, 9),
    ];
    const layout = createMuuriLayout(() => ({
      expandedItemKey: null,
      viewportCenter: null,
      marginOffset: 0,
      itemSizes: new Map([
        ['a', { width: 100, height: 20 }],
        ['b', { width: 100, height: 20 }],
        ['c', { width: 200, height: 10 }],
      ]),
    }));

    const placed = vi.fn();
    layout(null, 1, moving, 200, 0, placed);

    expect(placed).toHaveBeenCalledWith(
      expect.objectContaining({ slots: [0, 0, 100, 0, 0, 20], styles: { height: '30px' } })
    );
  });

  it('places cards by the size the browser rounds their styles to', () => {
    const size = { width: 100.01, height: 20 };
    const layout = createMuuriLayout(() => ({
      expandedItemKey: null,
      viewportCenter: null,
      marginOffset: 0,
      itemSizes: new Map([
        ['a', size],
        ['b', size],
      ]),
    }));

    const placed = vi.fn();
    layout(null, 1, [item('a', 0, 0), item('b', 0, 0)], 300, 0, placed);

    expect(placed).toHaveBeenCalledWith(
      expect.objectContaining({ slots: [0, 0, 100 + 1 / 60, 0] })
    );
    expect(document.body).toBeEmptyDOMElement();
  });

  it('handles missing identity elements and an empty grid', () => {
    const layout = createMuuriLayout(() => ({
      expandedItemKey: 'missing',
      viewportCenter: { x: 50, y: 50 },
      marginOffset: 0,
      itemSizes: new Map(),
    }));
    const missing = {
      getElement: () => document.createElement('div'),
      getWidth: () => 50,
      getHeight: () => 20,
    };
    layout(null, 1, [missing], 100, 0, (result) => {
      expect(result.slots).toEqual([0, 0]);
    });
    layout(null, 2, [], 0, 0, (result) => {
      expect(result).toMatchObject({ slots: [], styles: { height: '0px' } });
    });
  });
});
