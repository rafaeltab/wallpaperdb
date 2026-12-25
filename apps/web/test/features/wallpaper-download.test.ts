import { expect, it, vi } from 'vitest';
import { downloadOriginal } from '@/features/wallpaper-details';
import { capabilityTests } from '../helpers/tags';

it.each([
  ['inline; filename="asset_1.png"', 'asset_1.png'],
  [null, 'wallpaper'],
])(
  'saves the delivered original under the name in %s',
  capabilityTests,
  async (disposition, filename) => {
    const save = vi.fn();
    const fetchOriginal = vi.fn(async () => ({ payload: 'bytes', disposition }));
    await downloadOriginal('/assets/asset_1', { fetchOriginal, save });
    expect(fetchOriginal).toHaveBeenCalledExactlyOnceWith('/assets/asset_1');
    expect(save).toHaveBeenCalledExactlyOnceWith('bytes', filename);
  }
);
