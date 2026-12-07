import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WallpaperDisplay } from '@/components/wallpaper-detail/WallpaperDisplay';
import { componentTests } from '../../helpers/tags';

it('shows the original variant indicator after the image loads', componentTests, () => {
  const variant = {
    width: 1920,
    height: 1080,
    aspectRatio: 16 / 9,
    format: 'image/',
    fileSizeBytes: 1024,
    createdAt: '2026-03-01T00:00:00.000Z',
    url: 'https://asset.example/wallpaper.webp',
  };
  const onLoadComplete = vi.fn();
  const view = render(
    <WallpaperDisplay
      variant={variant}
      isLoading
      onLoadComplete={onLoadComplete}
      showIndicator
      isOriginal
    />
  );

  expect(screen.getByTestId('wallpaper-skeleton')).toBeInTheDocument();
  expect(screen.queryByTestId('variant-indicator')).not.toBeInTheDocument();
  fireEvent.load(screen.getByRole('img', { name: 'Wallpaper 1920×1080' }));
  expect(onLoadComplete).toHaveBeenCalledOnce();

  view.rerender(
    <WallpaperDisplay
      variant={variant}
      isLoading={false}
      onLoadComplete={onLoadComplete}
      showIndicator
      isOriginal
    />
  );
  expect(screen.queryByTestId('wallpaper-skeleton')).not.toBeInTheDocument();
  const indicator = within(screen.getByTestId('variant-indicator'));
  expect(indicator.getByText('UNKNOWN')).toBeInTheDocument();
  expect(indicator.getByText('1920×1080')).toBeInTheDocument();
  expect(indicator.getByText('Original')).toBeInTheDocument();
});
