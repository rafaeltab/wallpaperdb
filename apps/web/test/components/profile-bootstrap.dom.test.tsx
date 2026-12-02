import { clerkDependencies } from '#src/dependencies/clerk.js';
import { profileBootstrapDependencies } from '#src/components/profile-bootstrap.js';
import { userProfileDependencies } from '#src/lib/api/user.js';
import { replaceDependencies } from '../replace-dependencies.js';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { profileQueryKey } from '#src/components/profile-bootstrap.js';
import { ProfilePicture } from '#src/components/profile/profile-picture.js';
import type { Profile } from '#src/lib/api/user.js';

replaceDependencies(clerkDependencies, { useAuth: vi.fn() });
replaceDependencies(userProfileDependencies, {  userApi: { ensureProfile: vi.fn() } });

const profile: Profile = {
  pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
  id: 'user_123',
  handle: 'wallpaper-fan',
  displayName: 'Wallpaper Fan',
  biographyMarkdown: '',
  pictureAssetId: null,
  version: 1,
  createdAt: '2026-07-12T12:00:00.000Z',
  updatedAt: '2026-07-12T12:00:00.000Z',
};

function auth(
  overrides: Partial<Pick<ReturnType<typeof clerkDependencies.useAuth>, 'isLoaded' | 'isSignedIn' | 'userId'>> = {}
) {
  const getToken = vi.fn().mockResolvedValue('token');
  const mockedAuth = vi.mocked(clerkDependencies.useAuth, { partial: true });
  if (overrides.isLoaded === false) {
    mockedAuth.mockReturnValue({ getToken, isLoaded: false, isSignedIn: undefined, userId: undefined });
    return;
  }
  if (overrides.isSignedIn === false) {
    mockedAuth.mockReturnValue({ getToken, isLoaded: true, isSignedIn: false, userId: null });
    return;
  }
  mockedAuth.mockReturnValue({
    getToken,
    isLoaded: true,
    isSignedIn: true,
    userId: overrides.userId ?? 'user_123',
  });
}

function renderBootstrap() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <profileBootstrapDependencies.ProfileBootstrap />
      </QueryClientProvider>
    ),
  };
}

describe('ProfileBootstrap', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockReset();
    auth();
  });

  it.each([
    ['Clerk is loading', { isLoaded: false }],
    ['the session is signed out', { isSignedIn: false, userId: null }],
  ])('does not ensure a Profile while %s', async (_label, overrides) => {
    auth(overrides);
    renderBootstrap();

    await act(async () => {});
    expect(userProfileDependencies.userApi.ensureProfile).not.toHaveBeenCalled();
  });

  it('adopts an owner picture after authentication becomes ready without updating its subscriber during bootstrap render', async () => {
    auth({ isLoaded: false, isSignedIn: false, userId: null });
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue({ ...profile, pictureAssetId: 'owner_picture' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = () => (
      <QueryClientProvider client={queryClient}>
        <profileBootstrapDependencies.ProfileBootstrap />
        <ProfilePicture profile={{ id: profile.id, displayName: 'Public profile', picture: null }} />
      </QueryClientProvider>
    );
    const rendered = render(view());
    try {
      expect(screen.getByRole('img', { name: "Public profile's profile picture" })).not.toHaveAttribute('src');
      auth();
      rendered.rerender(view());
      expect(await screen.findByAltText("Wallpaper Fan's profile picture")).toHaveAttribute(
        'src',
        expect.stringContaining('/profile-pictures/owner_picture')
      );
      expect(consoleError.mock.calls.flat().join(' ')).not.toContain('Cannot update a component');
    } finally {
      rendered.unmount();
      queryClient.clear();
      consoleError.mockRestore();
    }
  });

  it.each([
    ['sign-out', { isSignedIn: false, userId: null }],
    ['owner switch', { userId: 'user_456' }],
  ])('removes the previous owner picture synchronously on %s', async (_label, overrides) => {
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValueOnce({ ...profile, pictureAssetId: 'private_owner_picture' });
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockImplementation(() => new Promise(() => {}));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = () => (
      <QueryClientProvider client={queryClient}>
        <profileBootstrapDependencies.ProfileBootstrap />
        <ProfilePicture profile={{ id: profile.id, displayName: 'Public profile', picture: null }} />
      </QueryClientProvider>
    );
    const rendered = render(view());
    try {
      expect(await screen.findByAltText("Wallpaper Fan's profile picture")).toHaveAttribute(
        'src',
        expect.stringContaining('/profile-pictures/private_owner_picture')
      );
      auth(overrides);
      rendered.rerender(view());

      expect(screen.queryByRole('img', { name: "Wallpaper Fan's profile picture" })).not.toBeInTheDocument();
      expect(screen.getByRole('img', { name: "Public profile's profile picture" })).not.toHaveAttribute('src');
    } finally {
      rendered.unmount();
      queryClient.clear();
    }
  });

  it('refreshes pending and retrying picture imports until the authoritative picture is complete', async () => {
    vi.useFakeTimers();
    vi.mocked(userProfileDependencies.userApi.ensureProfile)
      .mockResolvedValueOnce({ ...profile, pictureImportStatus: 'pending' })
      .mockResolvedValueOnce({ ...profile, pictureImportStatus: 'retrying' })
      .mockResolvedValue({
        ...profile,
        pictureImportStatus: 'complete',
        pictureAssetId: 'imported_picture',
        version: 2,
      });
    const { queryClient } = renderBootstrap();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(queryClient.getQueryData(profileQueryKey(profile.id))).toMatchObject({
      pictureImportStatus: 'pending',
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(queryClient.getQueryData(profileQueryKey(profile.id))).toMatchObject({
      pictureImportStatus: 'retrying',
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(queryClient.getQueryData(profileQueryKey(profile.id))).toMatchObject({
      pictureImportStatus: 'complete',
      pictureAssetId: 'imported_picture',
    });
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(userProfileDependencies.userApi.ensureProfile).toHaveBeenCalledTimes(3);
  });

  it('pauses import polling while a Profile command is pending so an older refresh cannot overwrite it', async () => {
    vi.useFakeTimers();
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue({
      ...profile,
      pictureImportStatus: 'pending',
    });
    const { queryClient } = renderBootstrap();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    let resolveCommand: ((value: Profile) => void) | undefined;
    const command = queryClient.getMutationCache().build(queryClient, {
      mutationKey: profileQueryKey(profile.id),
      mutationFn: () =>
        new Promise<Profile>((resolve) => {
          resolveCommand = resolve;
        }),
      onSuccess: (updated: Profile) => {
        queryClient.setQueryData(profileQueryKey(profile.id), updated);
      },
    });
    let completion: Promise<Profile>;
    await act(async () => {
      completion = command.execute(undefined);
      await vi.advanceTimersByTimeAsync(1);
    });
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(userProfileDependencies.userApi.ensureProfile).toHaveBeenCalledOnce();
    await act(async () => {
      resolveCommand?.({ ...profile, version: 2, pictureImportStatus: 'complete' });
      await completion;
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(queryClient.getQueryData(profileQueryKey(profile.id))).toMatchObject({
      version: 2,
      pictureImportStatus: 'complete',
    });
    expect(userProfileDependencies.userApi.ensureProfile).toHaveBeenCalledOnce();
  });

  it('retains the ensured Profile in the signed-in user query cache', async () => {
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue(profile);
    const { queryClient } = renderBootstrap();

    await waitFor(() => expect(userProfileDependencies.userApi.ensureProfile).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(queryClient.getQueryData(profileQueryKey('user_123'))).toEqual(profile)
    );
    expect(userProfileDependencies.userApi.ensureProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedProfileId: 'user_123',
        tokenProvider: expect.any(Function),
      })
    );
  });

  it('clears Profile cache on sign-out', async () => {
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue(profile);
    const rendered = renderBootstrap();
    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_123'))).toEqual(profile)
    );

    auth({ isSignedIn: false, userId: null });
    rendered.rerender(
      <QueryClientProvider client={rendered.queryClient}>
        <profileBootstrapDependencies.ProfileBootstrap />
      </QueryClientProvider>
    );

    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_123'))).toBeUndefined()
    );
  });

  it('isolates User changes from the previous session', async () => {
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue(profile);
    const rendered = renderBootstrap();
    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_123'))).toEqual(profile)
    );

    auth({ userId: 'user_456' });
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue({ ...profile, id: 'user_456' });
    rendered.rerender(
      <QueryClientProvider client={rendered.queryClient}>
        <profileBootstrapDependencies.ProfileBootstrap />
      </QueryClientProvider>
    );

    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_123'))).toBeUndefined()
    );
    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_456'))).toEqual({
        ...profile,
        id: 'user_456',
      })
    );
  });

  it('does not cancel the new User ensure request when the signed-in User changes', async () => {
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValueOnce(profile);
    const rendered = renderBootstrap();
    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_123'))).toEqual(profile)
    );

    let resolveEnsure: ((profile: Profile) => void) | undefined;
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockImplementationOnce(
      ({ signal } = {}) =>
        new Promise((resolve, reject) => {
          resolveEnsure = resolve;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    auth({ userId: 'user_456' });
    rendered.rerender(
      <QueryClientProvider client={rendered.queryClient}>
        <profileBootstrapDependencies.ProfileBootstrap />
      </QueryClientProvider>
    );

    await waitFor(() => expect(userProfileDependencies.userApi.ensureProfile).toHaveBeenCalledTimes(2));
    await act(async () => resolveEnsure?.({ ...profile, id: 'user_456' }));
    await waitFor(() =>
      expect(rendered.queryClient.getQueryData(profileQueryKey('user_456'))).toEqual({
        ...profile,
        id: 'user_456',
      })
    );
  });
});
