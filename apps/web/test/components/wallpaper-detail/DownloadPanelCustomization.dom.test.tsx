import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadPanel } from '@/components/wallpaper-detail';
import type { DetailedAssetCapability } from '@/lib/graphql/types';
import { bits, qualified } from '../../fixtures/asset-capabilities';
import { componentTests } from '../../helpers/tags';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const url = 'https://asset.example/assets/asset_a';
const photo = { width: 3000, height: 2000 };
const baseFacts = {
  readiness: 'ready',
  ...photo,
  format: 'png',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
};

const metadata = vi.fn<() => Promise<Response>>();
const delivery = vi.fn<(url: string) => Promise<Response>>();
const saved: string[] = [];

const picture = (filename: string) =>
  new Response('bytes', {
    headers: { 'Content-Disposition': `inline; filename="${filename}"` },
  });

function Panel({ capabilities }: { capabilities: DetailedAssetCapability[] }) {
  const [open, setOpen] = useState(false);
  return (
    <DownloadPanel
      asset={{ id: 'asset_a', url, capabilities }}
      open={open}
      onOpenChange={setOpen}
      refresh={vi.fn()}
    />
  );
}

async function openExpanded(capabilities: DetailedAssetCapability[]) {
  const user = userEvent.setup();
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <Panel capabilities={capabilities} />
    </QueryClientProvider>
  );
  await user.click(screen.getByRole('button', { name: 'Download' }));
  const dialog = await screen.findByRole('dialog', { name: 'Download' });
  const panel = within(dialog);
  await panel.findByRole('combobox', { name: 'Color' });
  await user.click(panel.getByRole('button', { name: 'Show more' }));
  return { user, dialog, panel };
}
type Panel = Awaited<ReturnType<typeof openExpanded>>['panel'];
const summary = (panel: Panel) => panel.getAllByRole('status').at(-1);
const submit = (panel: Panel) => panel.getByRole('button', { name: 'Download' });

describe('Download panel customization', componentTests, () => {
  beforeEach(() => {
    metadata.mockImplementation(async () => Response.json(baseFacts));
    delivery.mockImplementation(async () => picture('asset_a.png'));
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

  it('expands with extra presets and keeps every selection and keyboard focus across toggle', async () => {
    const caps = [
      qualified('PNG', [photo], { depth: bits(8) }),
      qualified('PNG', [photo], { depth: bits(16) }),
      qualified('PNG', [photo], { gamut: 'P3' }),
    ];
    const { user, dialog, panel } = await openExpanded(caps);
    expect(dialog).toHaveAttribute('data-expanded', 'true');
    expect(panel.getByRole('radio', { name: '1920 × 1200' })).toBeInTheDocument();

    await user.type(panel.getByRole('textbox', { name: 'Width' }), '1200');
    await user.type(panel.getByRole('textbox', { name: 'Height' }), '900');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Fit' }), 'cover');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Depth' }), '16');

    const toggle = panel.getByRole('button', { name: 'Show less' });
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(dialog).toHaveAttribute('data-expanded', 'false');
    expect(panel.getByRole('button', { name: 'Show more' })).toHaveFocus();
    expect(summary(panel)).toHaveTextContent('1200 × 900 · PNG');
    expect(summary(panel)).toHaveTextContent('cropped to 1200 × 900');

    await user.keyboard('{Enter}');
    expect(dialog).toHaveAttribute('data-expanded', 'true');
    expect(panel.getByRole('button', { name: 'Show less' })).toHaveFocus();
    expect(panel.getByRole('radio', { name: 'Custom' })).toBeChecked();
    expect(panel.getByRole('textbox', { name: 'Width' })).toHaveValue('1200');
    expect(panel.getByRole('textbox', { name: 'Height' })).toHaveValue('900');
    expect(panel.getByRole('combobox', { name: 'Fit' })).toHaveValue('cover');
    expect(panel.getByRole('combobox', { name: 'Depth' })).toHaveValue('16');
  });

  it('derives the omitted custom axis and requests only the entered axis', async () => {
    const { user, panel } = await openExpanded([qualified('PNG', [photo])]);
    const width = panel.getByRole('textbox', { name: 'Width' });
    const height = panel.getByRole('textbox', { name: 'Height' });

    await user.type(width, '1200');
    expect(summary(panel)).toHaveTextContent('1200 × 800 · PNG');
    expect(panel.getByRole('combobox', { name: 'Fit' })).toBeDisabled();
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toHaveLength(1));
    const firstParams = new URL(delivery.mock.calls[0][0]).searchParams;
    expect(firstParams.get('w')).toBe('1200');
    expect(firstParams.has('h')).toBe(false);
    expect(firstParams.has('fit')).toBe(false);

    await user.clear(width);
    await user.type(height, '1000');
    expect(summary(panel)).toHaveTextContent('1500 × 1000 · PNG');
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toHaveLength(2));
    const secondParams = new URL(delivery.mock.calls[1][0]).searchParams;
    expect(secondParams.get('h')).toBe('1000');
    expect(secondParams.has('w')).toBe(false);
    expect(secondParams.has('fit')).toBe(false);
  });

  it('explains each fit mode and supports contain padding color', async () => {
    const { user, panel } = await openExpanded([qualified('PNG', [photo])]);
    await user.click(panel.getByRole('radio', { name: '1920 × 1080' }));
    const fit = panel.getByRole('combobox', { name: 'Fit' });

    await user.selectOptions(fit, 'contain');
    expect(summary(panel)).toHaveTextContent('1920 × 1080 · PNG');
    expect(summary(panel)).toHaveTextContent('padded to 1920 × 1080');
    const padColor = panel.getByRole('textbox', { name: 'Padding color' });
    await user.clear(padColor);
    await user.type(padColor, '#112233');
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(delivery.mock.calls[0][0]).toContain('fit=contain&padding=%23112233');

    await user.selectOptions(fit, 'cover');
    expect(summary(panel)).toHaveTextContent('cropped to 1920 × 1080');
    await user.selectOptions(fit, 'fill');
    expect(summary(panel)).toHaveTextContent('stretched to 1920 × 1080');
  });

  it('downloads a still frame and an opaque file from an animated transparent original', async () => {
    metadata.mockImplementation(async () =>
      Response.json({ ...baseFacts, format: 'webp', motion: 'animated', alpha: 'fractional' })
    );
    const caps = [
      qualified('WEBP', [photo], { motion: 'ANIMATED', alpha: 'FRACTIONAL' }),
      qualified('WEBP', [photo], { motion: 'ANIMATED', alpha: 'OPAQUE' }),
      qualified('WEBP', [photo], { motion: 'STATIC', alpha: 'FRACTIONAL' }),
      qualified('WEBP', [photo], { motion: 'STATIC', alpha: 'OPAQUE' }),
      qualified('JPG', [photo], { motion: 'STATIC', alpha: 'OPAQUE' }),
    ];
    const { user, panel } = await openExpanded(caps);
    await user.click(panel.getByRole('radio', { name: '1920 × 1080' }));

    await user.selectOptions(panel.getByRole('combobox', { name: 'Motion' }), 'static');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Transparency' }), 'background');
    const bg = panel.getByRole('textbox', { name: 'Background color' });
    await user.clear(bg);
    await user.type(bg, '#224466');

    expect(summary(panel)).toHaveTextContent('Still frame · Transparency removed');
    await user.click(submit(panel));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(delivery.mock.calls[0][0]).toContain('motion=static');
    expect(delivery.mock.calls[0][0]).toContain('transparency=%23224466');
  });

  it('explains values above Asset limits and unsupported combinations without clamping', async () => {
    const caps = [
      qualified('PNG', [photo], { depth: bits(8) }, { maxWidth: 2000, maxHeight: 1500 }),
      qualified('PNG', [photo], { depth: bits(16) }, { maxWidth: 2000, maxHeight: 1500 }),
      qualified('JPG', [photo], { depth: bits(8) }, { maxWidth: 2000, maxHeight: 1500 }),
    ];
    const { user, panel } = await openExpanded(caps);

    const width = panel.getByRole('textbox', { name: 'Width' });
    await user.type(width, '2500');
    expect(width).toHaveValue('2500');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent('Exceeds the limit of 2000 × 1500');

    await user.clear(width);
    await user.type(width, '1200');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Depth' }), '16');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Format' }), 'jpg');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent("Selected color depth isn't available");
  });

  it('rejects empty and non-positive custom size inputs', async () => {
    const { user, panel } = await openExpanded([qualified('PNG', [photo])]);
    await user.click(panel.getByRole('radio', { name: 'Custom' }));
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent('Enter width, height, or both.');

    await user.type(panel.getByRole('textbox', { name: 'Width' }), '0');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent('Enter positive whole numbers');
  });

  it('keeps gamut synchronized with color and refuses transparent padding on opaque formats', async () => {
    metadata.mockImplementation(async () =>
      Response.json({ ...baseFacts, format: 'png', alpha: 'fractional' })
    );
    const caps = [
      qualified('PNG', [photo], { gamut: 'SRGB', alpha: 'FRACTIONAL' }),
      qualified('PNG', [photo], { gamut: 'SRGB', alpha: 'OPAQUE' }),
      qualified('PNG', [photo], { gamut: 'P3', alpha: 'FRACTIONAL' }),
      qualified('PNG', [photo], { gamut: 'P3', alpha: 'OPAQUE' }),
      qualified('JPG', [photo], { gamut: 'SRGB', alpha: 'OPAQUE' }),
    ];
    const { user, panel } = await openExpanded(caps);

    await user.type(panel.getByRole('textbox', { name: 'Width' }), '1200');
    await user.type(panel.getByRole('textbox', { name: 'Height' }), '900');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Gamut' }), 'p3');
    expect(panel.getByRole('combobox', { name: 'Color' })).toHaveDisplayValue('SDR · Display P3');

    await user.selectOptions(panel.getByRole('combobox', { name: 'Fit' }), 'contain');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Padding' }), 'transparent');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Color' }), 'sdr:srgb');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Format' }), 'jpg');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent("Transparent padding isn't available in this format.");
  });

  it('explains invalid padding and background hex colors and disables download', async () => {
    metadata.mockImplementation(async () =>
      Response.json({ ...baseFacts, format: 'png', alpha: 'fractional' })
    );
    const caps = [
      qualified('PNG', [photo], { alpha: 'FRACTIONAL' }),
      qualified('PNG', [photo], { alpha: 'OPAQUE' }),
    ];
    const { user, panel } = await openExpanded(caps);
    await user.click(panel.getByRole('radio', { name: '1920 × 1080' }));

    await user.selectOptions(panel.getByRole('combobox', { name: 'Fit' }), 'contain');
    const padColor = panel.getByRole('textbox', { name: 'Padding color' });
    await user.clear(padColor);
    await user.type(padColor, '#123');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent('Use a 6-digit hex color, such as #000000.');

    await user.selectOptions(panel.getByRole('combobox', { name: 'Fit' }), 'inside');
    await user.selectOptions(panel.getByRole('combobox', { name: 'Transparency' }), 'background');
    const bgColor = panel.getByRole('textbox', { name: 'Background color' });
    await user.clear(bgColor);
    await user.type(bgColor, 'red');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent('Use a 6-digit hex color, such as #ffffff.');
  });

  it('keeps preset sizes selectable during single-axis custom sizing even with invalid contain padding', async () => {
    const { user, panel } = await openExpanded([qualified('PNG', [photo])]);
    await user.click(panel.getByRole('radio', { name: '1920 × 1080' }));
    await user.selectOptions(panel.getByRole('combobox', { name: 'Fit' }), 'contain');
    const padColor = panel.getByRole('textbox', { name: 'Padding color' });
    await user.clear(padColor);
    await user.type(padColor, '#123');

    await user.type(panel.getByRole('textbox', { name: 'Width' }), '1200');
    expect(panel.getByRole('radio', { name: '1920 × 1080' })).toBeEnabled();
    await user.click(panel.getByRole('radio', { name: '1920 × 1080' }));
    expect(panel.getByRole('textbox', { name: 'Padding color' })).toHaveValue('#123');
    expect(submit(panel)).toBeDisabled();
  });

  it('lets the visitor pick a preset and switch to an announced fit when fit inside is unannounced', async () => {
    const { user, panel } = await openExpanded([
      qualified('JPG', [photo], {}, { fits: ['COVER'] }),
    ]);
    await user.click(panel.getByRole('radio', { name: '1920 × 1080' }));
    const fitSelect = panel.getByRole('combobox', { name: 'Fit' });
    expect(fitSelect).toBeEnabled();
    expect(fitSelect).toHaveValue('inside');
    expect(submit(panel)).toBeDisabled();
    expect(summary(panel)).toHaveTextContent("Fit inside isn't available");

    await user.selectOptions(fitSelect, 'cover');
    expect(fitSelect).toHaveValue('cover');
    expect(submit(panel)).toBeEnabled();
  });
});
