import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CardImage } from '@/components/grid/CardImage';
import type { GridItem } from '@/components/grid/types';
import { componentTests } from '../../helpers/tags';

const item: GridItem = {
  id: 'wlp_a',
  src: 'https://asset.example/assets/a?w=480',
  srcSet: 'https://asset.example/assets/a?w=480 480w, https://asset.example/assets/a?w=960 960w',
  fallbackSrc: 'https://asset.example/assets/a',
  width: 1920,
  height: 1080,
  aspectRatio: 16 / 9,
};

describe('CardImage', componentTests, () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks again when an image is temporarily unavailable', () => {
    render(<CardImage item={item} displayWidth={375} />);

    const failed = screen.getByRole('img');
    fireEvent.error(failed);
    act(() => vi.advanceTimersByTime(999));
    expect(screen.getByRole('img')).toBe(failed);
    act(() => vi.advanceTimersByTime(1));
    const image = screen.getByRole('img');
    expect(image).not.toBe(failed);
    expect(image).toHaveAttribute('src', item.src);
    expect(image).toHaveAttribute('srcset', item.srcSet);
    fireEvent.load(image);
    expect(image).toHaveClass('opacity-100');
  });

  it('keeps an image that loads before it is asked for again', () => {
    render(<CardImage item={item} displayWidth={375} />);

    // Another width makes the browser choose again by itself.
    const image = screen.getByRole('img');
    fireEvent.error(image);
    fireEvent.load(image);
    expect(vi.getTimerCount()).toBe(0);
    expect(image).toHaveClass('opacity-100');
  });

  it('hides a wider image that fails after a narrow one loaded, and asks once', () => {
    render(<CardImage item={item} displayWidth={375} />);

    const image = screen.getByRole('img');
    fireEvent.load(image);
    fireEvent.error(image);
    fireEvent.error(image);
    expect(image).toHaveClass('opacity-0');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stops asking once the card is gone', () => {
    const { unmount } = render(<CardImage item={item} displayWidth={375} />);

    fireEvent.error(screen.getByRole('img'));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows the original when no other image can be delivered', () => {
    render(<CardImage item={item} displayWidth={375} />);

    for (const delay of [1000, 3000, 0]) {
      expect(screen.getByRole('img')).toHaveAttribute('src', item.src);
      fireEvent.error(screen.getByRole('img'));
      act(() => vi.advanceTimersByTime(delay));
    }
    const image = screen.getByRole('img');
    expect(image).toHaveAttribute('src', item.fallbackSrc);
    expect(image).not.toHaveAttribute('srcset');
    fireEvent.error(image);
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByRole('img')).toHaveAttribute('src', item.fallbackSrc);
    fireEvent.load(image);
    expect(image).toHaveClass('opacity-100');
  });
});
