import { expect, it } from 'vitest';
import type { BackfillOperatorDriverOptions } from '../drivers/backfill-drivers.js';
import type { BackfillOperatorDriver } from '../drivers/types.js';

export function backfillOperatorContract(
  acquire: (options?: BackfillOperatorDriverOptions) => Promise<BackfillOperatorDriver>
) {
  const withBackfill = async (
    options: BackfillOperatorDriverOptions | undefined,
    run: (operator: BackfillOperatorDriver) => Promise<void>
  ) => {
    const operator = await acquire(options);
    try {
      await run(operator);
    } finally {
      await operator.close();
    }
  };

  it('reports initial backfill status for registered sources', async () => {
    await withBackfill({ required: ['profiles'] }, async (operator) => {
      expect(await operator.status()).toEqual({
        catalogue: 'backfilling',
        backfills: [{ source: 'profiles', required: true, state: 'not-started' }],
      });
    });
  });

  it('starts a known source once and reports AlreadyRunning while it runs', async () => {
    await withBackfill({ required: [] }, async (operator) => {
      expect(await operator.start('profiles')).toBe('Started');
      expect(await operator.start('profiles')).toBe('AlreadyRunning');
    });
  });

  it('reports UnknownSource for an unregistered source', async () => {
    await withBackfill({ required: [] }, async (operator) => {
      expect(await operator.start('unknown')).toBe('UnknownSource');
    });
  });
}
