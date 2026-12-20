import type { PlanScope } from './contract';

export const maxAssetIds = 500;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;

/** Parses Asset IDs separated by whitespace or commas, keeping the first of each repeat. */
export function assetIdScope(
  text: string
): { readonly scope: PlanScope } | { readonly error: string } {
  const ids = [...new Set(text.split(/[\s,]+/).filter((id) => id.length > 0))];
  if (ids.length === 0) return { error: 'Enter at least one Asset ID.' };
  if (ids.length > maxAssetIds) return { error: `Enter at most ${maxAssetIds} Asset IDs.` };
  const invalid = ids.find((id) => !identifier.test(id));
  if (invalid) return { error: `${invalid} is not an Asset ID.` };
  return { scope: { assetIds: ids } };
}

/** A readable label for a canonical target identity; unknown shapes show as given. */
export function describeTarget(identity: string): string {
  try {
    const request: unknown = JSON.parse(identity);
    if (typeof request !== 'object' || request === null) return identity;
    const field = (name: string) => {
      const value: unknown = Reflect.get(request, name);
      return typeof value === 'string' || typeof value === 'number' ? String(value) : '?';
    };
    return `${field('width')}×${field('height')} · ${field('range')} · ${field('gamut')} · ${field('format')}`;
  } catch {
    return identity;
  }
}
