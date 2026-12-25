import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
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
let picture: Blob;
/** Every picture the card showed, by its declared width. */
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
  picture = await canvas.convertToBlob({ type: 'image/jpeg' });
  for (const width of WIDTHS) urls.set(width, URL.createObjectURL(picture));
  document.addEventListener('load', recordLoad, true);
});

afterEach(() => {
  cleanup();
  document.removeEventListener('load', recordLoad, true);
  for (const url of urls.values()) URL.revokeObjectURL(url);
});

function gallery() {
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
  return (
    <TooltipProvider>
      <WallpaperGrid wallpapers={[wallpaper]} />
    </TooltipProvider>
  );
}

function renderGallery(containerWidth: number) {
  render(<div style={{ width: containerWidth }}>{gallery()}</div>);
  // Muuri hides the card until its first layout.
  return screen.findByRole('button', { name: 'Wallpaper a' });
}

it('asks once, for the Variant that fits the card', uiCompositionTests, async () => {
  // The window fits one 758 px card, which needs the 854 px Variant; the grid's card is 468 px.
  await page.viewport(790, 1000);
  const container = document.createElement('div');
  container.style.width = '500px';
  document.body.append(container);
  // A browser chooses an image when scripts yield, which is also when mutations are reported.
  const asked = new Set<string>();
  const observer = new MutationObserver(() => {
    const image = container.querySelector('img');
    if (image) asked.add(image.sizes);
  });
  observer.observe(container, { attributes: true, childList: true, subtree: true });
  // `act` would run effects before the browser gets that chance.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  const root = createRoot(container);
  try {
    root.render(gallery());
    await expect.poll(() => shown, { timeout: 5000 }).toEqual([640]);
    expect([...asked]).toEqual(['468px']);
  } finally {
    root.unmount();
    observer.disconnect();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it(
  'sharpens an expanded card and keeps that picture when collapsed',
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
  'keeps the loaded picture when sharpening fails, and tries again',
  uiCompositionTests,
  async () => {
    await page.viewport(1600, 1000);
    const sharper = new URL(`/__test__/delayed-image/${crypto.randomUUID()}`, location.href).href;
    // The server hands out each release once, and tells browsers not to store it.
    const serve = (body: BodyInit) => fetch(`${sharper}/release`, { method: 'POST', body });
    urls.set(1920, sharper);
    await serve('not an image');
    const card = await renderGallery(1590);
    const image = () => screen.getByRole<HTMLImageElement>('img', { name: 'Wallpaper a' });
    await waitFor(() => expect(shown).toEqual([640]));

    fireEvent.click(card);
    await waitFor(() => expect(performance.getEntriesByName(sharper)).toHaveLength(1));
    expect(image().currentSrc).toBe(urls.get(640));
    expect(image().naturalWidth).toBeGreaterThan(0);

    fireEvent.click(card);
    await serve(picture);
    fireEvent.click(card);
    await waitFor(() => expect(image().currentSrc).toBe(sharper));
  }
);
