import {
  renditionSelectors,
  type RenditionColor,
  type RenditionRequest,
  type RenditionRequestNormalization,
} from './contract.js';
import * as messages from './messages.js';

const {
  format: formats,
  fit: fits,
  motion: motions,
  range: ranges,
  gamut: gamuts,
} = renditionSelectors;
const depths = renditionSelectors.depth;
const selectorNames = new Set([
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

class Invalid extends Error {
  readonly _tag = 'Invalid';
}
function invalid(reason: string): never {
  throw new Invalid(reason);
}
function text(name: string, value: unknown): string {
  if (typeof value !== 'string') invalid(messages.notSingleText(name));
  return value;
}
function oneOf<const T extends readonly string[]>(
  name: string,
  value: unknown,
  allowed: T
): T[number] {
  const selected = allowed.find((candidate) => candidate === text(name, value));
  if (selected === undefined) invalid(messages.notSupported(name));
  return selected;
}
function positiveInteger(name: string, value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : /^[1-9][0-9]*$/.test(text(name, value))
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) invalid(messages.notPositiveInteger(name));
  return parsed;
}
function dimension(name: string, value: unknown): RenditionRequest['width'] {
  return value === 'preserve' || value === 'inherit' ? value : positiveInteger(name, value);
}
function color(name: string, value: unknown): RenditionColor {
  const input = text(name, value);
  const hex = /^#([0-9a-fA-F]{6})$/.exec(input);
  if (hex) return `#${hex[1]?.toLowerCase()}`;
  const rgb = /^rgb\(([0-9]{1,3}),([0-9]{1,3}),([0-9]{1,3})\)$/.exec(input);
  const channels = rgb?.slice(1).map(Number);
  if (!channels || channels.some((channel) => channel > 255)) invalid(messages.notColor(name));
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}
function alias(input: Readonly<Record<string, unknown>>, short: string, long: string) {
  if (short in input && long in input) invalid(messages.conflictingAliases(short, long));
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

function rejectUnknownOrRepeated(input: Readonly<Record<string, unknown>>) {
  for (const [name, value] of Object.entries(input)) {
    if (!selectorNames.has(name)) invalid(messages.unknownSelector(name));
    if (Array.isArray(value)) invalid(messages.repeatedSelector(name));
  }
}
function choice<const T extends readonly string[]>(
  input: Readonly<Record<string, unknown>>,
  name: string,
  allowed: T
): T[number] | 'preserve' {
  return optional(input, name, (value) => oneOf(name, value, allowed)) ?? 'preserve';
}
function framing(
  input: Readonly<Record<string, unknown>>
): Pick<RenditionRequest, 'fit' | 'padding'> {
  const fit = optional(input, 'fit', (value) => oneOf('fit', value, fits));
  const padding = optional(input, 'padding', (value) =>
    value === 'transparent' ? value : color('padding', value)
  );
  if (fit === 'contain') return { fit, padding: padding ?? '#000000' };
  if (padding !== undefined) invalid(messages.paddingRequiresContain);
  return fit ? { fit } : {};
}
function depth(value: unknown): RenditionRequest['depth'] {
  if (value === 'preserve' || value === 'inherit') return value;
  return (
    depths.find((candidate) => candidate === positiveInteger('depth', value)) ??
    invalid(messages.notSupported('depth'))
  );
}
function transparency(value: unknown): RenditionRequest['transparency'] {
  return value === 'preserve' || value === 'inherit' || value === 'coerce'
    ? value
    : color('transparency', value);
}

function normalize(input: Readonly<Record<string, unknown>>): RenditionRequest {
  rejectUnknownOrRepeated(input);
  const frame = framing(input);
  const requestedDepth = optional(input, 'depth', depth);
  const requestedTransparency = optional(input, 'transparency', transparency);
  return {
    width: alias(input, 'w', 'width'),
    height: alias(input, 'h', 'height'),
    format: choice(input, 'format', formats),
    ...frame,
    motion: choice(input, 'motion', motions),
    range: choice(input, 'range', ranges),
    gamut: choice(input, 'gamut', gamuts),
    depth: requestedDepth ?? 'auto',
    transparency: requestedTransparency ?? 'preserve',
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
