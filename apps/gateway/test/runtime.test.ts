import { Deferred, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { Admission } from '../src/capabilities/admission/index.js';
import { httpDsl } from './dsl/http.js';
import { functionalDetailTests } from './helpers/tags.js';

describe('HTTP execution ownership', functionalDetailTests, () => {
  it('interrupts an in-flight request and runs its finalizer when its runtime closes', async () => {
    const runtime = await httpDsl.executionRuntime(httpDsl.minimalServices());
    const started = Deferred.makeUnsafe<void>();
    let released = false;

    const result = runtime.execution.run(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(
          Effect.sync(() => {
            released = true;
          })
        )
      )
    );
    const rejected = (async () => {
      await expect(result).rejects.toThrow();
    })();
    await Effect.runPromise(Deferred.await(started));
    await runtime.dispose();
    await rejected;
    expect(released).toBe(true);
  });

  it('cancels abandoned requests without disposing services used by other requests', async () => {
    const runtime = await httpDsl.executionRuntime(httpDsl.minimalServices());
    try {
      const controller = new AbortController();
      let cancelled = false;
      const pending = runtime.execution.run(
        Effect.never.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              cancelled = true;
            })
          )
        ),
        { signal: controller.signal }
      );
      const rejected = (async () => {
        await expect(pending).rejects.toThrow();
      })();
      controller.abort();
      await rejected;
      expect(cancelled).toBe(true);

      expect(
        await runtime.execution.run(
          Admission.use((admission) => admission.admit('a', { _tag: 'Valid', cost: 1 }))
        )
      ).toMatchObject({ _tag: 'Allowed' });
    } finally {
      await runtime.dispose();
    }
  });
});
