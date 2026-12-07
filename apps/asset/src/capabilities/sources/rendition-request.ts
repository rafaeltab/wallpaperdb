import type { RenditionRequest, RenditionRequestNormalization } from './contract.js';

type Color = `#${string}`;
const formats = ['jpg', 'png', 'webp', 'avif', 'gif', 'preserve', 'inherit'] as const;
const fits = ['inside', 'contain', 'cover', 'fill'] as const;
const motions = ['preserve', 'inherit', 'static', 'animated'] as const;
const ranges = ['preserve', 'inherit', 'sdr', 'hdr'] as const;
const gamuts = ['preserve', 'inherit', 'srgb', 'p3', 'rec2020'] as const;
const depths = [8, 10, 12, 16] as const;
const selectors = new Set([
  'w',
  'width',
  'h',
  'height',
  'format',
  'fit',
  'padding',
  'motion',
  'range',
  'gamut',
  'depth',
  'transparency',
]);

class Invalid extends Error {}
function invalid(reason: string): never {
  throw new Invalid(reason);
}
function text(name: string, value: unknown): string {
  if (typeof value !== 'string') invalid(`${name} must be a single text value`);
  return value;
}
function oneOf<const T extends readonly string[]>(
  name: string,
  value: unknown,
  allowed: T
): T[number] {
  const selected = allowed.find((candidate) => candidate === text(name, value));
  if (selected === undefined) invalid(`${name} is not supported`);
  return selected;
}
function positiveInteger(name: string, value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : /^[1-9][0-9]*$/.test(text(name, value))
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) invalid(`${name} must be a positive integer`);
  return parsed;
}
function dimension(name: string, value: unknown): RenditionRequest['width'] {
  return value === 'preserve' || value === 'inherit' ? value : positiveInteger(name, value);
}
function color(name: string, value: unknown): Color {
  const input = text(name, value);
  const hex = /^#([0-9a-fA-F]{6})$/.exec(input);
  if (hex) return `#${hex[1]?.toLowerCase()}`;
  const rgb = /^rgb\(([0-9]{1,3}),([0-9]{1,3}),([0-9]{1,3})\)$/.exec(input);
  const channels = rgb?.slice(1).map(Number);
  if (!channels || channels.some((channel) => channel > 255))
    invalid(`${name} must be #rrggbb or rgb(r,g,b)`);
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}
function alias(input: Readonly<Record<string, unknown>>, short: string, long: string) {
  if (short in input && long in input) invalid(`Use either ${short} or ${long}`);
  return short in input
    ? dimension(short, input[short])
    : long in input
      ? dimension(long, input[long])
      : 'inherit';
}
function optional<T>(
  input: Readonly<Record<string, unknown>>,
  name: string,
  parse: (value: unknown) => T
) {
  return name in input ? parse(input[name]) : undefined;
}

function normalize(input: Readonly<Record<string, unknown>>): RenditionRequest {
  for (const [name, value] of Object.entries(input)) {
    if (!selectors.has(name)) invalid(`${name} is not a Rendition selector`);
    if (Array.isArray(value)) invalid(`${name} is repeated`);
  }
  const fit = optional(input, 'fit', (value) => oneOf('fit', value, fits));
  const padding = optional(input, 'padding', (value) =>
    value === 'transparent' ? value : color('padding', value)
  );
  if (padding !== undefined && fit !== 'contain') invalid('padding requires fit=contain');
  const depth = optional(input, 'depth', (value) =>
    value === 'preserve' || value === 'inherit'
      ? value
      : (depths.find((candidate) => candidate === positiveInteger('depth', value)) ??
        invalid('depth is not supported'))
  );
  const transparency = optional(input, 'transparency', (value) =>
    value === 'preserve' || value === 'inherit' || value === 'coerce'
      ? value
      : color('transparency', value)
  );
  return {
    width: alias(input, 'w', 'width'),
    height: alias(input, 'h', 'height'),
    format: optional(input, 'format', (value) => oneOf('format', value, formats)) ?? 'preserve',
    ...(fit ? { fit } : {}),
    ...(fit === 'contain' ? { padding: padding ?? '#000000' } : {}),
    motion: optional(input, 'motion', (value) => oneOf('motion', value, motions)) ?? 'preserve',
    range: optional(input, 'range', (value) => oneOf('range', value, ranges)) ?? 'preserve',
    gamut: optional(input, 'gamut', (value) => oneOf('gamut', value, gamuts)) ?? 'preserve',
    depth: depth ?? 'auto',
    transparency: transparency ?? 'preserve',
  };
}

/** The one Rendition request parser for HTTP queries and materialization configuration.
 * Repeated values arrive as arrays and are rejected rather than resolved by position. */
export function normalizeRenditionRequest(
  input: Readonly<Record<string, unknown>>
): RenditionRequestNormalization {
  try {
    return { kind: 'valid', request: normalize(input) };
  } catch (error) {
    if (error instanceof Invalid) return { kind: 'invalid', reason: error.message };
    throw error;
  }
}
