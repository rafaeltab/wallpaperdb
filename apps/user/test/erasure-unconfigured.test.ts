import { Effect, Metric } from 'effect';
import { expect, it } from 'vitest';
import { unconfiguredErasureCommandsLayer } from '../src/adapters/erasure/index.js';
import { ErasureCommands } from '../src/capabilities/erasure/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

it(
  'reports both services unhealthy while erasures wait for their configuration',
  drivenAdapterUnitTests,
  async () => {
    const snapshots = await Effect.runPromise(
      Effect.gen(function* () {
        for (const target of ['assets', 'wallpapers'] as const)
          yield* ErasureCommands.use((commands) =>
            commands.send({
              id: 'erase_1',
              target,
              profileId: 'owner',
              correlationId: 'erasure_1',
              attempts: 0,
              trace: { traceParent: null, traceState: null },
            })
          ).pipe(Effect.flip);
        return yield* Metric.snapshot;
      }).pipe(Effect.provide(unconfiguredErasureCommandsLayer))
    );
    for (const dependency of ['erasure-assets', 'erasure-wallpapers'])
      expect(snapshots).toContainEqual(
        expect.objectContaining({
          id: 'user.dependency.last_operation_healthy',
          attributes: { dependency },
          state: expect.objectContaining({ value: 0 }),
        })
      );
  }
);
