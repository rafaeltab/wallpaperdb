import { act, render, waitFor } from '@testing-library/react';
import Muuri, { type LayoutFunction } from 'muuri';
import { StrictMode, useEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MuuriGrid, MuuriItem, useRefresh } from '../../src/index.js';
import { componentTests, regressionPropertyTests } from '../helpers/tags.js';

interface Card {
  id: string;
  width: number;
  height: number;
}

const gridWidth = 400;

// jsdom does not measure elements, so report the size each one declares.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const card = this.querySelector<HTMLElement>('[data-card]') ?? this;
    const width = card.dataset.card ? Number.parseFloat(card.style.width) : gridWidth;
    return new DOMRect(0, 0, width, Number.parseFloat(card.style.height) || 0);
  });
});

afterEach(() => vi.restoreAllMocks());

function CardContent({ card }: { card: Card }) {
  const { refresh } = useRefresh();
  const size = `${card.width}x${card.height}`;
  const previousSize = useRef(size);
  useEffect(() => {
    if (previousSize.current === size) return;
    previousSize.current = size;
    refresh();
  }, [size, refresh]);
  return <div data-card={card.id} style={{ width: card.width, height: card.height }} />;
}

interface GalleryProps {
  cards: Card[];
  gridRef: { current: Muuri | null };
  layout?: LayoutFunction;
}

function Gallery({ cards, gridRef, layout }: GalleryProps) {
  return (
    <MuuriGrid ref={gridRef} layout={layout} layoutDuration={0}>
      {cards.map((card) => (
        <MuuriItem key={card.id}>
          <CardContent card={card} />
        </MuuriItem>
      ))}
    </MuuriGrid>
  );
}

const cards = (...ids: number[]) => ids.map((id) => ({ id: `${id}`, width: 100, height: 100 }));

function cardId(element: Element | undefined) {
  return element?.querySelector<HTMLElement>('[data-card]')?.dataset.card;
}

function placements(grid: Muuri | null) {
  return (grid?.getItems() ?? []).map((item) => {
    const { left, top } = item.getPosition();
    return { id: cardId(item.getElement()), left, top };
  });
}

function countingLayout() {
  return vi.fn<LayoutFunction>((_grid, id, items, _width, _height, callback) => {
    callback({
      id,
      items,
      slots: items.flatMap((_, index) => [index * 100, 0]),
      styles: { height: '100px' },
    });
  });
}

describe('layout batching', componentTests, () => {
  it.each([
    { change: 'appending a page', next: cards(1, 2, 3, 4, 5, 6, 7) },
    { change: 'removing several items', next: cards(4) },
    {
      change: 'resizing every item',
      next: cards(1, 2, 3, 4).map((card) => ({ ...card, width: 50 })),
    },
    {
      change: 'adding, removing, and resizing at once',
      next: [...cards(1, 3).map((card) => ({ ...card, height: 50 })), ...cards(5, 6)],
    },
  ])('lays out once and in item order when $change', async ({ next }) => {
    const layout = countingLayout();
    const gridRef = { current: null };
    const { rerender } = render(<Gallery cards={cards(1, 2, 3, 4)} {...{ gridRef, layout }} />);
    await waitFor(() => expect(placements(gridRef.current)).toHaveLength(4));
    layout.mockClear();

    await act(async () => rerender(<Gallery cards={next} {...{ gridRef, layout }} />));

    expect(layout).toHaveBeenCalledTimes(1);
    expect(placements(gridRef.current)).toEqual(
      next.map(({ id }, index) => ({ id, left: index * 100, top: 0 }))
    );
  });

  it('registers appended items once under StrictMode', async () => {
    const layout = countingLayout();
    const gridRef = { current: null };
    const gallery = (shown: Card[]) => (
      <StrictMode>
        <Gallery cards={shown} {...{ gridRef, layout }} />
      </StrictMode>
    );
    const { rerender } = render(gallery(cards(1, 2)));
    await waitFor(() => expect(placements(gridRef.current)).toHaveLength(2));
    layout.mockClear();

    await act(async () => rerender(gallery(cards(1, 2, 3, 4))));

    expect(layout).toHaveBeenCalledTimes(1);
    expect(placements(gridRef.current).map(({ id }) => id)).toEqual(['1', '2', '3', '4']);
  });

  it('does not lay out when a filtered-out item is removed', async () => {
    const layout = countingLayout();
    const gridRef: { current: Muuri | null } = { current: null };
    const { rerender } = render(<Gallery cards={cards(1, 2, 3)} {...{ gridRef, layout }} />);
    await waitFor(() => expect(placements(gridRef.current)).toHaveLength(3));
    gridRef.current?.filter((item) => cardId(item.getElement()) !== '2');
    layout.mockClear();

    await act(async () => rerender(<Gallery cards={cards(1, 3)} {...{ gridRef, layout }} />));

    expect(placements(gridRef.current).map(({ id }) => id)).toEqual(['1', '3']);
    expect(layout).not.toHaveBeenCalled();
  });

  it('drops a queued layout when the grid unmounts first', async () => {
    const layout = countingLayout();
    const gridRef = { current: null };
    const { rerender, unmount } = render(<Gallery cards={cards(1)} {...{ gridRef, layout }} />);
    await waitFor(() => expect(placements(gridRef.current)).toHaveLength(1));
    layout.mockClear();

    rerender(<Gallery cards={cards(1, 2, 3)} {...{ gridRef, layout }} />);
    unmount();
    await act(async () => {});

    expect(layout).not.toHaveBeenCalled();
  });
});

function seededRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return (max: number) => Math.floor(next() * max);
}

/** Plain Muuri laid out after every single change, as the gallery did before batching. */
function createPerItemGrid() {
  const container = document.createElement('div');
  document.body.append(container);
  const grid = new Muuri(container, { layoutDuration: 0, items: [] });
  const find = (id: string) => grid.getItems().find((item) => cardId(item.getElement()) === id);

  return {
    grid,
    apply(previous: Card[], next: Card[]) {
      for (const { id } of previous) {
        const item = next.some((card) => card.id === id) ? undefined : find(id);
        if (!item) continue;
        grid.hide([item], { instant: true });
        grid.remove([item], { removeElements: true, layout: true });
      }
      for (const card of next) {
        const existing = find(card.id);
        const element = existing?.getElement() ?? document.createElement('div');
        if (!existing) element.innerHTML = `<div><div data-card="${card.id}"></div></div>`;
        const content = element.querySelector<HTMLElement>('[data-card]');
        content?.style.setProperty('width', `${card.width}px`);
        content?.style.setProperty('height', `${card.height}px`);
        if (existing) grid.refreshItems([existing]).layout();
        else grid.add(element, { layout: true });
      }
    },
    destroy() {
      grid.destroy();
      container.remove();
    },
  };
}

describe('batched placements', regressionPropertyTests, () => {
  it.each(Array.from({ length: 25 }, (_, seed) => seed))(
    'match laying out after every change (seed %i)',
    async (seed) => {
      const random = seededRandom(seed);
      const reference = createPerItemGrid();
      const gridRef = { current: null };
      let nextId = 0;
      const newCards = (count: number) =>
        Array.from({ length: count }, () => ({
          id: `${nextId++}`,
          width: 50 + random(8) * 50,
          height: 30 + random(200),
        }));

      let shown = newCards(1 + random(20));
      const { rerender } = render(<Gallery cards={shown} gridRef={gridRef} />);
      await waitFor(() => expect(placements(gridRef.current)).toHaveLength(shown.length));
      reference.apply([], shown);

      for (let change = 0; change < 8; change++) {
        const previous = shown;
        shown = [
          ...previous
            .filter(() => random(5) > 0)
            .map((card) => (random(3) ? card : { ...card, width: 50 + random(8) * 50 })),
          ...newCards(random(6)),
        ];
        await act(async () => rerender(<Gallery cards={shown} gridRef={gridRef} />));
        reference.apply(previous, shown);
        expect(placements(gridRef.current)).toEqual(placements(reference.grid));
      }
      reference.destroy();
    }
  );
});
