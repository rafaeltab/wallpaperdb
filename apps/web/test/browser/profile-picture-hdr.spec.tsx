import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ProfilePictureSettings } from '../../src/components/profile/profile-picture-settings';
import { openPictureSource } from '../../src/features/picture-editor/adapters/browser';
import { pictureStorage } from '../../src/features/picture-editor/adapters/storage';
import type { Profile } from '../../src/lib/api/user';
import '../../src/index.css';
import { picturePolicy } from '../fixtures/picture-policy';
import { uiCompositionTests } from '../helpers/tags';

vi.mock(import('../../src/features/picture-editor/adapters/browser'), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, openPictureSource: vi.fn(original.openPictureSource) };
});

const profile: Profile = {
  id: 'picture-hdr-owner',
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
const fixtures = import.meta.glob<string>(
  ['../fixtures/**/*.{avif,heic,jpg,png,gif,webp}', '../../../web-e2e/fixtures/*.png'],
  { query: '?url', import: 'default', eager: true }
);
let client: QueryClient;

beforeEach(async () => {
  vi.mocked(openPictureSource).mockClear();
  vi.spyOn(pictureStorage, 'policy').mockResolvedValue(picturePolicy);
  vi.spyOn(pictureStorage, 'save').mockRejectedValue(new Error('Nothing should be uploaded.'));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProfilePictureSettings profile={profile} tokenProvider={async () => null} />
    </QueryClientProvider>
  );
  await userEvent.click(page.getByRole('button', { name: 'Edit profile picture', exact: true }));
  await expect.element(page.getByLabelText('Choose picture', { exact: true })).toBeEnabled();
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

async function drop(path: string) {
  const response = await fetch(fixtures[path] ?? path);
  expect(response.ok).toBe(true);
  const transfer = new DataTransfer();
  const name = path.slice(path.lastIndexOf('/') + 1);
  const bytes = await response.blob();
  const type = `image/${name.slice(name.lastIndexOf('.') + 1).replace('jpg', 'jpeg')}`;
  transfer.items.add(new File([bytes], name, { type }));
  screen
    .getByRole('dialog', { name: 'Profile picture' })
    .dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
    );
}

const selected = () => page.getByRole('img', { name: 'Selected avatar' });
const alertText = () => screen.queryByRole('alert')?.textContent;

it.each([
  { file: 'profile-hdr/pq.avif', message: 'This is an HDR picture' },
  { file: 'profile-jpeg-colors/apple_gainmap_old.jpg', message: 'This is an HDR picture' },
  { file: 'profile-pq.png', message: 'This kind of HDR picture is not supported' },
  { file: 'profile-hdr/still.heic', message: 'HEIC pictures are not supported' },
])('explains the refusal of $file', uiCompositionTests, async ({ file, message }) => {
  await drop(`../fixtures/${file}`);
  await expect.poll(alertText).toContain(message);
  await expect.element(page.getByText('Drop an image here', { exact: true })).toBeVisible();
  expect(openPictureSource).not.toHaveBeenCalled();
  expect(pictureStorage.save).not.toHaveBeenCalled();
});

it('keeps an open edit when an HDR picture is dropped on it', uiCompositionTests, async () => {
  await drop('../../../web-e2e/fixtures/profile-small.png');
  await expect.element(selected()).toBeVisible();
  const zoom = screen.getByRole<HTMLInputElement>('slider', { name: 'Zoom' });
  zoom.focus();
  await userEvent.keyboard('{ArrowRight}');
  const edit = { zoom: zoom.value, preview: selected().element().getAttribute('src') };
  await drop('../fixtures/profile-hdr/pq.avif');
  await expect.poll(alertText).toContain('This is an HDR picture');
  expect(zoom.isConnected).toBe(true);
  expect({ zoom: zoom.value, preview: selected().element().getAttribute('src') }).toEqual(edit);
  await expect.element(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  expect(pictureStorage.save).not.toHaveBeenCalled();
});

it('scrolls to the refusal when the open edit fills the dialog', uiCompositionTests, async () => {
  await page.viewport(1280, 720);
  await drop('../../../web-e2e/fixtures/profile-small.png');
  await expect.element(selected()).toBeVisible();
  await drop('../fixtures/profile-hdr/pq.avif');
  await expect.element(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
});

it.each([
  '../fixtures/profile-jpeg-colors/profile-sdr.jpg',
  '../../../web-e2e/fixtures/profile-transparent-p3.png',
  '../fixtures/profile-canonical.webp',
  '../fixtures/profile-looping.gif',
])('still opens the SDR picture %s', uiCompositionTests, async (file) => {
  await drop(file);
  await expect.element(selected()).toBeVisible();
  expect(alertText()).toBeUndefined();
});

it('converts a wide-gamut PNG color code to sRGB', uiCompositionTests, async () => {
  // Display P3 (200, 100, 100), which is about (216, 93, 97) in sRGB.
  await drop('../fixtures/profile-cicp-p3.png');
  await expect.element(selected()).toBeVisible();
  const image = screen.getByRole<HTMLImageElement>('img', { name: 'Selected avatar' });
  await image.decode();
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext('2d');
  context?.drawImage(image, 0, 0);
  const [red, green] = context?.getImageData(0, 0, 1, 1).data ?? [];
  expect(red).toBeGreaterThan(210);
  expect(green).toBeLessThan(97);
});
