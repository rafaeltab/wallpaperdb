import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { PublicProfilePage } from '../../src/components/profile/public-profile-page';
import type { ListedWallpaper } from '../../src/lib/graphql/types';
import '../../src/index.css';
import { uiCompositionTests } from '../helpers/tags';

vi.mock('@clerk/react', () => ({ useAuth: () => ({ isSignedIn: false, userId: null }) }));

const sizes = [
  [1920, 1080],
  [1080, 1920],
  [1600, 1200],
  [2560, 1080],
  [1200, 1200],
];

function wallpaper(index: number): ListedWallpaper {
  const [width, height] = sizes[(index * 3 + (index >> 2)) % sizes.length];
  return {
    wallpaperId: `card-${index}`,
    profileId: 'user_ada',
    asset: {
      url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
      capabilities: [
        {
          kind: 'ORIGINAL_ONLY',
          format: 'JPG',
          range: 'SDR',
          gamut: 'SRGB',
          coverage: [{ width, height }],
        },
      ],
    },
  };
}

let releaseSecondPage: () => void;

beforeEach(() => {
  const secondPage = new Promise<void>((resolve) => {
    releaseSecondPage = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const start = JSON.parse(String(init.body)).variables.after ? 40 : 0;
      if (start) await secondPage;
      const edges = Array.from({ length: start ? 20 : 40 }, (_, index) => ({
        node: wallpaper(start + index),
      }));
      const pageInfo = { hasNextPage: !start, hasPreviousPage: start > 0, endCursor: 'second' };
      return Response.json({ data: { searchWallpapers: { edges, pageInfo } } });
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderProfile() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const profile = {
    id: 'user_ada',
    handle: 'ada',
    displayName: 'Ada Lovelace',
    picture: null,
    canonicalPath: '/profiles/@ada',
    biographyMarkdown: '',
    version: 1,
  };
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <PublicProfilePage profile={profile} /> }),
    history: createMemoryHistory(),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

const cards = () => [...document.querySelectorAll<HTMLElement>('.muuri-item')];

/** Card boxes relative to the grid, once this many are visible and none are moving. */
async function settledCards(count: number) {
  let previous = '';
  await expect
    .poll(
      () => {
        const current = JSON.stringify(boxes());
        const isStill = current === previous && !document.querySelector('.muuri-item-positioning');
        previous = current;
        return (
          isStill &&
          cards().filter((card) => card.checkVisibility({ visibilityProperty: true })).length
        );
      },
      { interval: 250, timeout: 8000 }
    )
    .toBe(count);
  return boxes();
}

function boxes() {
  const grid = document.querySelector('.muuri')?.getBoundingClientRect();
  return cards().map((card) => {
    const box = card.getBoundingClientRect();
    return {
      left: Math.round(box.left - (grid?.left ?? 0)),
      top: Math.round(box.top - (grid?.top ?? 0)),
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
  });
}

function overlaps(placed: ReturnType<typeof boxes>) {
  return placed.flatMap((a, index) =>
    placed
      .slice(index + 1)
      .filter(
        (b) =>
          a.left + a.width > b.left + 1 &&
          b.left + b.width > a.left + 1 &&
          a.top + a.height > b.top + 1 &&
          b.top + b.height > a.top + 1
      )
  );
}

describe('wallpapers on a profile page', uiCompositionTests, () => {
  it('adds the next page without moving the cards already shown', async () => {
    await page.viewport(1280, 800);
    renderProfile();
    const firstPage = await settledCards(40);

    window.scrollTo(0, document.documentElement.scrollHeight);
    releaseSecondPage();
    const both = await settledCards(60);

    expect(both.slice(0, 40)).toEqual(firstPage);
    expect(overlaps(both)).toEqual([]);
  });

  it('places cards after resizing like a page opened at that size', async () => {
    const widths = [700, 1000, 900];
    const opened = [];
    for (const width of widths) {
      await page.viewport(width, 800);
      const view = renderProfile();
      opened.push(await settledCards(40));
      view.unmount();
    }

    await page.viewport(1280, 800);
    renderProfile();
    await settledCards(40);
    const resized = [];
    for (const width of widths) {
      await page.viewport(width, 800);
      resized.push(await settledCards(40));
    }

    expect(resized).toEqual(opened);
    expect(resized.flatMap(overlaps)).toEqual([]);
  }, 40_000);

  it('makes room for an expanded card and puts everything back when it collapses', async () => {
    await page.viewport(1280, 800);
    renderProfile();
    const before = await settledCards(40);
    const card = page.getByRole('button', { name: 'Wallpaper card-0', exact: true });

    await card.click();
    await expect.element(card).toHaveAttribute('aria-expanded', 'true');
    const expanded = await settledCards(40);
    expect(expanded[0].width).toBeGreaterThan(before[0].width);
    expect(overlaps(expanded)).toEqual([]);

    await card.click();
    await expect.element(card).toHaveAttribute('aria-expanded', 'false');
    expect(await settledCards(40)).toEqual(before);
  });
});
