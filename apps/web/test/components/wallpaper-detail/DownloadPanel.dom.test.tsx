import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadPanel } from '@/components/wallpaper-detail';
import type { DetailedAssetCapability } from '@/lib/graphql/types';
import { bits, originalOnly, qualified } from '../../fixtures/asset-capabilities';
import { componentTests } from '../../helpers/tags';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const url = 'https://asset.example/assets/asset_a';
const photo = { width: 3000, height: 2000 };
const facts = {
  readiness: 'ready',
  ...photo,
  format: 'jpg',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
};
const hdrFacts = {
  ...facts,
  format: 'avif',
  range: 'hdr',
  gamut: 'p3',
  depth: { kind: 'single', bits: 10 },
};
const hdrCapabilities = [
  qualified('AVIF', [photo], { range: 'HDR', gamut: 'P3', depth: bits(10) }),
  qualified('WEBP', [photo]),
  qualified('JPG', [photo]),
];

const metadata = vi.fn<() => Promise<Response>>();
const delivery = vi.fn<(url: string) => Promise<Response>>();
const saved: string[] = [];
const refresh = vi.fn();

const picture = (filename: string) =>
  new Response('bytes', {
    headers: { 'Content-Disposition': `inline; filename="${filename}"` },
  });
const problem = (status: number, name: string, headers = {}) =>
  new Response(JSON.stringify({ type: `https://example.com/docs/problems/${name}.md` }), {
    status,
    headers,
  });

function Panel({ capabilities }: { capabilities: DetailedAssetCapability[] }) {
  const [open, setOpen] = useState(false);
  return (
    <DownloadPanel
      asset={{ id: 'asset_a', url, capabilities }}
      open={open}
      onOpenChange={setOpen}
      refresh={refresh}
    />
  );
}

async function openPanel(capabilities = [qualified('JPG', [photo]), qualified('WEBP', [photo])]) {
  const user = userEvent.setup();
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <Panel capabilities={capabilities} />
    </QueryClientProvider>
  );
  await user.click(screen.getByRole('button', { name: 'Download' }));
  return { user, view, panel: within(await screen.findByRole('dialog', { name: 'Download' })) };
}
type Panel = Awaited<ReturnType<typeof openPanel>>['panel'];

const size = (panel: Panel, name: string | RegExp) => panel.getByRole('radio', { name });
const summary = (panel: Panel) => panel.getAllByRole('status').at(-1);
const submit = (panel: Panel) => panel.getByRole('button', { name: 'Download' });

describe('Download panel', componentTests, () => {
  beforeEach(() => {
    metadata.mockImplementation(async () => Response.json(facts));
    delivery.mockImplementation(async () => picture('asset_a.jpg'));
    vi.stubGlobal('fetch', (asked: string) =>
      asked.endsWith('/metadata') ? metadata() : delivery(asked)
    );
    vi.stubGlobal('screen', { width: 1280, height: 720 });
    vi.stubGlobal('devicePixelRatio', 1.5);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      saved.push(this.download);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    saved.length = 0;
  });

  it('downloads the unchanged original unless a size is chosen', async () => {
    const { user, panel } = await openPanel();
    await waitFor(() => expect(summary(panel)).toHaveTextContent('3000 × 2000 · JPEG · Unchanged'));
    expect(size(panel, /Original/)).toBeChecked();
    expect(panel.getByRole('combobox', { name: 'Color' })).toBeDisabled();
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toEqual(['asset_a.jpg']));
    expect(delivery).toHaveBeenCalledExactlyOnceWith(url);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows and requests the size that a preset really gives', async () => {
    const { user, panel } = await openPanel();
    await waitFor(() => expect(size(panel, '1920 × 1080')).toBeEnabled());
    await user.click(size(panel, '1920 × 1080'));
    expect(summary(panel)).toHaveTextContent('1620 × 1080 · JPEG');
    expect(summary(panel)).toHaveTextContent('This shape differs from the original.');
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toEqual(['asset_a.jpg']));
    expect(delivery.mock.calls[0][0]).toContain('?w=1920&h=1080&fit=inside&format=jpg&');
  });

  it('offers the size of this screen in pixels', async () => {
    const { user, panel } = await openPanel();
    const device = size(panel, /Current device/);
    await waitFor(() => expect(device).toBeEnabled());
    expect(device).toHaveAccessibleName('Current device 1920 × 1080');
    await user.click(device);
    expect(size(panel, '1920 × 1080')).not.toBeChecked();
    expect(summary(panel)).toHaveTextContent('1620 × 1080 · JPEG');
  });

  it('disables sizes that need enlargement, and says why', async () => {
    const { panel } = await openPanel();
    const tooLarge = await panel.findByRole('radio', { name: '3840 × 2160 Too large' });
    expect(tooLarge).toBeDisabled();
    expect(
      panel.getByText('Too large: this picture is 3000 × 2000, and it is never enlarged.')
    ).toBeInTheDocument();
  });

  it('works with the keyboard alone', async () => {
    const { user, panel } = await openPanel();
    await waitFor(() => expect(size(panel, '1920 × 1080')).toBeEnabled());
    size(panel, /Original/).focus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(size(panel, '1920 × 1080')).toBeChecked();
    await user.tab();
    expect(panel.getByRole('combobox', { name: 'Color' })).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(panel.getByRole('button', { name: 'Show more' })).toHaveFocus();
    await user.tab();
    expect(submit(panel)).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(saved).toHaveLength(1));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toHaveFocus();
  });

  it('names what a color costs, and which format made way for it', async () => {
    metadata.mockImplementation(async () => Response.json(hdrFacts));
    const { user, panel } = await openPanel(hdrCapabilities);
    await waitFor(() => expect(size(panel, '1920 × 1080')).toBeEnabled());
    await user.click(size(panel, '1920 × 1080'));
    const color = panel.getByRole('combobox', { name: 'Color' });
    const format = panel.getByRole('combobox', { name: 'Format' });
    expect(color).toHaveDisplayValue('HDR · Display P3 (original)');
    expect(format).toHaveDisplayValue('AVIF');
    expect(panel.getByRole('option', { name: 'WebP: not in this color' })).toBeDisabled();

    await user.selectOptions(color, 'SDR · sRGB');
    await user.selectOptions(format, 'JPEG');
    expect(summary(panel)).toHaveTextContent('1620 × 1080 · JPEG');
    expect(summary(panel)).toHaveTextContent('Converted to SDR');
    expect(summary(panel)).not.toHaveTextContent("isn't available");

    await user.selectOptions(color, 'HDR · Display P3 (original)');
    expect(format).toHaveDisplayValue('AVIF');
    expect(summary(panel)).toHaveTextContent(
      "JPEG isn't available with this choice. Color and format are now HDR · Display P3 (original) as AVIF."
    );
  });

  it('describes only the original after switching back to it', async () => {
    metadata.mockImplementation(async () => Response.json(hdrFacts));
    const { user, panel } = await openPanel(hdrCapabilities);
    await waitFor(() => expect(size(panel, '1920 × 1080')).toBeEnabled());
    await user.click(size(panel, '1920 × 1080'));
    const color = panel.getByRole('combobox', { name: 'Color' });
    await user.selectOptions(color, 'SDR · sRGB');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Format' }), 'JPEG');
    await user.selectOptions(color, 'HDR · Display P3 (original)');
    await user.click(size(panel, /Original/));
    expect(summary(panel)?.textContent).toBe('3000 × 2000 · AVIF · Unchanged');
  });

  it('explains sizes beyond what Asset can make', async () => {
    const { panel } = await openPanel([qualified('JPG', [photo], {}, { maxHeight: 1000 })]);
    expect(await panel.findByRole('radio', { name: '1920 × 1080 Unavailable' })).toBeDisabled();
    expect(
      panel.getByText("Unavailable: this size can't be made in this color and format.")
    ).toBeInTheDocument();
    expect(size(panel, '1080 × 1920')).toBeEnabled();
  });

  it('never reports a download beside other choices', async () => {
    const { user, panel } = await openPanel();
    await waitFor(() => expect(size(panel, '1920 × 1080')).toBeEnabled());
    let answer: (response: Response) => void = () => {};
    delivery.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await user.click(submit(panel));
    await user.click(size(panel, '1920 × 1080'));
    await act(async () => answer(picture('asset_a.jpg')));
    await waitFor(() => expect(saved).toEqual(['asset_a.jpg']));
    expect(panel.queryByText('Saved.')).not.toBeInTheDocument();

    await user.click(submit(panel));
    await user.click(size(panel, '1080 × 1920'));
    await act(async () => answer(problem(500, 'processing-failed')));
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(panel.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps a size that a new color has no picture for, but refuses to download it', async () => {
    metadata.mockImplementation(async () => Response.json(hdrFacts));
    const { user, panel } = await openPanel([
      qualified('AVIF', [{ width: 1500, height: 1000 }], { range: 'HDR', gamut: 'P3' }),
      qualified('WEBP', [photo]),
    ]);
    await waitFor(() => expect(size(panel, /1080 × 1920/)).toBeEnabled());
    await user.click(size(panel, /1080 × 1920/));
    const color = panel.getByRole('combobox', { name: 'Color' });
    await user.selectOptions(color, 'SDR · sRGB');
    await user.click(size(panel, '1920 × 1080'));
    await user.selectOptions(color, 'HDR · Display P3 (original)');
    expect(size(panel, /^1920 × 1080/)).toBeChecked();
    expect(summary(panel)).toHaveTextContent(
      "1920 × 1080 isn't available in this color and format."
    );
    expect(submit(panel)).toBeDisabled();
  });

  it('offers only the original of an original-only Wallpaper, and explains why', async () => {
    metadata.mockImplementation(async () =>
      Response.json({ ...facts, readiness: 'original-only', range: null, gamut: null })
    );
    const { user, panel } = await openPanel([originalOnly('JPG', [photo])]);
    expect(
      await panel.findByText("Some details are unknown, so this original can't be converted.")
    ).toBeInTheDocument();
    for (const option of panel.getAllByRole('radio'))
      if (option !== size(panel, /Original/)) expect(option).toBeDisabled();
    expect(panel.queryByRole('combobox')).not.toBeInTheDocument();
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toHaveLength(1));
  });

  it('asks for newer capabilities while the original is still being checked', async () => {
    metadata.mockImplementation(async () =>
      problem(503, 'metadata-pending', { 'Retry-After': '30' })
    );
    const { user, panel } = await openPanel([originalOnly('JPG', [photo])]);
    expect(await panel.findByText(/still being checked/)).toBeInTheDocument();
    expect(refresh).toHaveBeenCalledOnce();
    metadata.mockImplementation(async () => Response.json(facts));
    await user.click(panel.getByRole('button', { name: 'Check other sizes again' }));
    await waitFor(() => expect(summary(panel)).toHaveTextContent('JPEG'));
    expect(refresh.mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps the choices after a temporary failure, and says when to try again', async () => {
    const { user, panel } = await openPanel();
    await waitFor(() => expect(size(panel, '1080 × 2400')).toBeEnabled());
    await user.click(size(panel, '1080 × 2400'));
    await user.selectOptions(panel.getByRole('combobox', { name: 'Format' }), 'WebP');
    delivery.mockImplementationOnce(async () =>
      problem(503, 'processing-unavailable', { 'Retry-After': '5' })
    );
    await user.click(submit(panel));
    expect(await panel.findByRole('alert')).toHaveTextContent(
      'Downloading is temporarily unavailable. Your choices are kept. Try again in 5 seconds.'
    );
    expect(saved).toEqual([]);
    expect(size(panel, '1080 × 2400')).toBeChecked();
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(delivery.mock.calls[1]).toEqual(delivery.mock.calls[0]);
    expect(panel.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('treats a download that breaks off as temporary', async () => {
    const { user, panel } = await openPanel();
    delivery.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await user.click(submit(panel));
    expect(await panel.findByRole('alert')).toHaveTextContent('Try again in a moment.');
  });

  it('asks for newer capabilities when Asset stopped offering a version', async () => {
    const { user, panel } = await openPanel();
    await waitFor(() => expect(size(panel, '1920 × 1080')).toBeEnabled());
    await user.click(size(panel, '1920 × 1080'));
    delivery.mockImplementationOnce(async () => problem(422, 'unsupported-rendition'));
    await user.click(submit(panel));
    expect(await panel.findByRole('alert')).toHaveTextContent("This version can't be made.");
    expect(refresh).toHaveBeenCalledOnce();
    await user.click(size(panel, /Original/));
    expect(panel.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('downloads one file at a time, and reports a failure after it was closed', async () => {
    const { user, panel } = await openPanel();
    let answer: (response: Response) => void = () => {};
    delivery.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await user.click(submit(panel));
    await user.click(panel.getByRole('button', { name: 'Preparing…' }));
    expect(delivery).toHaveBeenCalledOnce();
    await user.keyboard('{Escape}');
    expect(toast.error).not.toHaveBeenCalled();
    await act(async () => answer(problem(503, 'processing-unavailable')));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to download wallpaper')
    );
  });
});
