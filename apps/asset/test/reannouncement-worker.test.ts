import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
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
const working = (port: ReannouncementPort, logger: Layer.Layer<never> = Layer.empty) => {
  const runtime = ManagedRuntime.make(
    reannouncementWorkerLayer({ pollMs: 1, shutdownTimeoutMs: 1000 }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(Reannouncement, port), logger))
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
      finished: Effect.succeed(false),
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

  it('reports once that every Asset has been compared', async () => {
    const reported: unknown[] = [];
    let pages = 2;
    let idle = 0;
    let checks = 0;
    const worker = working(
      {
        start: Effect.void,
        advance: () =>
          Effect.sync(() => {
            if (pages > 0) return pages--;
            idle++;
            return 0;
          }),
        finished: Effect.sync(() => ++checks > 2),
      },
      Logger.layer([Logger.make(({ message }) => reported.push(message))])
    );
    try {
      expect(await worker.healthy()).toBe(true);
      const end = [['Every Asset has been compared with its last announcement']];
      await expect.poll(() => reported).toEqual(end);
      expect(pages).toBe(0);
      const polled = idle;
      await expect.poll(() => idle).toBeGreaterThan(polled + 2);
      expect(reported).toEqual(end);
      expect(checks).toBe(3);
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
      finished: Effect.succeed(false),
    });
    await expect(worker.healthy()).rejects.toThrow();
    await worker.stop();
    expect(advanced).toBe(false);
  });
});
