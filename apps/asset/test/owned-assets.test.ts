import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import { Lifecycle, LifecycleStore, lifecycleLayer } from '../src/capabilities/lifecycle/index.js';
import { controlledLifecycle } from './fixtures/controlled-lifecycle.js';
import { capabilityTests } from './helpers/tags.js';

const application = {
  ownerNamespace: 'clerk',
  allowedOperations: ['create', 'delete'],
  allowedTypes: ['picture', 'wallpaper'],
};
async function withLifecycle(use: (service: Lifecycle['Service']) => Promise<void>) {
  const runtime = ManagedRuntime.make(
    lifecycleLayer({
      assetTypes: {},
      revision: 'revision-1',
      applications: {
        user: application,
        wallpaper: application,
        partner: { ...application, ownerNamespace: 'partner' },
      },
    }).pipe(Layer.provide(Layer.succeed(LifecycleStore, controlledLifecycle().port)))
  );
  try {
    await use(await runtime.runPromise(Lifecycle));
  } finally {
    await runtime.dispose();
  }
}
const create = (service: Lifecycle['Service'], commandId: string, creator = 'wallpaper') =>
  Effect.runPromise(
    service.command(
      creator,
      {
        operation: 'create',
        commandId,
        applicationReference: commandId,
        assetType: 'wallpaper',
        ownerSubject: 'user_ada',
        issuedAt: new Date(),
      },
      { occurrence: { source: 'https://test/app', id: commandId } }
    )
  );

describe('owned Asset listing', capabilityTests, () => {
  it('returns every Asset once across pages of one hundred', async () => {
    await withLifecycle(async (service) => {
      const created: (string | null)[] = [];
      for (let index = 0; index < 101; index++)
        created.push((await create(service, `create-${index}`)).assetId);

      const first = await Effect.runPromise(service.owned('user', 'user_ada'));
      expect(first.assets).toHaveLength(100);
      if (first.next === null) throw new Error('Expected a continuation');
      const second = await Effect.runPromise(service.owned('user', 'user_ada', first.next));
      expect(second.next).toBeNull();
      expect([...first.assets, ...second.assets].map((asset) => asset.id)).toEqual(created);
    });
  });

  it('ends without a continuation when the last page is exactly full', async () => {
    await withLifecycle(async (service) => {
      for (let index = 0; index < 100; index++) await create(service, `create-${index}`);
      const page = await Effect.runPromise(service.owned('user', 'user_ada'));
      expect(page.assets).toHaveLength(100);
      expect(page.next).toBeNull();
    });
  });

  it("reads only the calling application's Owner namespace", async () => {
    await withLifecycle(async (service) => {
      await create(service, 'partner-create', 'partner');
      expect((await Effect.runPromise(service.owned('user', 'user_ada'))).assets).toEqual([]);
      expect((await Effect.runPromise(service.owned('partner', 'user_ada'))).assets).toHaveLength(
        1
      );
    });
  });

  it('fails for an unknown application instead of reporting no Assets', async () => {
    await withLifecycle(async (service) => {
      await expect(Effect.runPromise(service.owned('unknown', 'user_ada'))).rejects.toThrow();
    });
  });
});
