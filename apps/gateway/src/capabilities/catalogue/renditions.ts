import { Schema } from 'effect';
import type { InvalidSearch, RenditionFilter, RenditionSelection } from './contract.js';
import * as messages from './messages.js';

const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));
const validMinimum = Schema.is(Schema.optional(positiveInteger));
const validAspectRatio = Schema.is(
  Schema.optional(Schema.Struct({ width: positiveInteger, height: positiveInteger }))
);

/** Each bound is one division of integers, so a native size exactly on it divides to the same number. */
function shapeRange({ width, height }: { readonly width: number; readonly height: number }) {
  return { from: (width * 20) / (height * 21), to: (width * 21) / (height * 20) };
}

export function resolveRendition(
  filter: RenditionFilter | undefined
): RenditionSelection | InvalidSearch | undefined {
  if (filter === undefined) return undefined;
  const { coverage, ...characteristics } = filter;
  if (coverage === undefined) return characteristics;
  const { aspectRatio, ...minimum } = coverage;
  if (!validMinimum(minimum.minWidth) || !validMinimum(minimum.minHeight))
    return { _tag: 'InvalidSearch', reason: messages.minimumSizeOutOfRange };
  if (!validAspectRatio(aspectRatio))
    return { _tag: 'InvalidSearch', reason: messages.aspectRatioOutOfRange };
  return {
    ...characteristics,
    coverage: { ...minimum, ...(aspectRatio ? { aspectRatio: shapeRange(aspectRatio) } : {}) },
  };
}
