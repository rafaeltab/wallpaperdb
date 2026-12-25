import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMuuriLayout, type GridLayoutState } from '@/features/grid-layout/adapters/muuri';
import { drivenAdapterUnitTests } from '../helpers/tags';

function item(id: string, width: number, height: number) {
  const root = document.createElement('div');
  const content = document.createElement('div');
  content.dataset.itemId = id;
  root.append(content);
  return { getElement: () => root, getWidth: () => width, getHeight: () => height };
}

afterEach(() => vi.unstubAllGlobals());

describe('Muuri layout adapter', drivenAdapterUnitTests, () => {
  it('translates measured DOM items and rereads expansion state with the same layout callback', () => {
    const items = [item('a', 50, 20), item('b', 50, 30)];
    let state: GridLayoutState = { expandedItemKey: null, viewportCenter: null, marginOffset: 8 };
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
    state = { expandedItemKey: 'b', viewportCenter: { x: 50, y: 50 }, marginOffset: 8 };
    layout(null, 2, items, 100, 0, (result) => {
      results.push(result);
    });
    expect(results[1].slots.slice(2, 4)).toEqual([33, 35]);
    expect(results[1].styles.height).toBe('65px');
  });

  it.each([
    { devicePixelRatio: 1, width: 50.015625 },
    // Half of a 1/64 px step, where rounding to that step would flip either way.
    { devicePixelRatio: 2, width: 50.0078125 },
  ])(
    'places cards measured during their animation like cards at rest at $devicePixelRatio x',
    ({ devicePixelRatio, width }) => {
      vi.stubGlobal('devicePixelRatio', devicePixelRatio);
      const layout = createMuuriLayout(() => ({
        expandedItemKey: null,
        viewportCenter: null,
        marginOffset: 0,
      }));
      const slots: number[][] = [];
      const measure = (error: number) =>
        layout(
          null,
          1,
          [
            item('a', width + error, 20 + error),
            item('b', width - error, 20),
            item('c', width * 2, 10),
          ],
          width * 2,
          0,
          (result) => slots.push(result.slots)
        );

      measure(0.0001);
      measure(-0.0001);

      const atRest = [0, 0, width, 0, 0, 20];
      expect(slots).toEqual([atRest, atRest]);
    }
  );

  it('handles missing identity elements and an empty grid', () => {
    const layout = createMuuriLayout(() => ({
      expandedItemKey: 'missing',
      viewportCenter: { x: 50, y: 50 },
      marginOffset: 0,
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
