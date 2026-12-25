import type { RenditionFilter } from '@/lib/graphql/types';

/** What visitors can ask of one deliverable output: its URL value, its label and Gateway's name. */
export const RENDITION_OPTIONS = {
  format: [
    { value: 'jpeg', label: 'JPEG', fact: 'JPG' },
    { value: 'png', label: 'PNG', fact: 'PNG' },
    { value: 'webp', label: 'WebP', fact: 'WEBP' },
    { value: 'avif', label: 'AVIF', fact: 'AVIF' },
    { value: 'gif', label: 'GIF', fact: 'GIF' },
  ],
  range: [
    { value: 'sdr', label: 'SDR', fact: 'SDR' },
    { value: 'hdr', label: 'HDR', fact: 'HDR' },
  ],
  motion: [
    { value: 'static', label: 'Static', fact: 'STATIC' },
    { value: 'animated', label: 'Animated', fact: 'ANIMATED' },
  ],
  transparency: [
    { value: 'opaque', label: 'Opaque', fact: 'OPAQUE' },
    { value: 'transparent', label: 'Transparent', fact: 'TRANSPARENT' },
  ],
} as const;

type Characteristic = keyof typeof RENDITION_OPTIONS;
export type RenditionSelection = {
  readonly [C in Characteristic]?: (typeof RENDITION_OPTIONS)[C][number]['value'];
};

const chosen = <Option extends { readonly value: string }>(
  options: readonly Option[],
  value: unknown
) => options.find((option) => option.value === value);
const chosenValue = <Option extends { readonly value: string }>(
  options: readonly Option[],
  value: unknown
): Option['value'] | undefined => chosen(options, value)?.value;

function chosenOptions(selection: RenditionSelection) {
  return {
    format: chosen(RENDITION_OPTIONS.format, selection.format),
    range: chosen(RENDITION_OPTIONS.range, selection.range),
    motion: chosen(RENDITION_OPTIONS.motion, selection.motion),
    transparency: chosen(RENDITION_OPTIONS.transparency, selection.transparency),
  };
}

export function parseRenditionSelection(search: Record<string, unknown>): RenditionSelection {
  return {
    format: chosenValue(RENDITION_OPTIONS.format, search.format),
    range: chosenValue(RENDITION_OPTIONS.range, search.range),
    motion: chosenValue(RENDITION_OPTIONS.motion, search.motion),
    transparency: chosenValue(RENDITION_OPTIONS.transparency, search.transparency),
  };
}

export function buildRenditionFilter(selection: RenditionSelection): RenditionFilter | undefined {
  const { format, range, motion, transparency } = chosenOptions(selection);
  if (!(format || range || motion || transparency)) return undefined;
  return {
    format: format?.fact,
    range: range?.fact,
    motion: motion?.fact,
    transparency: transparency?.fact,
  };
}

export function renditionBadgeLabels(selection: RenditionSelection): string[] {
  const { format, range, motion, transparency } = chosenOptions(selection);
  return [
    ...(format ? [`Format: ${format.label}`] : []),
    ...(range ? [`Dynamic range: ${range.label}`] : []),
    ...(motion ? [`Motion: ${motion.label}`] : []),
    ...(transparency ? [`Transparency: ${transparency.label}`] : []),
  ];
}
