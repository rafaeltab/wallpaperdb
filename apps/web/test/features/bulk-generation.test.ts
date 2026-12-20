import { describe, expect, it } from 'vitest';
import { assetIdScope, describeTarget } from '@/features/bulk-generation';
import { capabilityTests } from '../helpers/tags';

describe('bulk generation scope entry', capabilityTests, () => {
  it('reads Asset IDs separated by lines, spaces or commas without repeats', () => {
    expect(assetIdScope('asset_a\nasset_b, asset_c  asset_a\n')).toEqual({
      scope: { assetIds: ['asset_a', 'asset_b', 'asset_c'] },
    });
  });

  it('accepts at most 500 Asset IDs', () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `asset_${index}`);
    expect(assetIdScope(ids(500).join('\n'))).toEqual({ scope: { assetIds: ids(500) } });
    expect(assetIdScope(ids(501).join('\n'))).toEqual({ error: 'Enter at most 500 Asset IDs.' });
  });

  it.each([
    ['', 'Enter at least one Asset ID.'],
    ['asset_a asset/b', 'asset/b is not an Asset ID.'],
  ])('rejects %j', (text, error) => {
    expect(assetIdScope(text)).toEqual({ error });
  });
});

describe('target labels', capabilityTests, () => {
  it('names a canonical request by size, range, gamut and format', () => {
    expect(
      describeTarget(
        '{"depth":"auto","fit":"none","format":"inherit","gamut":"srgb","height":2160,"range":"sdr","width":3840}'
      )
    ).toBe('3840×2160 · sdr · srgb · inherit');
  });

  it('shows an unreadable identity as given', () => {
    expect(describeTarget('not json')).toBe('not json');
    expect(describeTarget('7')).toBe('7');
  });
});
