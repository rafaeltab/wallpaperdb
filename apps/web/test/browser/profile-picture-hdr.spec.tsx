import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ProfilePictureSettings } from '../../src/components/profile/profile-picture-settings';
import { openPicture } from '../../src/features/picture-editor/adapters/browser';
import { pictureStorage } from '../../src/features/picture-editor/adapters/storage';
import type { Profile } from '../../src/lib/api/user';
import '../../src/index.css';
import { picturePolicy } from '../fixtures/picture-policy';
import { uiCompositionTests } from '../helpers/tags';

const localDecodeStarted = vi.fn();
vi.mock(import('../../src/features/picture-editor/adapters/browser'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    openPicture: vi.fn((file, policy, limits, signal, onLocalDecode) =>
      original.openPicture(file, policy, limits, signal, () => {
        localDecodeStarted();
        onLocalDecode?.();
      })
    ),
  };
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
  ['../fixtures/**/*.{avif,heic,jpg,png,gif,webp}', '../../../web-e2e/fixtures/*.{png,avif}'],
  { query: '?url', import: 'default', eager: true }
);
let client: QueryClient;

beforeEach(async () => {
  localDecodeStarted.mockClear();
  vi.mocked(openPicture).mockClear();
  vi.spyOn(pictureStorage, 'policy').mockResolvedValue(picturePolicy);
  vi.spyOn(pictureStorage, 'save').mockRejectedValue(new Error('Nothing should be uploaded.'));
  await openEditor();
});

async function openEditor() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProfilePictureSettings profile={profile} tokenProvider={async () => null} />
    </QueryClientProvider>
  );
  await userEvent.click(page.getByRole('button', { name: 'Edit profile picture', exact: true }));
  await expect.element(page.getByLabelText('Choose picture', { exact: true })).toBeEnabled();
}
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

async function drop(path: string, change: (bytes: Uint8Array) => void = () => undefined) {
  const response = await fetch(fixtures[path] ?? path);
  expect(response.ok).toBe(true);
  const transfer = new DataTransfer();
  const name = path.slice(path.lastIndexOf('/') + 1);
  const bytes = new Uint8Array(await response.arrayBuffer());
  change(bytes);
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
  { file: 'profile-hdr/animated-hlg.avif', message: 'This kind of HDR picture is not supported' },
  { file: 'profile-pq.png', message: 'This kind of HDR picture is not supported' },
  { file: 'profile-hdr/still.heic', message: 'HEIC pictures are not supported' },
])('explains the refusal of $file', uiCompositionTests, async ({ file, message }) => {
  await drop(`../fixtures/${file}`);
  await expect.poll(alertText).toContain(message);
  await expect.element(page.getByText('Drop an image here', { exact: true })).toBeVisible();
  expect(localDecodeStarted).not.toHaveBeenCalled();
  expect(await vi.mocked(openPicture).mock.results[0]?.value).toEqual({
    ok: false,
    refusal: expect.stringContaining(message),
  });
  expect(pictureStorage.save).not.toHaveBeenCalled();
});

it(
  'keeps an open edit when an unsupported picture is dropped on it',
  uiCompositionTests,
  async () => {
    await drop('../../../web-e2e/fixtures/profile-small.png');
    await expect.element(selected()).toBeVisible();
    const zoom = screen.getByRole<HTMLInputElement>('slider', { name: 'Zoom' });
    zoom.focus();
    await userEvent.keyboard('{ArrowRight}');
    const edit = { zoom: zoom.value, preview: selected().element().getAttribute('src') };
    await drop('../fixtures/profile-hdr/animated-hlg.avif');
    await expect.poll(alertText).toContain('This kind of HDR picture is not supported');
    expect(zoom.isConnected).toBe(true);
    expect({ zoom: zoom.value, preview: selected().element().getAttribute('src') }).toEqual(edit);
    await expect.element(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
    expect(pictureStorage.save).not.toHaveBeenCalled();
  }
);

it('scrolls to the refusal when the open edit fills the dialog', uiCompositionTests, async () => {
  await page.viewport(1280, 720);
  await drop('../../../web-e2e/fixtures/profile-small.png');
  await expect.element(selected()).toBeVisible();
  await drop('../fixtures/profile-hdr/animated-hlg.avif');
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

const pq = '../../../web-e2e/fixtures/profile-pq.avif';

it.each([pq, '../../../web-e2e/fixtures/profile-hlg-turned.avif'])(
  'frames %s as it is displayed and saves the original with that frame',
  uiCompositionTests,
  async (file) => {
    await drop(file);
    await expect.element(selected()).toBeVisible();
    const image = screen.getByRole<HTMLImageElement>('img', { name: 'Selected avatar' });
    await image.decode();
    expect([image.naturalWidth, image.naturalHeight]).toEqual([600, 400]);
    const context = new OffscreenCanvas(600, 400).getContext('2d');
    context?.drawImage(image, 0, 0);
    const strongest = (x: number, y: number) => {
      const [red, green, blue] = context?.getImageData(x, y, 1, 1).data ?? [];
      if (Math.max(red, green, blue) - Math.min(red, green, blue) < 20) return 'gray';
      return red > green && red > blue ? 'red' : green > blue ? 'green' : 'blue';
    };
    expect([
      strongest(150, 100),
      strongest(450, 100),
      strongest(150, 300),
      strongest(450, 300),
    ]).toEqual(['red', 'green', 'blue', 'gray']);
    const notice = page.getByText(/^This is an HDR picture\. Its brightness can look different/);
    await expect.element(notice).toBeInViewport({ ratio: 1 });
    await userEvent.click(page.getByRole('button', { name: 'Apply', exact: true }));
    await expect.poll(() => vi.mocked(pictureStorage.save).mock.calls.length).toBe(1);
    const [command] = vi.mocked(pictureStorage.save).mock.calls[0];
    expect(command.region).toEqual({ x: 1 / 6, y: 0, width: 2 / 3, height: 1 });
    const original = await (await fetch(fixtures[file])).arrayBuffer();
    expect(new Uint8Array(await command.picture.arrayBuffer())).toEqual(new Uint8Array(original));
    expect(localDecodeStarted).not.toHaveBeenCalled();
    const opened = await vi.mocked(openPicture).mock.results[0]?.value;
    expect(opened?.ok).toBe(true);
    if (opened?.ok) {
      expect('original' in opened.source).toBe(true);
      expect('process' in opened.source).toBe(false);
    }
    await expect.poll(alertText).toContain('Nothing should be uploaded.');
    await expect.element(selected()).toBeVisible();
  }
);

it.each([
  { file: 'profile-hdr/android-iso.jpg', turned: false },
  { file: 'profile-hdr/android-xmp.jpg', turned: false },
  { file: 'profile-jpeg-colors/apple_gainmap_old.jpg', turned: true },
  { file: 'profile-jpeg-colors/apple_gainmap_new.jpg', turned: false },
])(
  'frames the HDR photo $file upright and saves the original with that frame',
  uiCompositionTests,
  async ({ file, turned }) => {
    let chosen: Uint8Array | undefined;
    await drop(`../fixtures/${file}`, (bytes) => {
      // The photo's EXIF orientation: a quarter turn clockwise.
      const field = [1, 18, 0, 3, 0, 0, 0, 1, 0];
      if (turned)
        bytes[bytes.findIndex((_, i) => field.every((v, n) => bytes[i + n] === v)) + 9] = 6;
      chosen = bytes;
    });
    await expect.element(selected()).toBeVisible();
    const image = screen.getByRole<HTMLImageElement>('img', { name: 'Selected avatar' });
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (turned) expect([width, height]).toEqual([512, 384]);
    await expect.element(page.getByText(/^This is an HDR picture\./)).toBeInViewport({ ratio: 1 });
    await userEvent.click(page.getByRole('button', { name: 'Apply', exact: true }));
    await expect.poll(() => vi.mocked(pictureStorage.save).mock.calls.length).toBe(1);
    const [command] = vi.mocked(pictureStorage.save).mock.calls[0];
    const size = Math.min(width, height);
    expect(command.region).toEqual({
      x: (width - size) / 2 / width,
      y: (height - size) / 2 / height,
      width: size / width,
      height: size / height,
    });
    expect(new Uint8Array(await command.picture.arrayBuffer())).toEqual(chosen);
    expect(localDecodeStarted).not.toHaveBeenCalled();
    const opened = await vi.mocked(openPicture).mock.results[0]?.value;
    expect(opened?.ok).toBe(true);
    if (opened?.ok) {
      expect('original' in opened.source).toBe(true);
      expect('process' in opened.source).toBe(false);
    }
  }
);

it(
  'keeps the edit when a photo says it has a gain map but has none',
  uiCompositionTests,
  async () => {
    await drop('../../../web-e2e/fixtures/profile-small.png');
    await expect.element(selected()).toBeVisible();
    const preview = selected().element().getAttribute('src');
    await drop('../fixtures/profile-hdr/android-xmp.jpg', (bytes) => {
      // The second picture starts with the last start marker.
      let last = bytes.length - 2;
      while (bytes[last] !== 255 || bytes[last + 1] !== 216) last -= 1;
      bytes.fill(0, last);
    });
    await expect.poll(alertText).toContain('Unable to tell whether this picture is HDR');
    expect(selected().element().getAttribute('src')).toBe(preview);
    expect(localDecodeStarted).toHaveBeenCalledTimes(1);
    expect(await vi.mocked(openPicture).mock.results[1]?.value).toEqual({
      ok: false,
      refusal: expect.stringContaining('Unable to tell whether this picture is HDR'),
    });
  }
);

it('keeps the edit when the browser cannot decode a preview', uiCompositionTests, async () => {
  await drop('../../../web-e2e/fixtures/profile-small.png');
  await expect.element(selected()).toBeVisible();
  const preview = selected().element().getAttribute('src');
  // The coded picture is the last part of the file.
  await drop(pq, (bytes) => bytes.fill(255, bytes.length - 200));
  await expect.poll(alertText).toContain('cannot show a preview of this HDR picture');
  expect(selected().element().getAttribute('src')).toBe(preview);
  await expect.element(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
});

it('refuses more pixels than Asset can crop', uiCompositionTests, async () => {
  const view = new TextEncoder().encode('ispe');
  await drop(pq, (bytes) => {
    const at = bytes.findIndex((_, index) => view.every((byte, n) => bytes[index + n] === byte));
    // 65536 pixels wide instead of 600.
    bytes.set([0, 1, 0, 0], at + 8);
  });
  await expect.poll(alertText).toContain('more than 16 million pixels');
  expect(selected().query()).toBeNull();
});

const animatedPq = '../fixtures/profile-hdr/animated-pq.avif';

it('frames an animated PQ picture and saves the original', uiCompositionTests, async () => {
  await drop(animatedPq);
  await expect.element(selected()).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Apply', exact: true }));
  await expect.poll(() => vi.mocked(pictureStorage.save).mock.calls.length).toBe(1);
  const [command] = vi.mocked(pictureStorage.save).mock.calls[0];
  const original = await (await fetch(fixtures[animatedPq])).arrayBuffer();
  expect(new Uint8Array(await command.picture.arrayBuffer())).toEqual(new Uint8Array(original));
  expect(command.region).toBeDefined();
});

it.each([
  { name: 'frames', animation: { maxFrames: 2, maxPixels: 50000000 } },
  { name: 'pixels over all frames', animation: { maxFrames: 10000, maxPixels: 100 } },
])(
  'refuses an animation with more $name than Asset processes and keeps the edit',
  uiCompositionTests,
  async ({ animation }) => {
    cleanup();
    vi.mocked(pictureStorage.policy).mockResolvedValue({
      ...picturePolicy,
      temporaryInput: { ...picturePolicy.temporaryInput, animation },
    });
    await openEditor();
    await drop('../../../web-e2e/fixtures/profile-small.png');
    await expect.element(selected()).toBeVisible();
    const preview = selected().element().getAttribute('src');
    await drop(animatedPq);
    await expect.poll(alertText).toContain('animation is too long or too large: 3 frames');
    expect(selected().element().getAttribute('src')).toBe(preview);
  }
);
