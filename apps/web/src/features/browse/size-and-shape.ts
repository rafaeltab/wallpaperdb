import { type DeviceSize, type DeviceSizeGroup, deviceSizes } from '@/features/device-sizes';
import type { CoverageFilter } from '@/lib/graphql/types';

interface SizeAndShapeOption extends DeviceSize {
  /** Its value in the URL. */
  readonly value: string;
  readonly label: string;
}

const ratios: Record<DeviceSizeGroup['device'], readonly string[]> = {
  Desktop: ['16:9', '16:10', '4:3', '1:1'],
  Ultrawide: ['21:9', '43:18', '64:27', '32:9'],
  Phone: ['9:16', '9:20'],
};

function ratioOption(label: string): SizeAndShapeOption {
  const [width, height] = label.split(':').map(Number);
  return { value: `${width}-${height}`, label, width, height };
}

/** A preset asks for a minimum size and its shape, a ratio only for the shape. */
export const SIZE_AND_SHAPE_OPTIONS = deviceSizes.map(({ device, sizes }) => ({
  device,
  presets: sizes.map(
    ({ width, height }): SizeAndShapeOption => ({
      value: `${width}x${height}`,
      label: `${width} × ${height}`,
      width,
      height,
    })
  ),
  ratios: ratios[device].map(ratioOption),
}));

const presets = SIZE_AND_SHAPE_OPTIONS.flatMap((group) => group.presets);
const ratioOnly = SIZE_AND_SHAPE_OPTIONS.flatMap((group) => group.ratios);
const chosen = (options: readonly SizeAndShapeOption[], value: unknown) =>
  options.find((option) => option.value === value);

export function parseSizeAndShape(value: unknown): string | undefined {
  return (chosen(presets, value) ?? chosen(ratioOnly, value))?.value;
}

export function buildCoverageFilter(value: string | undefined): CoverageFilter | undefined {
  const preset = chosen(presets, value);
  if (preset) {
    const { width, height } = preset;
    return { minWidth: width, minHeight: height, aspectRatio: { width, height } };
  }
  const ratio = chosen(ratioOnly, value);
  return ratio && { aspectRatio: { width: ratio.width, height: ratio.height } };
}

/** Undefined for any size and shape. */
export function sizeAndShapeLabel(value: string | undefined): string | undefined {
  const preset = chosen(presets, value);
  if (preset) return `${preset.label} or larger`;
  const ratio = chosen(ratioOnly, value);
  return ratio && `${ratio.label}, any size`;
}
