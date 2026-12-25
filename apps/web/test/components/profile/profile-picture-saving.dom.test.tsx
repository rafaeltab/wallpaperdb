import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfilePictureSettings } from '@/components/profile/profile-picture-settings';
import { profileQueryKey } from '@/components/profile-bootstrap';
import { PictureSaveError } from '@/features/picture-editor';
import { openPictureSource } from '@/features/picture-editor/adapters/browser';
import { pictureStorage } from '@/features/picture-editor/adapters/storage';
import type { Profile } from '@/lib/api/user';
import { picturePolicy } from '../../fixtures/picture-policy';
import { componentTests } from '../../helpers/tags';

vi.mock('@/features/picture-editor/adapters/browser', () => ({ openPictureSource: vi.fn() }));
vi.mock('@/features/picture-editor/adapters/storage', () => ({
  pictureStorage: { policy: vi.fn(), asset: vi.fn(), save: vi.fn() },
}));
// jsdom cannot read the bytes of a file.
vi.mock('@/features/picture-editor/adapters/recognition', () => ({
  recognizePicture: async () => ({ kind: 'sdr' }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const processPicture = vi.fn();
const profile: Profile = {
  id: 'user_123',
  handle: 'ada',
  displayName: 'Ada Lovelace',
  biographyMarkdown: '',
  pictureAssetId: null,
  pictureImportStatus: 'complete',
  version: 1,
  pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
  createdAt: '2026-07-12T12:00:00.000Z',
  updatedAt: '2026-07-12T12:00:00.000Z',
};

/** Opens the editor on `initial` and selects a picture. */
async function editPicture(
  initial = profile,
  file = new File(['png'], 'portrait.png', { type: 'image/png' })
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(profileQueryKey(initial.id), initial);
  render(
    <QueryClientProvider client={client}>
      <ProfilePictureSettings profile={initial} tokenProvider={async () => 'token'} />
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Edit profile picture' }));
  await waitFor(() => expect(screen.getByLabelText('Choose picture')).toBeEnabled());
  await user.upload(screen.getByLabelText('Choose picture'), file);
  return { user, client };
}

describe('saving an edited Profile picture', componentTests, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(pictureStorage.policy).mockReset().mockResolvedValue(picturePolicy);
    vi.mocked(pictureStorage.asset).mockReset();
    vi.mocked(pictureStorage.save).mockReset();
    processPicture.mockReset().mockResolvedValue(new Blob(['webp'], { type: 'image/webp' }));
    vi.mocked(openPictureSource)
      .mockReset()
      .mockResolvedValue({
        width: 800,
        height: 400,
        preview: new Blob(['preview']),
        process: processPicture,
        dispose: () => undefined,
      });
  });

  it('edits a large local source and uploads only canonical bytes with its captured Profile version', async () => {
    const updated = { ...profile, pictureAssetId: 'saved-picture', version: 3 };
    vi.mocked(pictureStorage.save).mockResolvedValue(updated);
    const original = new File([new Uint8Array(6000000)], 'large.png', { type: 'image/png' });
    const { user, client } = await editPicture(profile, original);
    await screen.findByRole('slider', { name: 'Zoom' });
    await act(() => client.setQueryData(profileQueryKey(profile.id), { ...profile, version: 2 }));
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(updated));
    const command = vi.mocked(pictureStorage.save).mock.calls[0][0];
    expect(command).toMatchObject({ expectedVersion: 1, asset: null, profile: { id: profile.id } });
    expect(command.picture).not.toBe(original);
    expect(command.picture.size).toBe('webp'.length);
    expect(command.picture.type).toBe('image/webp');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('cancels a save, keeps the edit and leaves the saved Profile alone', async () => {
    vi.mocked(pictureStorage.save).mockImplementation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );
    const { user, client } = await editPicture();
    await user.click(await screen.findByRole('button', { name: 'Apply' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel saving picture' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled());
    expect(screen.getByRole('img', { name: 'Selected avatar' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(client.getQueryData(profileQueryKey(profile.id))).toEqual(profile);
  });

  it('offers no cancellation once the picture may already be saved', async () => {
    let finish: ((value: Profile) => void) | undefined;
    vi.mocked(pictureStorage.save).mockImplementation(({ onCommit }) => {
      onCommit();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const { user } = await editPicture();
    await user.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Saving picture…', { selector: 'output' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cancel saving picture' })).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => finish?.({ ...profile, version: 2, pictureAssetId: 'asset_new' }));
    expect(toast.success).toHaveBeenCalledWith('Profile picture saved');
  });

  it('replaces the saved Asset at the revision it read when the editor opened', async () => {
    const asset = { assetId: 'asset_saved', sourceSetRevision: '7' };
    vi.mocked(pictureStorage.asset).mockResolvedValue(asset);
    vi.mocked(pictureStorage.save).mockResolvedValue(profile);
    const { user } = await editPicture({ ...profile, pictureAssetId: 'asset_saved' });
    await user.click(await screen.findByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(pictureStorage.save).toHaveBeenCalledWith(expect.objectContaining({ asset }))
    );
  });

  it('attaches a new Asset for a picture that is still in the old storage', async () => {
    vi.mocked(pictureStorage.save).mockResolvedValue(profile);
    const { user } = await editPicture({ ...profile, pictureAssetId: 'pic_old' });
    await user.click(await screen.findByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(pictureStorage.save).toHaveBeenCalledWith(expect.objectContaining({ asset: null }))
    );
    expect(pictureStorage.asset).not.toHaveBeenCalled();
  });

  it('reads the rules again when Asset rejects the picture, and applies them on Retry', async () => {
    vi.mocked(pictureStorage.save)
      .mockRejectedValueOnce(new PictureSaveError('rejected', 'Rules changed.'))
      .mockResolvedValueOnce(profile);
    const { user } = await editPicture();
    const smaller = { ...picturePolicy, maxOutputBytes: 1000 };
    vi.mocked(pictureStorage.policy).mockResolvedValue(smaller);
    await user.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Rules changed.')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(processPicture).toHaveBeenCalledTimes(2));
    expect(processPicture.mock.calls[0][1]).toEqual(picturePolicy);
    expect(processPicture.mock.calls[1][1]).toEqual(smaller);
  });

  it('finds the current picture on Retry when another tab removed the known one', async () => {
    vi.mocked(pictureStorage.asset).mockRejectedValue(new PictureSaveError('missing', 'Gone'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(profileQueryKey(profile.id), { ...profile, pictureAssetId: 'asset_gone' });
    function CurrentSettings() {
      const { data } = useQuery({
        queryKey: profileQueryKey(profile.id),
        queryFn: async () => ({ ...profile, version: 3 }),
        staleTime: Number.POSITIVE_INFINITY,
      });
      return data && <ProfilePictureSettings profile={data} tokenProvider={async () => 'token'} />;
    }
    render(
      <QueryClientProvider client={client}>
        <CurrentSettings />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit profile picture' }));
    await user.click(await screen.findByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.getByLabelText('Choose picture')).toBeEnabled());
  });
});
