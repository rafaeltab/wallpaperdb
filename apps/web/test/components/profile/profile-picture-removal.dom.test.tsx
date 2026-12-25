import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfilePictureSettings } from '@/components/profile/profile-picture-settings';
import { profileQueryKey } from '@/components/profile-bootstrap';
import { PictureSaveError } from '@/features/picture-editor';
import { openPictureSource } from '@/features/picture-editor/adapters/browser';
import { pictureStorage } from '@/features/picture-editor/adapters/storage';
import { type Profile, UserApiError, userApi } from '@/lib/api/user';
import { picturePolicy } from '../../fixtures/picture-policy';
import { componentTests } from '../../helpers/tags';

vi.mock('@/features/picture-editor/adapters/browser', () => ({ openPictureSource: vi.fn() }));
vi.mock('@/features/picture-editor/adapters/storage', () => ({
  pictureStorage: { policy: vi.fn(), asset: vi.fn(), save: vi.fn() },
}));
vi.mock('@/lib/api/user', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/user')>();
  return {
    ...original,
    userApi: { ...original.userApi, ensureProfile: vi.fn(), removePicture: vi.fn() },
  };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const profile: Profile = {
  id: 'user_123',
  handle: 'ada',
  displayName: 'Ada Lovelace',
  biographyMarkdown: '',
  pictureAssetId: 'asset_saved',
  pictureImportStatus: 'complete',
  version: 2,
  pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
  createdAt: '2026-07-12T12:00:00.000Z',
  updatedAt: '2026-07-12T12:00:00.000Z',
};

function CurrentSettings() {
  const { data } = useQuery({
    queryKey: profileQueryKey(profile.id),
    queryFn: () => userApi.ensureProfile(),
    staleTime: Number.POSITIVE_INFINITY,
  });
  return data && <ProfilePictureSettings profile={data} tokenProvider={async () => 'token'} />;
}

async function openEditor() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(profileQueryKey(profile.id), profile);
  render(
    <QueryClientProvider client={client}>
      <CurrentSettings />
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Edit profile picture' }));
  return user;
}

const versionConflict = new UserApiError('Conflict', 409, {
  type: 'https://wallpaperdb.test/problems/profile-version-conflict',
});

async function removePicture(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Reset' }));
  await user.click(screen.getByRole('button', { name: 'Use generated avatar' }));
}

describe('removing a Profile picture while Asset is unavailable', componentTests, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const unavailable = new PictureSaveError('unavailable', 'Asset is down');
    vi.mocked(pictureStorage.policy).mockRejectedValue(unavailable);
    vi.mocked(pictureStorage.asset).mockRejectedValue(unavailable);
  });

  it('shows the generated avatar once User accepts the removal', async () => {
    vi.mocked(userApi.removePicture).mockResolvedValue({
      ...profile,
      pictureAssetId: null,
      version: 3,
    });
    const user = await openEditor();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load picture rules');
    await removePicture(user);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const avatar = screen.getByRole('img', { name: "Ada Lovelace's profile picture" });
    expect(avatar).toHaveTextContent('AL');
    expect(avatar).not.toHaveAccessibleDescription();
    expect(toast.success).toHaveBeenCalledWith('Generated avatar selected');
  });

  it('can be retried after it conflicts with a newer Profile change', async () => {
    vi.mocked(userApi.removePicture)
      .mockRejectedValueOnce(versionConflict)
      .mockResolvedValueOnce({ ...profile, pictureAssetId: null, version: 8 });
    vi.mocked(userApi.ensureProfile).mockResolvedValue({ ...profile, version: 7 });
    const user = await openEditor();
    await removePicture(user);
    expect(
      await screen.findByText(
        'Your Profile changed elsewhere. Review the latest saved picture before retrying.'
      )
    ).toBeVisible();
    await removePicture(user);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(vi.mocked(userApi.removePicture).mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({ expectedVersion: 2 }),
      expect.objectContaining({ expectedVersion: 7 }),
    ]);
  });
});

describe('a removal that conflicts with a newer Profile change', componentTests, () => {
  it('lets a new picture replace the latest saved one', async () => {
    const latest = { assetId: 'asset_saved', sourceSetRevision: '8' };
    vi.clearAllMocks();
    vi.mocked(pictureStorage.policy).mockResolvedValue(picturePolicy);
    vi.mocked(pictureStorage.asset)
      .mockResolvedValueOnce({ ...latest, sourceSetRevision: '7' })
      .mockResolvedValue(latest);
    vi.mocked(pictureStorage.save).mockResolvedValue({ ...profile, version: 7 });
    vi.mocked(userApi.removePicture).mockRejectedValueOnce(versionConflict);
    vi.mocked(userApi.ensureProfile).mockResolvedValue({ ...profile, version: 7 });
    vi.mocked(openPictureSource).mockResolvedValue({
      width: 800,
      height: 400,
      preview: new Blob(['preview']),
      process: async () => new Blob(['webp'], { type: 'image/webp' }),
      dispose: () => undefined,
    });
    const user = await openEditor();
    await waitFor(() => expect(screen.getByLabelText('Choose picture')).toBeEnabled());
    await removePicture(user);
    await screen.findByText(/Review the latest saved picture/);
    await waitFor(() => expect(screen.getByLabelText('Choose picture')).toBeEnabled());
    await user.upload(
      screen.getByLabelText('Choose picture'),
      new File(['png'], 'portrait.png', { type: 'image/png' })
    );
    await user.click(await screen.findByRole('button', { name: /^(Apply|Retry)$/ }));
    await waitFor(() =>
      expect(pictureStorage.save).toHaveBeenCalledWith(expect.objectContaining({ asset: latest }))
    );
  });
});
