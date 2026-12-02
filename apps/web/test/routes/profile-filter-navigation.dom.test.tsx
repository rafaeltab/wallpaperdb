import { createRouter } from '@tanstack/react-router';
import { routerDependencies } from '#src/dependencies/router.js';
import { browseFilterPanelContextDependencies } from '#src/components/browse-filter-panel-context.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, Outlet } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowseFilterPanelProvider } from '#src/components/browse-filter-panel-context.js';
import { SearchBar } from '#src/components/search-bar.js';
import { parseBrowseSearch } from '#src/features/browse/index.js';
import { HomePage } from '#src/routes/index.js';
import { triggerIntersection } from '../setup.js';

function BrowseLayout() {
  const { isOpen, toggle } = browseFilterPanelContextDependencies.useBrowseFilterPanel();
  return (
    <>
      <SearchBar showFilterToggle isFilterPanelOpen={isOpen} onToggleFilters={toggle} />
      <Outlet />
    </>
  );
}

interface GraphQLRequest {
  operationName: string;
  variables: Record<string, unknown>;
}

function renderBrowse(initialEntry: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <BrowseFilterPanelProvider>
        <BrowseLayout />
      </BrowseFilterPanelProvider>
    ),
  });
  const browseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: HomePage,
    validateSearch: parseBrowseSearch,
  });
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  const router = createRouter({ routeTree: rootRoute.addChildren([browseRoute]), history });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <routerDependencies.RouterProvider router={router} />
    </QueryClientProvider>
  );
  return { router, view, queryClient };
}

describe('Profile filter navigation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('saves the displayed default color through the real route without changing the picker', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: {
              searchWallpapers: {
                edges: [],
                pageInfo: { hasNextPage: false, hasPreviousPage: false, endCursor: null },
              },
            },
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      )
    );
    const user = userEvent.setup();
    const { router, view, queryClient } = renderBrowse('/?format=png&after=old_cursor');
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      await user.click(screen.getByRole('button', { name: 'Add color or feature' }));
      expect(screen.getByRole('textbox', { name: 'Hex color' })).toHaveValue('#5D80D6');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(router.state.location.search).toEqual({ format: 'png', colors: [{ color: '#5D80D6', quality: 'FAVORITE' }] })
      );
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });

  it('selects and clears a favorite vibe while retaining combined filters and the next-page sort', async () => {
    const requests: GraphQLRequest[] = [];
    const filter = {
      profileId: 'user_Ada',
      variants: { format: 'image/png', aspectRatio: 16 / 9 },
    };
    const sort = {
      color: { targets: [{ color: '#FF0000', mode: 'VIBE', quality: 'FAVORITE' }] },
    };
    const profile = {
      id: 'user_Ada',
      handle: 'ada',
      displayName: 'Ada',
      picture: null,
      canonicalPath: '/profiles/@ada',
      biographyMarkdown: '',
    };
    const wallpaper = (wallpaperId: string) => ({
      wallpaperId,
      profileId: profile.id,
      uploadedAt: '2026-09-30T00:00:00.000Z',
      updatedAt: '2026-09-30T00:00:00.000Z',
      variants: [
        {
          width: 1920,
          height: 1080,
          aspectRatio: 16 / 9,
          format: 'image/png',
          fileSizeBytes: 100,
          createdAt: '2026-09-30T00:00:00.000Z',
          url: 'https://example.com/wallpaper.png',
        },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const request: GraphQLRequest = JSON.parse(String(init.body));
        requests.push(request);
        const ranked = Boolean(request.variables.sort);
        const nextPage = request.variables.after === 'ranked_cursor';
        const data =
          request.operationName === 'GetProfile'
            ? { profile }
            : {
                searchWallpapers: {
                  edges: [
                    {
                      node: wallpaper(
                        ranked ? (nextPage ? 'ranked_second' : 'ranked_first') : 'ordinary'
                      ),
                    },
                  ],
                  pageInfo: {
                    hasNextPage: ranked && !nextPage,
                    hasPreviousPage: nextPage,
                    endCursor: 'ranked_cursor',
                  },
                },
              };
        return new Response(JSON.stringify({ data }), {
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    const user = userEvent.setup();
    const { router, view, queryClient } = renderBrowse(
      '/?profileId=user_Ada&format=png&aspectRatio=16-9&after=old_cursor'
    );
    try {
      expect(await screen.findByRole('button', { name: 'Wallpaper ordinary' })).toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      await user.click(screen.getByRole('button', { name: 'Add color or feature' }));
      const editor = screen.getByRole('dialog');
      fireEvent.change(within(editor).getByRole('textbox', { name: 'Hex color' }), {
        target: { value: '#ff0000' },
      });
      await user.click(within(editor).getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(router.state.location.search).toEqual({
          profileId: 'user_Ada',
          format: 'png',
          aspectRatio: '16-9',
          colors: [{ color: '#FF0000', quality: 'FAVORITE' }],
        })
      );
      await waitFor(() =>
        expect(requests).toContainEqual(
          expect.objectContaining({
            operationName: 'SearchWallpapers',
            variables: { filter, sort, first: 20, after: null },
          })
        )
      );
      expect(
        await screen.findByRole('button', { name: 'Wallpaper ranked_first' })
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Wallpaper ordinary' })).not.toBeInTheDocument();
      act(() => triggerIntersection(true));
      await waitFor(() =>
        expect(requests).toContainEqual(
          expect.objectContaining({
            operationName: 'SearchWallpapers',
            variables: { filter, sort, first: 20, after: 'ranked_cursor' },
          })
        )
      );
      expect(
        await screen.findByRole('button', { name: 'Wallpaper ranked_second' })
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Wallpaper ranked_first' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Remove #FF0000' }));
      await waitFor(() =>
        expect(router.state.location.search).toEqual({
          profileId: 'user_Ada',
          format: 'png',
          aspectRatio: '16-9',
        })
      );
      await waitFor(() =>
        expect(requests).toContainEqual(
          expect.objectContaining({
            operationName: 'SearchWallpapers',
            variables: { filter, first: 20, after: null },
          })
        )
      );
      expect(await screen.findByRole('button', { name: 'Wallpaper ordinary' })).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Wallpaper ranked_first' })
      ).not.toBeInTheDocument();
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });

  it('carries a selected Profile ID through real navigation and wallpaper requests, then clears only ownership', async () => {
    const requests: GraphQLRequest[] = [];
    const profile = {
      id: 'user_Ada',
      handle: 'ada-lovelace',
      displayName: 'Ada Lovelace',
      picture: null,
      canonicalPath: '/profiles/@ada-lovelace',
      biographyMarkdown: '',
      version: 1,
    };
    const pageInfo = { hasNextPage: false, hasPreviousPage: false, endCursor: null };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const request: GraphQLRequest = JSON.parse(String(init.body));
        requests.push({ operationName: request.operationName, variables: request.variables });
        const data =
          request.operationName === 'SearchProfiles'
            ? { searchProfiles: { edges: [{ node: profile }], pageInfo } }
            : request.operationName === 'GetProfile'
              ? { profile }
              : { searchWallpapers: { edges: [], pageInfo } };
        return new Response(JSON.stringify({ data }), {
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    const user = userEvent.setup();
    const { router, view, queryClient } = renderBrowse('/?format=png&after=old_cursor');
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      await user.type(await screen.findByRole('searchbox', { name: 'Profile' }), 'countess');
      await user.click(
        await screen.findByRole('button', { name: 'Select Ada Lovelace (@ada-lovelace)' })
      );

      await waitFor(() =>
        expect(router.state.location.search).toEqual({
          format: 'png',
          profileId: 'user_Ada',
        })
      );
      await waitFor(() =>
        expect(requests).toContainEqual({
          operationName: 'SearchWallpapers',
          variables: {
            first: 20,
            after: null,
            filter: { variants: { format: 'image/png' }, profileId: 'user_Ada' },
          },
        })
      );
      expect(requests).toContainEqual({
        operationName: 'SearchProfiles',
        variables: { query: 'countess', first: 10, after: null },
      });
      expect(await screen.findByText('@ada-lovelace')).toBeInTheDocument();
      expect(await screen.findByText('No wallpapers match these filters.')).toBeInTheDocument();
      expect(
        screen.getByText('Try another Profile or clear a filter to see more wallpapers.')
      ).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Upload wallpaper' })).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Toggle filters' }));
      await user.click(screen.getByRole('button', { name: 'Clear Profile filter' }));
      await waitFor(() => expect(router.state.location.search).toEqual({ format: 'png' }));
      await waitFor(() =>
        expect(requests.at(-1)).toEqual({
          operationName: 'SearchWallpapers',
          variables: { first: 20, after: null, filter: { variants: { format: 'image/png' } } },
        })
      );
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });

  it('returns to the beginning of an exhausted cursor without dropping the selected Profile or filters', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: {
                profile: null,
                searchWallpapers: {
                  edges: [],
                  pageInfo: { hasNextPage: false, hasPreviousPage: false },
                },
              },
            }),
            { headers: { 'content-type': 'application/json' } }
          )
      )
    );
    const user = userEvent.setup();
    const { router, view, queryClient } = renderBrowse(
      '/?profileId=user_Ada&format=png&after=old_cursor'
    );
    try {
      await user.click(await screen.findByRole('link', { name: 'Go to beginning' }));
      await waitFor(() =>
        expect(router.state.location.search).toEqual({
          profileId: 'user_Ada',
          format: 'png',
        })
      );
      expect(
        await screen.findByRole('button', { name: 'Clear Profile filter' })
      ).toBeInTheDocument();
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });

  it.each([
    'pending',
    'failed',
  ] as const)('lets readers clear a Profile while wallpaper requests are %s', async (state) => {
    const wallpaperRequests: GraphQLRequest[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const request: GraphQLRequest = JSON.parse(String(init.body));
        if (request.operationName === 'SearchWallpapers') {
          wallpaperRequests.push(request);
          if (state === 'failed') throw new Error('Gateway unavailable');
          return new Promise<Response>(() => {});
        }
        return new Response(JSON.stringify({ data: { profile: null } }), {
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    const user = userEvent.setup();
    const { router, view, queryClient } = renderBrowse('/?profileId=user_Ada&format=png');
    try {
      await waitFor(() => expect(wallpaperRequests).toHaveLength(1));
      if (state === 'failed') {
        expect(await screen.findByText('Failed to load wallpapers')).toBeInTheDocument();
      }
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      expect(screen.getByRole('searchbox', { name: 'Profile' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Clear Profile filter' }));
      await waitFor(() => expect(router.state.location.search).toEqual({ format: 'png' }));
      await waitFor(() =>
        expect(wallpaperRequests.at(-1)?.variables).toEqual({
          filter: { variants: { format: 'image/png' } },
          first: 20,
          after: null,
        })
      );
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });
});
