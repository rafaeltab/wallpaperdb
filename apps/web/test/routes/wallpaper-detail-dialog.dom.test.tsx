import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { Wallpaper } from '@/lib/graphql/types';
import { WallpaperDetailPage } from '@/routes/wallpapers.$wallpaperId';
import { qualified } from '../fixtures/asset-capabilities';
import { uiCompositionTests } from '../helpers/tags';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const wallpaper: Wallpaper = {
  wallpaperId: 'wlpr_dialog',
  profileId: 'user_contributor',
  asset: {
    id: 'asset_dialog',
    url: 'https://asset.example/assets/asset_dialog',
    capabilities: [qualified('WEBP', [{ width: 1920, height: 1080 }])],
  },
  uploadedAt: '2026-03-01T00:00:00.000Z',
  updatedAt: '2026-03-01T00:00:00.000Z',
};

/** Answers every request with this response, and keeps the panel closed. */
function stubPage(respond: () => Promise<Response> = async () => Response.json({})) {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  localStorage.setItem('wallpaper-detail-panel-open', 'false');
  const requests = vi.fn(respond);
  vi.stubGlobal('fetch', requests);
  return requests;
}

function openDetails(client: QueryClient, wallpaperId: string) {
  const root = createRootRoute();
  const route = createRoute({
    getParentRoute: () => root,
    path: '/wallpapers/$wallpaperId',
    component: WallpaperDetailPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [`/wallpapers/${wallpaperId}`] }),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <input aria-label="Search" />
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  return { router, view };
}

describe('Wallpaper detail action feedback', uiCompositionTests, () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it.each(['mounted', 'away', 'returned'] as const)(
    'keeps keyboard share feedback with its originating page: %s',
    async (destination) => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: false,
        asset: query,
        addEventListener() {},
        removeEventListener() {},
      }));
      localStorage.setItem('wallpaper-detail-panel-open', 'false');
      let complete: () => void = () => {};
      const copied = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const copy = vi.fn().mockReturnValueOnce(copied).mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText: copy } });
      const client = new QueryClient();
      for (const id of ['a', 'b'])
        client.setQueryData(['wallpaper', id], { ...wallpaper, wallpaperId: id });
      const root = createRootRoute();
      const route = createRoute({
        getParentRoute: () => root,
        path: '/wallpapers/$wallpaperId',
        component: WallpaperDetailPage,
      });
      const router = createRouter({
        routeTree: root.addChildren([route]),
        history: createMemoryHistory({ initialEntries: ['/wallpapers/a'] }),
      });
      const view = render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      );
      try {
        await screen.findByRole('button', { name: 'Share' });
        fireEvent.keyDown(window, { key: 's' });
        expect(copy).toHaveBeenCalledWith(expect.stringContaining('/wallpapers/a'));
        if (destination !== 'mounted')
          await act(() =>
            router.navigate({ to: '/wallpapers/$wallpaperId', params: { wallpaperId: 'b' } })
          );
        if (destination === 'returned')
          await act(() =>
            router.navigate({ to: '/wallpapers/$wallpaperId', params: { wallpaperId: 'a' } })
          );
        await act(async () => {
          complete();
        });
        if (destination === 'mounted')
          expect(toast.success).toHaveBeenCalledExactlyOnceWith('Link copied to clipboard');
        else expect(toast.success).not.toHaveBeenCalled();
        if (destination === 'returned') {
          fireEvent.click(screen.getByRole('button', { name: 'Share' }));
          await act(async () => {});
          expect(toast.success).toHaveBeenCalledExactlyOnceWith('Link copied to clipboard');
        }
      } finally {
        view.unmount();
        client.clear();
      }
    }
  );
});

describe('Wallpaper detail dialog', uiCompositionTests, () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('loads each Wallpaper from its own Asset on A to B to A navigation', async () => {
    stubPage();
    const client = new QueryClient();
    for (const id of ['a', 'b'])
      client.setQueryData(['wallpaper', id], {
        ...wallpaper,
        wallpaperId: id,
        asset: { ...wallpaper.asset, id, url: `https://asset.example/assets/${id}` },
      });
    const { router, view } = openDetails(client, 'a');
    try {
      fireEvent.load(await screen.findByAltText('Wallpaper 1920×1080'));
      expect(screen.queryByTestId('wallpaper-skeleton')).not.toBeInTheDocument();
      for (const id of ['b', 'a']) {
        await act(() =>
          router.navigate({ to: '/wallpapers/$wallpaperId', params: { wallpaperId: id } })
        );
        const image = await screen.findByAltText('Wallpaper 1920×1080');
        expect(image.getAttribute('src')).toMatch(
          new RegExp(`^https://asset.example/assets/${id}\\?w=480&`)
        );
        expect(screen.getByTestId('wallpaper-skeleton')).toBeInTheDocument();
        fireEvent.load(image);
      }
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it.each(['button', 'shortcut'] as const)('opens the download panel by %s', async (by) => {
    stubPage(async () =>
      Response.json({
        readiness: 'ready',
        width: 1920,
        height: 1080,
        format: 'png',
        motion: 'static',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
      })
    );
    const client = new QueryClient();
    client.setQueryData(['wallpaper', wallpaper.wallpaperId], wallpaper);
    const { view } = openDetails(client, wallpaper.wallpaperId);
    try {
      const button = await screen.findByRole('button', { name: 'Download' });
      const search = screen.getByRole('textbox', { name: 'Search' });
      expect(fireEvent.keyDown(search, { key: 'D' })).toBe(true);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      if (by === 'button') fireEvent.click(button);
      else expect(fireEvent.keyDown(button, { key: 'D' })).toBe(false);
      const panel = await screen.findByRole('dialog', { name: 'Download' });

      // The page's shortcuts would act behind the panel.
      expect(fireEvent.keyDown(panel, { key: 'i' })).toBe(true);
      expect(screen.queryByRole('dialog', { name: 'Wallpaper Details' })).not.toBeInTheDocument();
      fireEvent.keyDown(panel, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      fireEvent.keyDown(button, { key: 'i' });
      expect(await screen.findByRole('dialog', { name: 'Wallpaper Details' })).toBeInTheDocument();
      fireEvent.keyDown(button, { key: 'd' });
      expect(await screen.findByRole('dialog', { name: 'Download' })).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: 'Wallpaper Details' })).not.toBeInTheDocument();
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it('keeps the contributor and dates of a Wallpaper without an Asset', async () => {
    stubPage();
    localStorage.setItem('wallpaper-detail-panel-open', 'true');
    const client = new QueryClient();
    client.setQueryData(['wallpaper', 'old'], { ...wallpaper, wallpaperId: 'old', asset: null });
    const { view } = openDetails(client, 'old');
    try {
      const dialog = await screen.findByRole('dialog', { name: 'Wallpaper Details' });
      expect(within(dialog).getByText('user_contributor')).toBeInTheDocument();
      expect(within(dialog).getAllByText('Mar 1, 2026, 12:00 AM')).toHaveLength(2);
      expect(within(dialog).queryByText('Original')).not.toBeInTheDocument();
      expect(screen.getByText("This image isn't available here.")).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
    } finally {
      view.unmount();
      client.clear();
    }
  });

  it('opens a named, described metadata dialog after loading and preserves keyboard dismissal', async () => {
    localStorage.clear();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      asset: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    let respond: (response: Response) => void = () => {};
    const pendingResponse = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pendingResponse)
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute();
    const detailRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/wallpapers/$wallpaperId',
      component: WallpaperDetailPage,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([detailRoute]),
      history: createMemoryHistory({ initialEntries: ['/wallpapers/wlpr_dialog'] }),
    });
    const user = userEvent.setup();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    );
    try {
      expect(
        await screen.findByRole('status', { name: 'Loading wallpaper details' })
      ).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      respond(
        new Response(JSON.stringify({ data: { getWallpaper: wallpaper } }), {
          headers: { 'content-type': 'application/json' },
        })
      );

      const dialog = await screen.findByRole('dialog', { name: 'Wallpaper Details' });
      expect(dialog).toHaveAccessibleDescription(
        'Wallpaper information, contributor, and facts about the original.'
      );
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await user.keyboard('i');
      expect(
        await screen.findByRole('dialog', { name: 'Wallpaper Details' })
      ).toHaveAccessibleDescription(
        'Wallpaper information, contributor, and facts about the original.'
      );
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });
});

describe('Wallpaper detail admission errors', uiCompositionTests, () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each([
    [429, false],
    [503, false],
    [429, true],
    [503, true],
  ] as const)(
    'shows HTTP %s safely with cached=%s and supports manual retry',
    async (status, cached) => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: false,
        asset: query,
        addEventListener() {},
        removeEventListener() {},
      }));
      const fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ errors: [{ message: 'private error' }] }), {
            status,
            headers: { 'content-type': 'application/json', 'retry-after': '0' },
          })
        )
      );
      vi.stubGlobal('fetch', fetch);
      const client = new QueryClient();
      if (cached)
        client.setQueryData(['wallpaper', wallpaper.wallpaperId], wallpaper, { updatedAt: 1 });
      localStorage.setItem('wallpaper-detail-panel-open', 'false');
      const root = createRootRoute();
      const route = createRoute({
        getParentRoute: () => root,
        path: '/wallpapers/$wallpaperId',
        component: WallpaperDetailPage,
      });
      const router = createRouter({
        routeTree: root.addChildren([route]),
        history: createMemoryHistory({ initialEntries: ['/wallpapers/wlpr_dialog'] }),
      });
      const view = render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      );
      try {
        expect(await screen.findByRole('alert')).toHaveTextContent(
          status === 429 ? 'network' : 'busy'
        );
        expect(screen.queryByText('Wallpaper not found')).not.toBeInTheDocument();
        expect(screen.queryByText('private error')).not.toBeInTheDocument();
        if (cached) expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
        await vi.waitFor(() =>
          expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
        );
        const attempts = fetch.mock.calls.length;
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(attempts));
      } finally {
        view.unmount();
        client.clear();
      }
    }
  );
});
