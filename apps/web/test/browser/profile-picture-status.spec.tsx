import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import type {} from '@vitest/browser-playwright';
import { ProfilePictureSettings } from '../../src/components/profile/profile-picture-settings';
import { profileQueryKey } from '../../src/features/profile-management/adapters/query';
import { PictureSaveError } from '../../src/features/picture-editor';
import { openPicture } from '../../src/features/picture-editor/adapters/browser';
import { pictureStorage } from '../../src/features/picture-editor/adapters/storage';
import { userApi, type Profile } from '../../src/lib/api/user';
import '../../src/index.css';
import { picturePolicy } from '../fixtures/picture-policy';
import { uiCompositionTests } from '../helpers/tags';

vi.mock(import('../../src/features/picture-editor/adapters/browser'), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, openPicture: vi.fn(original.openPicture) };
});

const profile: Profile = {
  id: 'picture-editor-owner',
  handle: 'ada',
  displayName: 'Ada Lovelace',
  biographyMarkdown: '',
  pictureAssetId: null,
  pictureImportStatus: 'complete',
  version: 1,
  pictureUploadLimits: { maxBytes: 5242880, maxPixels: 16000000, maxDecodedBytes: 536870912 },
  createdAt: '2026-07-12T12:00:00.000Z',
  updatedAt: '2026-07-12T12:00:00.000Z',
};
const clients: QueryClient[] = [];
const pngBlobs = new Map<string, Blob>();

beforeEach(() => {
  vi.mocked(openPicture).mockReset();
  vi.spyOn(pictureStorage, 'policy').mockResolvedValue(picturePolicy);
  vi.spyOn(pictureStorage, 'asset').mockResolvedValue({ assetId: 'saved', sourceSetRevision: '1' });
});
afterEach(async () => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.restoreAllMocks();
  await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  await page.viewport(1280, 800);
});

function png(width = 800, height = 400) {
  const key = `${width}x${height}`;
  let blob = pngBlobs.get(key);
  if (!blob) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing fixture canvas');
    context.fillStyle = 'red';
    context.fillRect(0, 0, width / 2, height);
    context.fillStyle = 'blue';
    context.fillRect(width / 2, 0, width / 2, height);
    // Synchronous encoding avoids Chromium's CanvasAsyncBlobCreator idle-task fallback timeouts under load.
    const dataUrl = canvas.toDataURL('image/png');
    const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    blob = new Blob([bytes], { type: 'image/png' });
    pngBlobs.set(key, blob);
  }
  return new File([blob], 'picture.png', { type: 'image/png' });
}

async function openMockedCrop(process: () => Promise<Blob>) {
  const file = png();
  vi.mocked(openPicture).mockResolvedValueOnce({
    ok: true,
    source: {
      width: 800,
      height: 400,
      preview: file,
      process,
      dispose: () => undefined,
    },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryDefaults(profileQueryKey(profile.id), {
    queryFn: () => userApi.ensureProfile({ tokenProvider: async () => null }),
  });
  client.setQueryData(profileQueryKey(profile.id), profile);
  render(
    <QueryClientProvider client={client}>
      <ProfilePictureSettings profile={profile} tokenProvider={async () => null} />
    </QueryClientProvider>
  );
  await userEvent.click(page.getByRole('button', { name: 'Edit profile picture', exact: true }));
  const picker = page.getByLabelText('Choose picture', { exact: true });
  await expect.element(picker).toBeEnabled();
  await userEvent.upload(picker, file);
  await expect.element(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
}

it.each([1280, 360])(
  'keeps processing status spacing, reduced motion, and cancellation readable at %s pixels',
  uiCompositionTests,
  async (width) => {
    await page.viewport(width, 800);
    let finishProcessing!: (picture: Blob) => void;
    const upload = vi.spyOn(pictureStorage, 'save');
    await openMockedCrop(
      () =>
        new Promise((resolve) => {
          finishProcessing = resolve;
        })
    );
    const dialog = screen.getByRole('dialog');
    const idleHeight = dialog.getBoundingClientRect().height;
    await userEvent.click(page.getByRole('button', { name: 'Apply', exact: true }));
    const feedback = screen.getByRole('group', { name: 'Picture feedback' });
    const status = within(feedback).getByRole('status');
    const spinner = required(required(status.parentElement).querySelector('svg'));
    const actions = screen.getByRole('group', { name: 'Picture actions' });
    expect(actions.getBoundingClientRect().top - feedback.getBoundingClientRect().bottom).toBe(16);
    expect(getComputedStyle(spinner).animationName).toBe('spin');
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await expect.poll(() => getComputedStyle(spinner).animationName).toBe('none');
    expect(status.textContent).toBe('Processing picture…');
    await userEvent.click(
      page.getByRole('button', { name: 'Cancel picture processing', exact: true })
    );
    expect(screen.queryByRole('group', { name: 'Picture feedback' })).toBeNull();
    expect(dialog.getBoundingClientRect().height).toBe(idleHeight);
    finishProcessing(new Blob(['late']));
    await expect.element(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
    expect(upload).not.toHaveBeenCalled();
  }
);

it.each([1280, 360])(
  'keeps saving status spacing and upload retry readable at %s pixels',
  uiCompositionTests,
  async (width) => {
    await page.viewport(width, 800);
    let finishProcessing!: (picture: Blob) => void;
    let failUpload!: (cause: Error) => void;
    const upload = vi
      .spyOn(pictureStorage, 'save')
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failUpload = reject;
          })
      )
      .mockResolvedValueOnce({ ...profile, version: 2, pictureAssetId: 'saved' });
    await openMockedCrop(
      () =>
        new Promise((resolve) => {
          finishProcessing = resolve;
        })
    );
    const actions = screen.getByRole('group', { name: 'Picture actions' });
    await userEvent.click(page.getByRole('button', { name: 'Apply', exact: true }));
    finishProcessing(new Blob(['processed']));
    await expect
      .element(page.getByRole('group', { name: 'Picture feedback' }).getByRole('status'))
      .toHaveTextContent('Saving picture…');
    expect(
      within(screen.getByRole('group', { name: 'Picture feedback' })).getAllByRole('status')
    ).toHaveLength(1);
    const savingFeedback = screen.getByRole('group', { name: 'Picture feedback' });
    expect(
      actions.getBoundingClientRect().top - savingFeedback.getBoundingClientRect().bottom
    ).toBe(16);
    failUpload(
      new Error(
        'The picture could not be uploaded. Your crop is retained. Retry when the connection is available.'
      )
    );
    await expect.element(page.getByRole('alert')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
    const errorFeedback = screen.getByRole('group', { name: 'Picture feedback' });
    expect(actions.getBoundingClientRect().top - errorFeedback.getBoundingClientRect().bottom).toBe(
      16
    );
    await userEvent.click(page.getByRole('button', { name: 'Retry', exact: true }));
    finishProcessing(new Blob(['retry']));
    await expect.poll(() => upload.mock.calls.length).toBe(2);
    await expect
      .element(page.getByRole('dialog', { name: 'Profile picture', exact: true }))
      .not.toBeInTheDocument();
  }
);

it.each([1280, 360])(
  'keeps conflict refresh recovery readable at %s pixels',
  uiCompositionTests,
  async (width) => {
    await page.viewport(width, 800);
    const upload = vi
      .spyOn(pictureStorage, 'save')
      .mockRejectedValueOnce(new PictureSaveError('conflict', 'Conflict'));
    vi.spyOn(userApi, 'ensureProfile')
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ ...profile, version: 7, pictureAssetId: 'latest' });
    await openMockedCrop(async () => new Blob(['processed']));
    const dialog = screen.getByRole('dialog');
    const actions = screen.getByRole('group', { name: 'Picture actions' });
    await userEvent.click(page.getByRole('button', { name: 'Apply', exact: true }));
    await expect
      .element(page.getByRole('button', { name: 'Retry Profile refresh', exact: true }))
      .toBeEnabled();
    expect(screen.getByRole('alert').textContent).toContain('Unable to refresh');
    await userEvent.click(page.getByRole('button', { name: 'Retry Profile refresh', exact: true }));
    await expect
      .element(page.getByRole('group', { name: 'Latest saved picture', exact: true }))
      .toBeVisible();
    expect(upload).toHaveBeenCalledTimes(1);
    const review = screen.getByRole('group', { name: 'Picture feedback' });
    expect(actions.getBoundingClientRect().top - review.getBoundingClientRect().bottom).toBe(16);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    actions.scrollIntoView();
    expect(actions.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().bottom
    );
    await userEvent.click(page.getByRole('button', { name: 'Back', exact: true }));
    await expect
      .element(page.getByRole('group', { name: 'Picture source', exact: true }))
      .toBeVisible();
    expect(screen.getByRole('group', { name: 'Latest saved picture' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  }
);

function required<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) throw new Error('Expected a required test value');
  return value;
}
