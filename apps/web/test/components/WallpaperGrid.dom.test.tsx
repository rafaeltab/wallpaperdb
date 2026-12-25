import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WallpaperGrid } from '@/components/WallpaperGrid';
import type { ListedWallpaper } from '@/lib/graphql/types';
import { componentTests } from '../helpers/tags';

const wallpaper: ListedWallpaper = {
  wallpaperId: 'landscape',
  profileId: 'owner',
  asset: {
    url: 'https://example.com/assets/landscape',
    capabilities: [
      {
        kind: 'ORIGINAL_ONLY',
        format: 'JPG',
        range: 'SDR',
        gamut: 'SRGB',
        coverage: [{ width: 1920, height: 1080 }],
      },
    ],
  },
};

afterEach(cleanup);

describe('WallpaperGrid pagination', componentTests, () => {
  it('shows initial loading placeholders before a profile has any results', async () => {
    const { container, rerender } = render(<WallpaperGrid wallpapers={[]} isLoading />);
    const skeletons = container.querySelectorAll('[data-slot="skeleton"]');
    expect(skeletons).toHaveLength(12);
    await waitFor(() => {
      for (const skeleton of skeletons) expect(skeleton).toBeVisible();
    });
    expect(screen.queryByText('Loading more wallpapers…')).toBeNull();

    rerender(<WallpaperGrid wallpapers={[wallpaper]} />);
    expect(container.querySelector('[data-item-id^="skeleton-"]')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Wallpaper landscape' })).toBeVisible();
  });

  it('keeps loading placeholders outside the gallery until dimensions are known', async () => {
    const { container, rerender } = render(<WallpaperGrid wallpapers={[wallpaper]} />);
    const existingCard = await screen.findByRole('button', { name: 'Wallpaper landscape' });

    rerender(<WallpaperGrid wallpapers={[wallpaper]} isLoadingMore />);

    expect(container.querySelector('[data-item-id^="skeleton-"]')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Loading more wallpapers');
    expect(screen.getByRole('button', { name: 'Wallpaper landscape' })).toBe(existingCard);

    rerender(<WallpaperGrid wallpapers={[wallpaper]} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'Wallpaper landscape' })).toBe(existingCard);
  });
});
