import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { type AnnouncedSupport, describeSupport } from '../src/adapters/announcement-rows/index.js';
import { initialRenditionLimits } from '../src/capabilities/sources/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const revision = async (support: AnnouncedSupport = {}) =>
  (await Effect.runPromise(describeSupport(support))).revision;

describe('the revision of a processing support', drivenAdapterUnitTests, () => {
  it.each([
    'maxWidth',
    'maxHeight',
    'maxPixels',
    'maxOutputBytes',
    'maxAnimationFrames',
    'maxAnimationPixels',
  ] as const)('differs with another %s', async (limit) => {
    const renditionLimits = { [limit]: initialRenditionLimits[limit] - 1 };
    expect(await revision({ renditionLimits })).not.toBe(await revision());
  });

  it('differs with other capability code', async () => {
    expect(await revision({ capabilityCode: 'other' })).not.toBe(await revision());
  });

  it('ignores the processing deadline and which limits are defaults', async () => {
    const renditionLimits = {
      ...initialRenditionLimits,
      timeoutMs: initialRenditionLimits.timeoutMs - 1,
    };
    expect(await revision({ renditionLimits })).toBe(await revision());
  });
});
