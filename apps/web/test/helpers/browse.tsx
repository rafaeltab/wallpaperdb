import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { render } from '@testing-library/react';
import {
  BrowseFilterPanelProvider,
  useBrowseFilterPanel,
} from '@/components/browse-filter-panel-context';
import { SearchBar } from '@/components/search-bar';
import { parseBrowseSearch } from '@/features/browse';
import { HomePage } from '@/routes/index';

function BrowseLayout() {
  const { isOpen, toggle } = useBrowseFilterPanel();
  return (
    <>
      <SearchBar showFilterToggle isFilterPanelOpen={isOpen} onToggleFilters={toggle} />
      <Outlet />
    </>
  );
}

/** The browse page behind its real route. Close it before the test ends. */
export function renderBrowse(initialEntry: string) {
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
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  const close = () => {
    view.unmount();
    queryClient.clear();
  };
  return { router, close };
}
