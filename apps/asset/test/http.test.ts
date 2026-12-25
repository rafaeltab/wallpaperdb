import { Effect, Layer } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { AvailabilityProbe, availabilityLayer } from '../src/capabilities/availability/index.js';
import { AssetDelivery, DeliveryUnavailable } from '../src/capabilities/delivery/index.js';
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
const empty: AssetDelivery = {
  picture: () => Effect.succeed({ _tag: 'NotFound' } as const),
};
const services = (delivery: AssetDelivery = empty) =>
  Layer.merge(health, Layer.succeed(AssetDelivery, delivery));

describe('Asset HTTP contract', drivingAdapterUnitTests, () => {
  it('streams current Profile picture bytes with immutable headers and removes legacy wallpaper route', async () => {
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 0 },
      services({
        picture: () =>
          Effect.succeed({
            _tag: 'Found',
            body: {
              close() {},
              async *[Symbol.asyncIterator]() {
                yield new Uint8Array([1, 2, 3]);
              },
            },
            mimeType: 'image/webp',
            fileSizeBytes: 3,
          }),
      })
    );
    try {
      const result = await app.inject('/profile-pictures/pic_1');
      expect(result.statusCode).toBe(200);
      expect(result.rawPayload).toEqual(Buffer.from([1, 2, 3]));
      expect(result.headers).toMatchObject({
        'content-type': 'image/webp',
        'content-length': '3',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      const legacy = await app.inject('/wallpapers/wallpaper_1');
      expect(legacy.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

it.each(['GET', 'HEAD'] as const)(
  'checks Profile authority through the capability for %s and never caches absence',
  drivingAdapterUnitTests,
  async (method) => {
    const pictures: string[] = [];
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 0 },
      services({
        picture: (id) => {
          pictures.push(id);
          return Effect.succeed({ _tag: 'NotFound' });
        },
      })
    );
    try {
      const result = await app.inject({ method, url: '/profile-pictures/pic_1' });
      expect(pictures).toEqual(['pic_1']);
      expect(result.statusCode).toBe(404);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.headers['content-type']).toContain('application/problem+json');
    } finally {
      await app.close();
    }
  }
);

it('hides technical failures for profile pictures', drivingAdapterUnitTests, async () => {
  const app = await createHttpApp(
    { nodeEnv: 'test', port: 0 },
    services({
      picture: () =>
        Effect.fail(
          new DeliveryUnavailable({
            operation: 'storage',
            cause: new Error('private-storage-key secret-token'),
          })
        ),
    })
  );
  try {
    const result = await app.inject('/profile-pictures/p1');
    expect(result.statusCode).toBe(503);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json().type).toMatch(
      /^https:\/\/github\.com\/rafaeltab\/wallpaperdb\/blob\/main\/docs\/problems\//
    );
    expect(result.body).not.toContain('private-storage-key');
    expect(result.body).not.toContain('secret-token');
  } finally {
    await app.close();
  }
});

it('hides defects', drivingAdapterUnitTests, async () => {
  const app = await createHttpApp(
    { nodeEnv: 'test', port: 0 },
    services({
      picture: () => Effect.die(new Error('private programmer detail')),
    })
  );
  try {
    const defect = await app.inject('/profile-pictures/p1');
    expect(defect.statusCode).toBe(500);
    expect(defect.json().type).toContain('/generic-server.md');
    expect(defect.body).not.toContain('private programmer detail');
  } finally {
    await app.close();
  }
});

it(
  'interrupts capability work when the requesting client disconnects',
  drivingAdapterIntegrationTests,
  async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let wasStopped = false;
    const app = await createHttpApp(
      { nodeEnv: 'test', port: 0 },
      services({
        picture: () =>
          Effect.sync(started).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                wasStopped = true;
              })
            )
          ),
      })
    );
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const controller = new AbortController();
      const response = fetch(`${address}/profile-pictures/p1`, {
        signal: controller.signal,
      }).catch(() => undefined);
      await running;
      controller.abort();
      await response;
      await expect.poll(() => wasStopped, { timeout: 1000 }).toBe(true);
    } finally {
      await app.close();
    }
  }
);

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
      services({
        picture: () =>
          Effect.sync(started).pipe(
            Effect.andThen(Effect.promise(() => pending)),
            Effect.as({ _tag: 'NotFound' } as const)
          ),
      })
    );
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = fetch(`${address}/profile-pictures/p1`);
      // Attach rejection immediately so a premature socket close is also reported by the assertion.
      const outcome = response.then(
        (result) => result.status,
        () => 0
      );
      await running;
      const shutdown = app.close();
      await vi.waitFor(() => expect(app.connectionsState.isShuttingDown).toBe(true));
      finish();
      expect(await outcome).toBe(404);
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
      AssetDelivery,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released = true;
          })
        );
        return AssetDelivery.of({
          picture: () =>
            Effect.sync(started).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  stopped = true;
                })
              )
            ),
        });
      })
    );
    const app = await createHttpApp({ nodeEnv: 'test', port: 0 }, Layer.merge(health, owned), {
      shutdownTimeoutMs: 50,
    });
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = fetch(`${address}/profile-pictures/p1`).catch(() => undefined);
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
