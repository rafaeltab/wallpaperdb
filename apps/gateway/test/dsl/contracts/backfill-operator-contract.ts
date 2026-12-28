import { it } from 'vitest';
import { BackfillOperatorDriverDsl } from '../capability-dsls.js';
import type { BackfillOperatorDriverOptions } from '../drivers/backfill-drivers.js';
import type { BackfillOperatorDriver } from '../drivers/types.js';

export function backfillOperatorContract(
  acquire: (options?: BackfillOperatorDriverOptions) => Promise<BackfillOperatorDriver>
) {
  const withBackfill = async (
    options: BackfillOperatorDriverOptions | undefined,
    run: (operator: BackfillOperatorDriverDsl) => Promise<void>
  ) => {
    const operator = new BackfillOperatorDriverDsl(await acquire(options));
    try {
      await run(operator);
    } finally {
      await operator.close();
    }
  };

  it('reports initial backfill status for registered sources', async () => {
    await withBackfill({ required: ['profiles'] }, async (operator) => {
      await operator.expectStatus({
        catalogue: 'backfilling',
        backfills: [{ source: 'profiles', required: true, state: 'not-started' }],
      });
    });
  });

  it('starts a known source once and reports AlreadyRunning while it runs', async () => {
    await withBackfill({ required: [] }, async (operator) => {
      await operator.expectStarted('profiles');
      await operator.expectAlreadyRunning('profiles');
    });
  });

  it('reports UnknownSource for an unregistered source', async () => {
    await withBackfill({ required: [] }, async (operator) => {
      await operator.expectUnknownSource('unknown');
    });
  });
}
