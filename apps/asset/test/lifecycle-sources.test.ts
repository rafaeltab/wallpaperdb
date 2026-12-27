import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import { Lifecycle } from '../src/capabilities/lifecycle/index.js';
import { lifecycleSourceInspectionLayer } from '../src/source-lifecycle.js';
import { Sources } from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';
it(
  'composes owned Asset inspection with accepted Source membership rather than an empty snapshot',
  capabilityTests,
  async () => {
    const owner = { namespace: 'clerk', subject: 'owner' };
    const expected = {
      kind: 'found' as const,
      asset: {
        assetId: 'asset_one',
        assetType: 'wallpaper',
        sources: [],
        candidates: [],
        hasPendingCandidates: false,
        defaultSourceId: 'source_one',
        sourceSetRevision: '1',
        deliveryRevision: '1',
      },
    };
    const runtime = ManagedRuntime.make(
      lifecycleSourceInspectionLayer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(Lifecycle, {
              command: () => Effect.die('unused'),
              inspect: () => Effect.die('empty inspection must be replaced'),
              owned: () => Effect.die('unused'),
            }),
            Layer.succeed(Sources, {
              selectDefault: () => Effect.succeed({ kind: 'unavailable' }),
              withdraw: () => Effect.succeed({ kind: 'unavailable' }),
              list: (actualOwner, assetId) =>
                Effect.sync(() => {
                  expect(actualOwner).toEqual(owner);
                  expect(assetId).toBe('asset_one');
                  return expected;
                }),
              policy: () => Effect.die('unused'),
              create: () => Effect.die('unused'),
              status: () => Effect.die('unused'),
              upload: () => Effect.die('unused'),
              uploadTemporary: () => Effect.die('unused'),
              crop: () => Effect.die('unused'),
              accept: () => Effect.die('unused'),
              cancel: () => Effect.die('unused'),
              original: () => Effect.die('unused'),
              deliver: () => Effect.die('unused'),
            })
          )
        )
      )
    );
    try {
      expect(await runtime.runPromise(Lifecycle.use((s) => s.inspect(owner, 'asset_one')))).toEqual(
        expected
      );
    } finally {
      await runtime.dispose();
    }
  }
);
