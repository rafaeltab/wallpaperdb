import { routerDependencies } from '#src/dependencies/router.js';
import { themeToggleDependencies } from '#src/components/theme-toggle.js';
import { browseFilterPanelContextDependencies } from '#src/components/browse-filter-panel-context.js';
import { useRouterState } from '@tanstack/react-router';
import { Image, ImagePlus } from 'lucide-react';

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '#src/components/ui/sidebar.js';

const navItems = [
  {
    title: 'Browse',
    url: '/',
    icon: Image,
  },
  {
    title: 'Upload',
    url: '/upload',
    icon: ImagePlus,
  },
];

export function AppSidebar() {
  const router = useRouterState();
  const { onBrowseLinkClick } = browseFilterPanelContextDependencies.useBrowseFilterPanel();
  const currentPath = router.location.pathname;

  return (
    <Sidebar
      variant="floating"
      collapsible="offcanvas"
      overlay
      className="top-(--header-height) h-[calc(100svh-var(--header-height))]!"
    >
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <routerDependencies.Link to="/" onClick={onBrowseLinkClick}>
                <div className="bg-primary text-primary-foreground flex aspect-square size-8 items-center justify-center rounded-lg">
                  <Image className="size-4" />
                </div>
                <div className="flex flex-col gap-0.5 leading-none">
                  <span className="font-semibold">WallpaperDB</span>
                </div>
              </routerDependencies.Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Navigation</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {navItems.map((item) => (
                <SidebarMenuItem key={item.title}>
                  <SidebarMenuButton
                    asChild
                    isActive={currentPath === item.url}
                    tooltip={item.title}
                  >
                    <routerDependencies.Link to={item.url} onClick={item.url === '/' ? onBrowseLinkClick : undefined}>
                      <item.icon />
                      <span>{item.title}</span>
                    </routerDependencies.Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <div className="flex items-center justify-between px-2">
          <span className="text-sm text-muted-foreground">Theme</span>
          <themeToggleDependencies.ThemeToggle />
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
