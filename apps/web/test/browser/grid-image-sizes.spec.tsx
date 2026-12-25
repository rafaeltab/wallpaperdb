import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '../../src/components/ui/tooltip';
import { WallpaperGrid } from '../../src/components/WallpaperGrid';
import '../../src/index.css';
import { uiCompositionTests } from '../helpers/tags';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/details">{children}</a>,
}));

// Muuri lays out on animation frames, which a busy machine delays.
configure({ asyncUtilTimeout: 5000 });

const WIDTHS = [3840, 2560, 1920, 1280, 854, 640];
const urls = new Map<number, string>();
/** Every picture the card finished downloading, by its declared width. */
let shown: number[] = [];
const recordLoad = (event: Event) => {
  if (event.target instanceof HTMLImageElement) {
    const source = event.target.currentSrc;
    shown.push(WIDTHS.find((width) => urls.get(width) === source) ?? 0);
  }
};

beforeEach(async () => {
  shown = [];
  // Browsers choose by the declared width, so one tiny picture can stand in for every size.
  const canvas = new OffscreenCanvas(16, 9);
  canvas.getContext('2d')?.fillRect(0, 0, 1, 1);
  const picture = await canvas.convertToBlob({ type: 'image/jpeg' });
  for (const width of WIDTHS) urls.set(width, URL.createObjectURL(picture));
  document.addEventListener('load', recordLoad, true);
});

afterEach(() => {
  cleanup();
  document.removeEventListener('load', recordLoad, true);
  for (const url of urls.values()) URL.revokeObjectURL(url);
});

function renderGallery(containerWidth: number) {
  const variants = WIDTHS.map((width) => ({
    width,
    height: Math.round((width * 9) / 16),
    aspectRatio: 16 / 9,
    format: 'image/jpeg',
    fileSizeBytes: 1,
    createdAt: '2024-01-15T10:30:00Z',
    url: urls.get(width) ?? '',
  }));
  const wallpaper = { wallpaperId: 'a', profileId: 'p', variants, uploadedAt: '', updatedAt: '' };
  render(
    <TooltipProvider>
      <div data-testid="container" style={{ width: containerWidth }}>
        <WallpaperGrid wallpapers={[wallpaper]} />
      </div>
    </TooltipProvider>
  );
  // Muuri hides the card until its first layout.
  return screen.findByRole('button', { name: 'Wallpaper a' });
}

it('downloads the Variant that fits the card, once', uiCompositionTests, async () => {
  // The window would fit one 768 px card, which needs the 854 px Variant; the grid has 468 px.
  await page.viewport(800, 1000);
  await renderGallery(500);
  await waitFor(() => expect(shown).toEqual([640]));
});

it(
  'sharpens an expanded card and keeps that picture after collapsing',
  uiCompositionTests,
  async () => {
    await page.viewport(1600, 1000);
    const card = await renderGallery(1590);
    await waitFor(() => expect(shown).toEqual([640]));

    // Expanding stops at 85% of the window's height: 850 px, so 1511 px wide.
    fireEvent.click(card);
    await waitFor(() => expect(shown).toEqual([640, 1920]));

    fireEvent.click(card);
    await waitFor(() => expect(card.getBoundingClientRect().width).toBeLessThan(400));
    expect(shown).toEqual([640, 1920]);
  }
);

it(
  'keeps the loaded picture when the sharper one cannot be downloaded',
  uiCompositionTests,
  async () => {
    await page.viewport(1600, 1000);
    const card = await renderGallery(1590);
    const image = screen.getByRole<HTMLImageElement>('img', { name: 'Wallpaper a' });
    await waitFor(() => expect(shown).toEqual([640]));
    URL.revokeObjectURL(urls.get(1920) ?? '');
    const failed = vi.fn();
    image.addEventListener('error', failed);

    fireEvent.click(card);

    await waitFor(() => expect(failed).toHaveBeenCalled());
    await waitFor(() => {
      expect(image.currentSrc).toBe(urls.get(640));
      expect(image.naturalWidth).toBeGreaterThan(0);
    });
  }
);
