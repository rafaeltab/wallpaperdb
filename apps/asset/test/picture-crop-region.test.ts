import { describe, expect, it } from 'vitest';
import { resolvePictureCrop } from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';

describe('picture crop region', capabilityTests, () => {
  const picture = { width: 4000, height: 3000 };

  it('resolves fractions of the displayed picture to a square of whole pixels', () => {
    expect(resolvePictureCrop(picture, { x: 0.25, y: 0.1, width: 0.3, height: 0.4 })).toEqual({
      left: 1000,
      top: 300,
      size: 1200,
    });
    expect(resolvePictureCrop(picture, { x: 0.125, y: 0, width: 0.75, height: 1 })).toEqual({
      left: 500,
      top: 0,
      size: 3000,
    });
  });

  it('snaps fractional edges to the nearest pixel without leaving the picture', () => {
    const size = 1000.4 / 4000;
    expect(
      resolvePictureCrop(picture, { x: 1 - size, y: 0.5, width: size, height: 1000.4 / 3000 })
    ).toEqual({ left: 3000, top: 1500, size: 1000 });
    expect(
      resolvePictureCrop({ width: 3, height: 3 }, { x: 0.5, y: 0.5, width: 0.5, height: 0.5 })
    ).toEqual({ left: 1, top: 1, size: 2 });
  });

  it('accepts sides that differ by at most one displayed pixel', () => {
    expect(
      resolvePictureCrop(picture, { x: 0, y: 0, width: 1200 / 4000, height: 1201 / 3000 })
    ).toEqual({ left: 0, top: 0, size: 1200 });
    expect(
      resolvePictureCrop(picture, { x: 0, y: 0, width: 1200 / 4000, height: 1202 / 3000 })
    ).toBeUndefined();
  });

  it.each([
    { name: 'equal fractions of an oblong picture', x: 0, y: 0, width: 0.5, height: 0.5 },
    { name: 'a region past the right edge', x: 0.8, y: 0, width: 0.3, height: 0.4 },
    { name: 'a region past the bottom edge', x: 0, y: 0.7, width: 0.3, height: 0.4 },
    { name: 'a negative corner', x: -0.1, y: 0, width: 0.3, height: 0.4 },
    { name: 'an empty region', x: 0, y: 0, width: 0, height: 0 },
    { name: 'a region below one pixel', x: 0, y: 0, width: 0.0001, height: 0.0001 },
    { name: 'a side that is not a number', x: 0, y: 0, width: Number.NaN, height: 0.4 },
    { name: 'an infinite side', x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 0.4 },
  ])('rejects $name', ({ name: _name, ...region }) => {
    expect(resolvePictureCrop(picture, region)).toBeUndefined();
  });
});
