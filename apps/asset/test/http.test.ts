import { Effect, Layer } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  Availability,
  AvailabilityProbe,
  availabilityLayer,
} from '../src/capabilities/availability/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './helpers/tags.js';

const health = availabilityLayer.pipe(
  Layer.provide(
    Layer.succeed(AvailabilityProbe, {
      inspect: () =>
        Effect.succeed({ database: true, s3: true, nats: true, consumer: true, otel: true }),
    })
  )
);

describe('Asset HTTP contract', drivingAdapterUnitTests, () => {
  it('returns 404 for retired legacy wallpaper and Profile picture routes', async () => {
    const app = await createHttpApp({ nodeEnv: 'test', port: 0 }, health);
    try {
      expect((await app.inject('/profile-pictures/pic_1')).statusCode).toBe(404);
      expect((await app.inject('/wallpapers/wallpaper_1')).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

it(
  'lets an in-flight response complete after shutdown starts',
  drivingAdapterIntegrationTests,
  async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 0 },
      Layer.succeed(Availability, {
        health: () =>
          Effect.sync(started).pipe(
            Effect.andThen(Effect.promise(() => pending)),
            Effect.as({
              status: 'healthy' as const,
              checks: { database: true, s3: true, nats: true, consumer: true, otel: true },
              timestamp: '2026-01-01T00:00:00.000Z',
              totalDurationMs: 0,
            })
          ),
        ready: () => Effect.succeed({ ready: true, timestamp: '2026-01-01T00:00:00.000Z' }),
      })
    );
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = fetch(`${address}/health`);
      const outcome = response.then(
        (result) => result.status,
        () => 0
      );
      await running;
      const shutdown = app.close();
      await vi.waitFor(() => expect(app.connectionsState.isShuttingDown).toBe(true));
      finish();
      expect(await outcome).toBe(200);
      await shutdown;
    } finally {
      finish();
      await app.close();
    }
  }
);

it(
  'interrupts a stalled request at the shutdown deadline and releases its scoped services',
  drivingAdapterIntegrationTests,
  async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let stopped = false;
    let released = false;
    const owned = Layer.effect(
      Availability,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released = true;
          })
        );
        return Availability.of({
          health: () =>
            Effect.sync(started).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  stopped = true;
                })
              )
            ),
          ready: () => Effect.succeed({ ready: true, timestamp: '2026-01-01T00:00:00.000Z' }),
        });
      })
    );
    const app = await createHttpApp({ nodeEnv: 'test', port: 0 }, owned, {
      shutdownTimeoutMs: 50,
    });
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = fetch(`${address}/health`).catch(() => undefined);
      await running;
      const start = performance.now();
      await app.close();
      await response;
      expect(performance.now() - start).toBeLessThan(1000);
      expect(stopped).toBe(true);
      expect(released).toBe(true);
    } finally {
      await app.close();
    }
  }
);
