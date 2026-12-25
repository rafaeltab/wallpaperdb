import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  ReannouncementHealth,
  reannouncementWorkerLayer,
} from '../src/adapters/announcements/index.js';
import {
  AnnouncementFailure,
  Reannouncement,
  type ReannouncementPort,
} from '../src/capabilities/announcements/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const failure = (operation: string) => new AnnouncementFailure({ operation, cause: null });
const working = (port: ReannouncementPort) => {
  const runtime = ManagedRuntime.make(
    reannouncementWorkerLayer({ pollMs: 1, shutdownTimeoutMs: 1000 }).pipe(
      Layer.provide(Layer.succeed(Reannouncement, port))
    )
  );
  return {
    healthy: () => runtime.runPromise(ReannouncementHealth.use((health) => health.check())),
    stop: () => runtime.dispose(),
  };
};

describe('the reannouncement worker', drivingAdapterUnitTests, () => {
  it('is unhealthy while pages fail and continues when they succeed again', async () => {
    let failing = true;
    let compared = 0;
    const worker = working({
      start: Effect.void,
      advance: () =>
        Effect.suspend(() => {
          if (failing) return Effect.fail(failure('reannounce'));
          compared++;
          return Effect.succeed(0);
        }),
    });
    try {
      await expect.poll(worker.healthy).toBe(false);
      failing = false;
      await expect.poll(worker.healthy).toBe(true);
      expect(compared).toBeGreaterThan(0);
    } finally {
      await worker.stop();
    }
  });

  it('does not start under a support it could not announce', async () => {
    let advanced = false;
    const worker = working({
      start: Effect.fail(failure('start-reannouncement')),
      advance: () =>
        Effect.sync(() => {
          advanced = true;
          return 0;
        }),
    });
    await expect(worker.healthy()).rejects.toThrow();
    await worker.stop();
    expect(advanced).toBe(false);
  });
});
