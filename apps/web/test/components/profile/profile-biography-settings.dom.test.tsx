import { clerkDependencies } from '#src/dependencies/clerk.js';
import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { userProfileDependencies } from '#src/lib/api/user.js';
import { gatewayDependencies } from '#src/lib/graphql/client.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { replaceDependencies } from '../../replace-dependencies.js';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { profileQueryKey } from '#src/components/profile-bootstrap.js';
import { ProfileSettingsPage } from '#src/components/profile/profile-settings-page.js';
import { UserApiError, type Profile } from '#src/lib/api/user.js';

replaceDependencies(notificationsDependencies, { toast: { success: vi.fn(), error: vi.fn() } });
replaceDependencies(clerkDependencies, { useAuth: vi.fn() });
replaceDependencies(gatewayDependencies, {
  request: vi.fn().mockResolvedValue({ getWallpaper: null }),
});
replaceDependencies(userProfileDependencies, {

    userApi: {
      ...userProfileDependencies.userApi,
      ensureProfile: vi.fn(),
      updateProfile: vi.fn(),
      picturePolicy: vi.fn(),
      removePicture: vi.fn(),
    },
  });
replaceDependencies(routerDependencies, {
  Link: ({ children }: { children: React.ReactNode }) => <a href="/profiles/@ada">{children}</a>,
});
const profile: Profile = {
  pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
  id: 'user_123',
  handle: 'ada',
  displayName: 'Ada Lovelace',
  biographyMarkdown: 'Original Biography',
  pictureAssetId: null,
  pictureImportStatus: 'complete',
  version: 1,
  biographyMaxLength: 5000,
  createdAt: '2026-07-12T12:00:00.000Z',
  updatedAt: '2026-07-12T12:00:00.000Z',
};
function renderPage(initial = profile) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(profileQueryKey(profile.id), initial);
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <ProfileSettingsPage />
      </QueryClientProvider>
    ),
  };
}

describe('Biography settings', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(gatewayDependencies.request).mockReset().mockResolvedValue({ getWallpaper: null });
    vi.mocked(clerkDependencies.useAuth, { partial: true }).mockReturnValue({
      getToken: vi.fn().mockResolvedValue('token'),
      isLoaded: true,
      isSignedIn: true,
      userId: profile.id,
    });
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockReset();
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockReset();
    vi.mocked(userProfileDependencies.userApi.removePicture).mockReset();
    vi.mocked(userProfileDependencies.userApi.picturePolicy).mockReset().mockResolvedValue({
      output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
      maxOutputBytes: 5242880,
      acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp'],
      animation: { available: false },
      encoding: { staticQuality: 85, animationQuality: 85 },
    });
  });

  it('refreshes an exhausted same-Markdown wallpaper embed when the owner deliberately refreshes Biography', async () => {
    vi.useFakeTimers();
    const initial = { ...profile, biographyMarkdown: '![Forest](wallpaper:wlpr_own)' };
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue(initial);
    renderPage(initial);
    fireEvent.click(screen.getByRole('button', { name: 'Edit biography' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const delay of [1000, 2000, 4000])
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    expect(gatewayDependencies.request).toHaveBeenCalledTimes(4);
    vi.mocked(gatewayDependencies.request).mockResolvedValue({
      getWallpaper: {
        wallpaperId: 'wlpr_own',
        profileId: profile.id,
        uploadedAt: '',
        updatedAt: '',
        variants: [
          {
            width: 800,
            height: 600,
            aspectRatio: 4 / 3,
            format: 'image/webp',
            fileSizeBytes: 100,
            createdAt: '',
            url: '/asset/own.webp',
          },
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole('img', { name: 'Forest' })).toHaveAttribute('src', '/asset/own.webp');
    expect(gatewayDependencies.request).toHaveBeenCalledTimes(5);
  });

  it('coordinates picture recovery with a Biography write and keeps the accepted Biography when recovery refresh fails', async () => {
    let finishSave: ((value: Profile) => void) | undefined;
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        })
    );
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockRejectedValue(new Error('Offline'));
    const initial = { ...profile, pictureAssetId: 'saved-picture' };
    vi.mocked(userProfileDependencies.userApi.removePicture).mockRejectedValue(new UserApiError('Conflict', 409, { type: 'https://wallpaperdb.test/problems/profile-version-conflict' }));
    const { client } = renderPage(initial);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit biography' }));
    const editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.clear(editor);
    await user.type(editor, 'Saved Biography');
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    await user.click(screen.getByRole('button', { name: 'Edit profile picture' }));
    expect(screen.getByRole('button', { name: 'Reset' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Refresh Profile' })).not.toBeInTheDocument();
    expect(editor).toBeDisabled();
    expect(userProfileDependencies.userApi.ensureProfile).not.toHaveBeenCalled();
    const updated = { ...initial, biographyMarkdown: 'Saved Biography', version: 2 };
    await act(async () => finishSave?.(updated));
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    await user.click(screen.getByRole('button', { name: 'Use generated avatar' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to refresh your saved Profile.'
    );
    expect(userProfileDependencies.userApi.removePicture).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 2 }));
    expect(screen.getByRole('button', { name: 'Retry Profile refresh' })).toBeEnabled();
    expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(updated);
    expect(editor).toHaveValue('Saved Biography');
  });

  it('preserves a wallpaper Biography draft while the server ownership projection catches up', async () => {
    const biographyMarkdown = '![New wallpaper](wallpaper:wlpr_new)';
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockRejectedValueOnce(
      new UserApiError(
        'Wallpaper is not available yet. Newly published wallpapers may take a moment; try again.',
        400,
        { type: 'https://wallpaperdb.test/problems/unavailable-wallpaper' }
      )
    );
    const updated = { ...profile, biographyMarkdown, version: 2 };
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockResolvedValueOnce(updated);
    const { client } = renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit biography' }));
    const editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.clear(editor);
    fireEvent.change(editor, { target: { value: biographyMarkdown } });
    expect(editor).toHaveValue(biographyMarkdown);
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Newly published wallpapers may take a moment; try again.'
    );
    expect(editor).toHaveValue(biographyMarkdown);
    expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(profile);
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Save biography' })).toBeEnabled(),
      { timeout: 2200 }
    );
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    await waitFor(() => expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(updated));
  });

  it('previews the draft through the shared safe renderer and shows an empty Biography state', async () => {
    renderPage({ ...profile, biographyMarkdown: '', biographyMaxLength: 6000 });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit biography' }));
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByRole('region', { name: 'Biography preview' });
    expect(within(preview).getByText('No biography yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Write' }));
    let editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.type(editor, '**Wallpaper collector**');
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(
      within(screen.getByRole('region', { name: 'Biography preview' })).getByText(
        'Wallpaper collector'
      ).tagName
    ).toBe('STRONG');
    await user.click(screen.getByRole('button', { name: 'Write' }));
    editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.clear(editor);
    await user.type(editor, '<script>alert(1)</script>');
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(
      within(screen.getByRole('region', { name: 'Biography preview' })).getByText(
        'This Biography cannot be displayed safely.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save biography' })).toBeDisabled();
    expect(userProfileDependencies.userApi.updateProfile).not.toHaveBeenCalled();
  });

  it('keeps an unchanged Biography unsavable and adopts fresh text while the editor is pristine', async () => {
    const { client } = renderPage();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit biography' }));
    expect(screen.getByRole('button', { name: 'Save biography' })).toBeDisabled();
    await act(() =>
      client.setQueryData(profileQueryKey(profile.id), {
        ...profile,
        biographyMarkdown: 'Fresh Biography',
        version: 2,
      })
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Biography Markdown' })).toHaveValue(
        'Fresh Biography'
      )
    );
    expect(screen.getByRole('button', { name: 'Save biography' })).toBeDisabled();
    expect(userProfileDependencies.userApi.updateProfile).not.toHaveBeenCalled();
  });

  it('keeps an edit based on its original version until the author deliberately refreshes after a conflict', async () => {
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockRejectedValueOnce(
      new UserApiError('Conflict', 409, {
        type: 'https://wallpaperdb.test/problems/profile-version-conflict',
      })
    );
    const remote = { ...profile, biographyMarkdown: 'Remote Biography', version: 2 };
    vi.mocked(userProfileDependencies.userApi.ensureProfile).mockResolvedValue(remote);
    const updated = { ...remote, biographyMarkdown: 'My draft', version: 3 };
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockResolvedValueOnce(updated);
    const { client } = renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit biography' }));
    const editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.clear(editor);
    await user.type(editor, 'My draft');
    await act(() => client.setQueryData(profileQueryKey(profile.id), remote));
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    await waitFor(() =>
      expect(userProfileDependencies.userApi.updateProfile).toHaveBeenCalledWith(
        expect.objectContaining({ biographyMarkdown: 'My draft', expectedVersion: 1 })
      )
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your profile changed elsewhere. Refresh profile to keep your draft and try again.'
    );
    expect(editor).toHaveValue('My draft');
    await user.click(screen.getByRole('button', { name: 'Refresh profile' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(editor).toHaveValue('My draft');
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Save biography' })).toBeEnabled(),
      { timeout: 2200 }
    );
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    await waitFor(() => expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(updated));
    expect(userProfileDependencies.userApi.updateProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({ biographyMarkdown: 'My draft', expectedVersion: 2 })
    );
  });

  it('counts Unicode characters and enforces the owner-configured Biography limit', async () => {
    const initial = { ...profile, biographyMarkdown: '', biographyMaxLength: 2 };
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockResolvedValue({
      ...initial,
      biographyMarkdown: '🙂🙂',
      version: 2,
    });
    renderPage(initial);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit biography' }));
    const editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.type(editor, '🙂🙂a');
    expect(screen.getByText('3 / 2 characters')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save biography' })).toBeDisabled();
    expect(userProfileDependencies.userApi.updateProfile).not.toHaveBeenCalled();
    await user.clear(editor);
    await user.type(editor, '🙂🙂');
    expect(screen.getByText('2 / 2 characters')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    await waitFor(() =>
      expect(userProfileDependencies.userApi.updateProfile).toHaveBeenCalledWith(
        expect.objectContaining({ biographyMarkdown: '🙂🙂' })
      )
    );
  });

  it('saves authored Markdown with the last-seen version and adopts the authoritative owner', async () => {
    const biographyMarkdown = '**Hello** 👋\n\nMy wallpaper collection.';
    const updated = { ...profile, biographyMarkdown, version: 2 };
    vi.mocked(userProfileDependencies.userApi.updateProfile).mockResolvedValue(updated);
    const { client } = renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit biography' }));
    const editor = screen.getByRole('textbox', { name: 'Biography Markdown' });
    await user.clear(editor);
    await user.type(editor, biographyMarkdown);
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Save biography' })).toBeEnabled(),
      { timeout: 2200 }
    );
    await user.click(screen.getByRole('button', { name: 'Save biography' }));
    await waitFor(() => expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(updated));
    expect(userProfileDependencies.userApi.updateProfile).toHaveBeenCalledWith({
      biographyMarkdown,
      expectedVersion: 1,
      expectedProfileId: profile.id,
      tokenProvider: expect.any(Function),
    });
    expect(editor).toHaveValue(biographyMarkdown);
    expect(notificationsDependencies.toast.success).toHaveBeenCalledWith('Biography updated');
  });
});
