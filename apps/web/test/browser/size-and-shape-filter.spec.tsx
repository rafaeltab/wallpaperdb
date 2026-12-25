import { cleanup, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SizeAndShapeFilter } from '../../src/components/size-and-shape-filter';
import '../../src/index.css';
import { componentTests } from '../helpers/tags';

afterEach(cleanup);

function Filter() {
  const [value, setValue] = useState<string>();
  return <SizeAndShapeFilter value={value} onChange={setValue} />;
}
const button = (selection: string) =>
  page.getByRole('button', { name: `Size and shape: ${selection}` });
const chooser = page.getByRole('dialog', { name: 'Size and shape' });
const settled = () =>
  Promise.all(
    chooser
      .element()
      .getAnimations()
      .map(({ finished }) => finished)
  );

describe('Size and shape chooser', componentTests, () => {
  it.each([
    ['desktop', 1280, 800, 0],
    ['mobile', 375, 667, 0],
    ['mobile, with the button low on the page', 375, 667, 560],
  ])('opens next to its button on %s', async (_name, width, height, top) => {
    await page.viewport(width, height);
    render(
      <div style={{ padding: 16, paddingTop: 16 + top }}>
        <Filter />
      </div>
    );
    await button('Any size and shape').click();
    await expect.element(chooser).toBeVisible();
    await settled();
    const opener = button('Any size and shape').element().getBoundingClientRect();
    const panel = chooser.element().getBoundingClientRect();
    const gap = top ? opener.top - panel.bottom : panel.top - opener.bottom;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(8);
    expect(panel.left).toBeGreaterThanOrEqual(0);
    expect(panel.right).toBeLessThanOrEqual(width);
    expect(panel.top).toBeGreaterThanOrEqual(0);
    expect(panel.bottom).toBeLessThanOrEqual(height);
    for (const choice of chooser.element().querySelectorAll('button'))
      expect(choice.scrollWidth).toBeLessThanOrEqual(choice.clientWidth);
    await chooser.getByRole('button', { name: '9:20' }).click();
    await expect.element(button('9:20, any size')).toBeVisible();
  });

  it('chooses, reopens and closes with the keyboard', async () => {
    await page.viewport(1280, 800);
    render(<Filter />);
    await userEvent.keyboard('{Tab}');
    await expect.element(button('Any size and shape')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect
      .element(chooser.getByRole('button', { name: 'Any size and shape' }))
      .toHaveFocus();
    await userEvent.keyboard('{Tab}');
    await expect.element(chooser.getByRole('button', { name: '1920 × 1080' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(chooser).not.toBeInTheDocument();
    await expect.element(button('1920 × 1080 or larger')).toHaveFocus();

    await userEvent.keyboard(' ');
    await expect.element(chooser).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(chooser).not.toBeInTheDocument();
    await expect.element(button('1920 × 1080 or larger')).toHaveFocus();
  });
});
