import { clerkDependencies } from '#src/dependencies/clerk.js';
import { useWallpaperInfiniteQueryDependencies } from '#src/hooks/useWallpaperInfiniteQuery.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { wallpaperGridDependencies } from '#src/components/WallpaperGrid.js';
import { loadMoreTriggerDependencies } from '#src/components/LoadMoreTrigger.js';
import { replaceDependencies } from '../../replace-dependencies.js';
import { GatewayAdmissionError } from '#src/features/request-admission/adapters/graphql.js';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { profileQueryKey } from '#src/components/profile-bootstrap.js';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { PublicProfilePage } from '#src/components/profile/public-profile-page.js';

replaceDependencies(clerkDependencies, { useAuth: vi.fn() });
replaceDependencies(routerDependencies, {
  Link: ({
    children,
    to,
    search,
    ...props
  }: {
    children: React.ReactNode;
    to: string;
    search?: Record<string, string>;
  }) => (
    <a
      href={to + (search && Object.keys(search).length ? `?${new URLSearchParams(search)}` : '')}
      {...props}
    >
      {children}
    </a>
  ),
});

replaceDependencies(useWallpaperInfiniteQueryDependencies, {
  useWallpaperInfiniteQuery: vi.fn(),
});

replaceDependencies(wallpaperGridDependencies, {
  WallpaperGrid: ({
    wallpapers,
    isLoading = false,
    isLoadingMore,
  }: {
    wallpapers: Array<{ wallpaperId: string }>;
    isLoading?: boolean;
    isLoadingMore: boolean;
  }) => (
    <div data-testid="profile-wallpaper-grid" data-loading={isLoading} data-loading-more={isLoadingMore}>
      {wallpapers.map((wallpaper) => (
        <span key={wallpaper.wallpaperId}>{wallpaper.wallpaperId}</span>
      ))}
    </div>
  ),
});

replaceDependencies(loadMoreTriggerDependencies, {
  LoadMoreTrigger: ({ onLoadMore, hasMore }: { onLoadMore: () => void; hasMore: boolean }) =>
    hasMore ? <button type="button" onClick={onLoadMore}>Load more wallpapers</button> : null,
});

describe('PublicProfilePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isLoaded: true, isSignedIn: false, userId: null });
    (useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery as Mock).mockReturnValue({
      data: { pages: [] },
      isLoading: false,
      isFetchingNextPage: false,
      error: null,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
    });
  });

  it('offers profile editing only to the authenticated profile owner', () => {
    const profile = {
      id: 'user_ada',
      handle: 'ada',
      displayName: 'Ada Lovelace',
      biographyMarkdown: '',
      picture: null,
      canonicalPath: '/profiles/@ada',
    };
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isLoaded: true, isSignedIn: true, userId: 'user_ada' });
    const rendered = render(<PublicProfilePage profile={profile} />);
    expect(screen.getByRole('link', { name: 'Edit profile' })).toHaveAttribute(
      'href',
      '/settings/profile'
    );
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isLoaded: true, isSignedIn: true, userId: 'user_other' });
    rendered.rerender(<PublicProfilePage profile={profile} />);
    expect(screen.queryByRole('link', { name: 'Edit profile' })).not.toBeInTheDocument();
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isLoaded: true, isSignedIn: false, userId: null });
    rendered.rerender(<PublicProfilePage profile={profile} />);
    expect(screen.queryByRole('link', { name: 'Edit profile' })).not.toBeInTheDocument();
  });

  it('renders authoritative owner Biography Markdown immediately and accepts a newer public projection', async () => {
    const profile = {
      id: 'user_ada',
      handle: 'ada',
      displayName: 'Ada Lovelace',
      biographyMarkdown: '**Projected Biography**',
      picture: null,
      canonicalPath: '/profiles/@ada',
      version: 1,
    };
    const owner = {
      ...profile,
      biographyMarkdown: '**Owner Biography**',
      pictureAssetId: null,
      version: 2,
    };
    const client = new QueryClient();
    client.setQueryData(profileQueryKey(profile.id), owner);
    const view = (version: number) => (
      <QueryClientProvider client={client}>
        <PublicProfilePage profile={{ ...profile, version }} />
      </QueryClientProvider>
    );
    const rendered = render(view(1));
    expect(screen.getByText('Owner Biography').tagName).toBe('STRONG');
    await act(() =>
      client.setQueryData(profileQueryKey(profile.id), {
        ...owner,
        biographyMarkdown: '**Saved Biography**',
        version: 3,
      })
    );
    expect(screen.getByText('Saved Biography').tagName).toBe('STRONG');
    rendered.rerender(view(4));
    expect(screen.getByText('Projected Biography').tagName).toBe('STRONG');
    await act(() =>
      client.setQueryData(profileQueryKey(profile.id), { ...owner, id: 'another_user', version: 5 })
    );
    expect(screen.queryByText('Owner Biography')).not.toBeInTheDocument();
  });

  it('shows the latest saved owner name and handle before the public projection catches up', () => {
    const profile = {
      id: 'user_ada',
      handle: 'ada',
      displayName: 'Ada',
      biographyMarkdown: '',
      picture: null,
      canonicalPath: '/profiles/@ada',
      version: 1,
    };
    const client = new QueryClient();
    client.setQueryData(profileQueryKey(profile.id), {
      ...profile,
      displayName: 'Updated Ada',
      handle: 'updated-ada',
      version: 2,
    });
    render(
      <QueryClientProvider client={client}>
        <PublicProfilePage profile={profile} />
      </QueryClientProvider>
    );
    expect(screen.getByRole('heading', { name: 'Updated Ada' })).toBeInTheDocument();
    expect(screen.getByText('@updated-ada')).toBeInTheDocument();
  });

  it('renders the public identity and default Biography with a deterministic picture fallback', () => {
    const profile = {
      id: 'user_ada',
      handle: 'ada-lovelace',
      displayName: 'Ada Lovelace',
      biographyMarkdown: '',
      picture: null,
      canonicalPath: '/profiles/@ada-lovelace',
    };

    const { rerender } = render(<PublicProfilePage profile={profile} />);
    const firstFallback = screen.getByRole('img', { name: "Ada Lovelace's profile picture" });

    expect(screen.getByRole('heading', { name: 'Ada Lovelace' })).toBeInTheDocument();
    expect(screen.getByText('@ada-lovelace')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Biography' })).not.toBeInTheDocument();
    expect(screen.getByText('No biography yet.')).toBeInTheDocument();
    expect(firstFallback).toHaveTextContent('AL');

    const fallbackStyle = firstFallback.getAttribute('style');
    rerender(<PublicProfilePage profile={profile} />);
    expect(screen.getByRole('img', { name: "Ada Lovelace's profile picture" })).toHaveAttribute(
      'style',
      fallbackStyle
    );
  });

  it('renders the Profile picture URL when one is available', () => {
    render(
      <PublicProfilePage
        profile={{
          id: 'user_grace',
          handle: 'grace-hopper',
          displayName: 'Grace Hopper',
          biographyMarkdown: 'Compiler pioneer',
          picture: { id: 'picture_1', url: 'https://asset.example/profile-picture.webp' },
          canonicalPath: '/profiles/@grace-hopper',
        }}
      />
    );

    expect(screen.getByAltText("Grace Hopper's profile picture")).toHaveAttribute(
      'src',
      'https://asset.example/profile-picture.webp'
    );
    expect(screen.getByText('Compiler pioneer')).toBeInTheDocument();
  });

  it('shows the contributor wallpapers across pages and loads the next page', () => {
    const fetchNextPage = vi.fn();
    (useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery as Mock).mockReturnValue({
      data: {
        pages: [
          { edges: [{ node: { wallpaperId: 'wlpr_profile_001' } }] },
          { edges: [{ node: { wallpaperId: 'wlpr_profile_002' } }] },
        ],
      },
      isLoading: false,
      isFetchingNextPage: false,
      error: null,
      hasNextPage: true,
      fetchNextPage,
    });

    render(
      <PublicProfilePage
        profile={{
          id: 'user_grace',
          handle: 'grace-hopper',
          displayName: 'Grace Hopper',
          biographyMarkdown: 'Compiler pioneer',
          picture: null,
          canonicalPath: '/profiles/@grace-hopper',
        }}
      />
    );

    expect(useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery).toHaveBeenCalledWith({
      filter: { profileId: 'user_grace' },
    });
    expect(screen.queryByRole('heading', { name: 'Wallpapers' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Wallpapers' })).toBeInTheDocument();
    expect(screen.getByText('wlpr_profile_001')).toBeInTheDocument();
    expect(screen.getByText('wlpr_profile_002')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more wallpapers' }));
    expect(fetchNextPage).toHaveBeenCalledOnce();
  });

  it('shows loading, empty, and initial-error states without presenting stale content', () => {
    (useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery as Mock).mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetchingNextPage: false,
      error: null,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
    });

    const profile = {
      id: 'user_states',
      handle: 'states',
      displayName: 'State Tester',
      biographyMarkdown: '',
      picture: null,
      canonicalPath: '/profiles/@states',
    };
    const { rerender } = render(<PublicProfilePage profile={profile} />);
    expect(screen.getByTestId('profile-wallpaper-grid')).toHaveAttribute('data-loading', 'true');
    expect(screen.getByTestId('profile-wallpaper-grid')).toHaveAttribute('data-loading-more', 'false');

    (useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery as Mock).mockReturnValue({
      data: { pages: [] },
      isLoading: false,
      isFetchingNextPage: false,
      error: null,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
    });
    rerender(<PublicProfilePage profile={profile} />);
    expect(screen.getByText('No wallpapers yet.')).toBeInTheDocument();

    (useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery as Mock).mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetchingNextPage: false,
      error: new Error('offline'),
      hasNextPage: false,
      fetchNextPage: vi.fn(),
    });
    rerender(<PublicProfilePage profile={profile} />);
    expect(screen.getByText('Could not load wallpapers')).toBeInTheDocument();
    expect(screen.queryByText('No wallpapers yet.')).not.toBeInTheDocument();
  });

  it('keeps loaded wallpapers visible when loading another page fails', () => {
    (useWallpaperInfiniteQueryDependencies.useWallpaperInfiniteQuery as Mock).mockReturnValue({
      data: { pages: [{ edges: [{ node: { wallpaperId: 'wlpr_loaded' } }] }] },
      isLoading: false,
      isFetchingNextPage: false,
      error: new GatewayAdmissionError(503, 1000),
      hasNextPage: true,
      fetchNextPage: vi.fn(),
    });

    render(
      <PublicProfilePage
        profile={{
          id: 'user_loaded',
          handle: 'loaded',
          displayName: 'Loaded Contributor',
          biographyMarkdown: '',
          picture: null,
          canonicalPath: '/profiles/@loaded',
        }}
      />
    );

    expect(screen.getByText('wlpr_loaded')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('busy');
    expect(screen.queryByRole('button', { name: 'Load more wallpapers' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
