import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type LayoutFunction, MuuriGrid, MuuriItem } from '../../src/index.js';
import { componentTests } from '../helpers/tags.js';

// Muuri checks for the Web Animations API once, when it loads; these animations never finish.
beforeAll(() => {
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    value: () => ({ onfinish: null, cancel() {} }),
  });
  return () => Reflect.deleteProperty(Element.prototype, 'animate');
});

afterEach(cleanup);

describe('item reveal', componentTests, () => {
  it('reveals appended items only after their layout finishes and keeps existing items visible', async () => {
    let finishLayout: (() => void) | undefined;
    const layout: LayoutFunction = (_grid, id, items, _width, _height, callback) => {
      finishLayout = () =>
        callback({
          id,
          items,
          slots: items.flatMap((_, index) => [index * 120, 80]),
          styles: { height: '180px' },
        });
    };
    function Gallery({ ids }: { ids: string[] }) {
      return (
        <MuuriGrid layout={layout} layoutDuration={0}>
          {ids.map((id) => (
            <MuuriItem key={id} data-testid={id}>
              <div style={{ width: 100, height: 100 }}>{id}</div>
            </MuuriItem>
          ))}
        </MuuriGrid>
      );
    }
    const { rerender } = render(<Gallery ids={['existing']} />);
    await waitFor(() => expect(finishLayout).toBeDefined());
    await act(async () => finishLayout?.());
    await waitFor(() => expect(screen.getByTestId('existing')).toBeVisible());

    finishLayout = undefined;
    rerender(<Gallery ids={['existing', 'portrait', 'ultrawide']} />);
    await waitFor(() => expect(finishLayout).toBeDefined());
    expect(screen.getByTestId('existing')).toBeVisible();
    expect(screen.getByTestId('portrait')).not.toBeVisible();
    expect(screen.getByTestId('ultrawide')).not.toBeVisible();

    await act(async () => finishLayout?.());
    await waitFor(() => expect(screen.getByTestId('portrait')).toBeVisible());
    expect(screen.getByTestId('portrait')).toHaveStyle({
      transform: 'translateX(120px) translateY(80px)',
    });
    expect(screen.getByTestId('ultrawide')).toBeVisible();
    expect(screen.getByTestId('ultrawide')).toHaveStyle({
      transform: 'translateX(240px) translateY(80px)',
    });
    expect(screen.getByTestId('existing')).toHaveStyle({
      transform: 'translateX(0px) translateY(80px)',
    });
  });

  it('reveals new items at once while a removal still moves the existing ones', async () => {
    const layout: LayoutFunction = (_grid, id, items, _width, _height, callback) =>
      callback({
        id,
        items,
        slots: items.flatMap((_, index) => [index * 120, 0]),
        styles: { height: '100px' },
      });
    const gallery = (ids: string[]) => (
      <MuuriGrid layout={layout} layoutDuration={300}>
        {ids.map((id) => (
          <MuuriItem key={id} data-testid={id} />
        ))}
      </MuuriGrid>
    );
    const { rerender } = render(gallery(['removed', 'moving']));
    await waitFor(() => expect(screen.getByTestId('moving')).toBeVisible());

    await act(async () => rerender(gallery(['moving', 'new'])));

    expect(screen.getByTestId('new')).toBeVisible();
    await waitFor(() => expect(screen.getByTestId('moving')).toHaveClass('muuri-item-positioning'));
    expect(screen.getByTestId('new')).toHaveStyle({
      transform: 'translateX(120px) translateY(0px)',
    });
  });
});
