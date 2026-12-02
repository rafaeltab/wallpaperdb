import { routerDependencies } from '#src/dependencies/router.js';
import { routerDevtoolsDependencies } from '#src/dependencies/routerDevtools.js';
import { browseFilterPanelContextDependencies } from '#src/components/browse-filter-panel-context.js';
import { userMenuDependencies } from '#src/components/user-menu.js';
import { uploadQueueToastManagerDependencies } from '#src/components/upload/upload-queue-toast-manager.js';
import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, Outlet, useRouterState } from '@tanstack/react-router';

import { Image, X } from 'lucide-react';
import { AppSidebar } from '#src/components/app-sidebar.js';
import { BrowseFilterPanelProvider } from '#src/components/browse-filter-panel-context.js';
import { HeaderLayout } from '#src/components/header-layout.js';
import { SearchBar } from '#src/components/search-bar.js';
import { Button } from '#src/components/ui/button.js';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '#src/components/ui/sidebar.js';

interface RouterContext {
  queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
});

function RootLayout() {
  const routerState = useRouterState();

  // Check if we're on the wallpaper details page.
  // NOTE: TanStack Router strips the basepath (VITE_BASE_PATH) from location.pathname in
  // router state, so this check works correctly regardless of sub-path deployment.
  // e.g. at basepath="/web", navigating to /web/wallpapers/123 → pathname is /wallpapers/123.
  const isWallpaperDetailsPage = routerState.location.pathname.startsWith('/wallpapers/');
  const isBrowsePage = routerState.location.pathname === '/';

  return (
    <BrowseFilterPanelProvider>
      <uploadQueueToastManagerDependencies.UploadQueueToastManager />
      <RootLayoutContent
        isBrowsePage={isBrowsePage}
        isWallpaperDetailsPage={isWallpaperDetailsPage}
      />
    </BrowseFilterPanelProvider>
  );
}

function RootLayoutContent({
  isBrowsePage,
  isWallpaperDetailsPage,
}: {
  isBrowsePage: boolean;
  isWallpaperDetailsPage: boolean;
}) {
  const { isOpen, toggle, onBrowseLinkClick } = browseFilterPanelContextDependencies.useBrowseFilterPanel();

  const handleClose = () => {
    // Close the current tab/window
    window.close();
  };

  return (
    <div className="[--header-height:3.5rem]">
      <SidebarProvider defaultOpen={false} className="flex flex-col">
        {/* Header is OUTSIDE the sidebar/content flex */}
        <header className="sticky top-0 z-50 flex h-(--header-height) w-full items-center border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
          <HeaderLayout
            left={
              <>
                <SidebarTrigger className="-ml-1" />
                <routerDependencies.Link
                  to="/"
                  className="flex items-center gap-2 shrink-0"
                  onClick={onBrowseLinkClick}
                >
                  <Image className="h-6 w-6 text-primary" />
                  <span className="text-xl font-bold text-foreground hidden sm:inline">
                    WallpaperDB
                  </span>
                </routerDependencies.Link>
              </>
            }
            center={
              <SearchBar
                showFilterToggle={isBrowsePage}
                isFilterPanelOpen={isOpen}
                onToggleFilters={isBrowsePage ? toggle : undefined}
              />
            }
            right={
              isWallpaperDetailsPage ? (
                <>
                  <div id="wallpaper-details-header-actions" />
                  <Button variant="ghost" size="sm" onClick={handleClose} aria-label="Close">
                    <X className="h-4 w-4" />
                  </Button>
                </>
              ) : (
                <userMenuDependencies.UserMenu />
              )
            }
          />
        </header>
        {/* Sidebar and content in flex row */}
        <div className="flex flex-1">
          <AppSidebar />
          <SidebarInset>
            <main className={isWallpaperDetailsPage ? '' : 'pb-8'}>
              <Outlet />
            </main>
          </SidebarInset>
        </div>
        <routerDevtoolsDependencies.TanStackRouterDevtools position="bottom-right" />
      </SidebarProvider>
    </div>
  );
}
