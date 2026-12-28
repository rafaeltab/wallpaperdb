import { Deferred, Effect, Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { Catalogue } from '../src/capabilities/catalogue/index.js';
import { createHttpApp } from '../src/http/index.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import { EmptyCatalogue, httpConfig, httpTestLayer } from './dsl/protocols/http-fixture.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './tags.js';

const profile = buildProfile('profile-lifecycle', 'lifecycle', {
  displayName: 'Lifecycle',
  createdAt: '2026-09-16T00:00:00.000Z',
  updatedAt: '2026-09-16T00:00:00.000Z',
});

afterEach(gatewayDsl.http.closeAll);

describe('HTTP request lifecycle', drivingAdapterIntegrationTests, () => {
  it('rejects excess GraphQL work before inspection or charging and recovers capacity after completion', async () => {
    const release = Deferred.makeUnsafe<void>();
    let entered = false;
    const read = Effect.sync(() => {
      entered = true;
    }).pipe(Effect.andThen(Deferred.await(release)), Effect.as(profile));
    const server = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(read),
      {
        config: { graphqlMaxActive: 1 },
      }
    );

    const pending = server.getProfileWithWallpapers(profile.id);
    await expect.poll(() => entered).toBe(true);

    const rejected = await server.postGraphql('invalid GraphQL');
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toMatchObject({
      errors: [{ extensions: { code: 'GATEWAY_OVERLOADED' } }],
    });
    expect(rejected.headers.get('x-ratelimit-cost-remaining')).toBeNull();
    expect((await server.get('/ready')).status).not.toBe(429);

    await Effect.runPromise(Deferred.succeed(release, undefined));
    const first = await pending;
    expect(first.status).toBe(200);
    await first.json();

    const next = await server.getProfileWithWallpapers(profile.id);
    expect(next.status).toBe(200);
    expect(
      Number(first.headers.get('x-ratelimit-cost-remaining')) -
        Number(next.headers.get('x-ratelimit-cost-remaining'))
    ).toBeLessThan(100);
  });

  it('times out underlying work, keeps its charge and recovers after cancellation cleanup', async () => {
    let interrupted = false;
    let reads = 0;
    let searched = false;
    const read = Effect.suspend(() => {
      reads++;
      return reads === 1
        ? Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              })
            )
          )
        : Effect.succeed(profile);
    });
    const server = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(read, () => {
        searched = true;
      }),
      { config: { graphqlMaxActive: 1, graphqlDeadlineMs: 50, quotaCapacity: 2000 } }
    );

    const timedOut = await server.getProfileWithWallpapers(profile.id);
    expect(timedOut.status).toBe(503);
    expect(await timedOut.json()).toMatchObject({
      errors: [{ extensions: { code: 'GATEWAY_OVERLOADED', reason: 'timeout' } }],
    });
    await expect.poll(() => interrupted).toBe(true);
    expect(searched).toBe(false);

    const next = await server.getProfileWithWallpapers(profile.id);
    expect(next.status).toBe(200);
    expect(Number(next.headers.get('x-ratelimit-cost-remaining'))).toBeLessThan(
      Number(timedOut.headers.get('x-ratelimit-cost-remaining'))
    );
  });

  it.each(['disconnect', 'timeout'])(
    'holds a %s request slot until its cancellation finalizer settles',
    async (cause) => {
      const cleanup = Deferred.makeUnsafe<void>();
      let entered = false;
      let cancelling = false;
      let calls = 0;
      const read = Effect.suspend(() => {
        calls++;
        if (calls > 1) return Effect.succeed(profile);
        entered = true;
        return Effect.never.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              cancelling = true;
            }).pipe(Effect.andThen(Deferred.await(cleanup)))
          )
        );
      });
      const server = await gatewayDsl.http.liveServer(
        gatewayDsl.http.controlledProfileCatalogue(read),
        {
          config: {
            graphqlMaxActive: 1,
            graphqlDeadlineMs: cause === 'timeout' ? 50 : 5000,
          },
        }
      );
      const abort = new AbortController();
      const pending = server
        .getProfileWithWallpapers(profile.id, abort.signal)
        .catch((error: unknown) => error);
      try {
        await expect.poll(() => entered).toBe(true);
        if (cause === 'disconnect') {
          abort.abort();
          expect(await pending).toBeInstanceOf(Error);
        } else {
          const response = await pending;
          expect(response).toBeInstanceOf(Response);
          if (response instanceof Response) expect(response.status).toBe(503);
        }
        await expect.poll(() => cancelling).toBe(true);
        expect((await server.getProfileWithWallpapers(profile.id)).status).toBe(503);
        expect(calls).toBe(1);
      } finally {
        await Effect.runPromise(Deferred.succeed(cleanup, undefined));
      }
      await expect
        .poll(async () => (await server.getProfileWithWallpapers(profile.id)).status)
        .toBe(200);
    }
  );

  it('limits each replica independently and keeps other HTTP routes available', async () => {
    const release = Deferred.makeUnsafe<void>();
    let entered = false;
    const first = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(
        Effect.sync(() => {
          entered = true;
        }).pipe(Effect.andThen(Deferred.await(release)), Effect.as(profile))
      ),
      { config: { graphqlMaxActive: 1 } }
    );
    const second = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(Effect.succeed(profile)),
      { config: { graphqlMaxActive: 1 } }
    );
    const pending = first.getProfileWithWallpapers(profile.id);
    try {
      await expect.poll(() => entered).toBe(true);
      expect((await first.getProfileWithWallpapers(profile.id)).status).toBe(503);
      expect((await second.getProfileWithWallpapers(profile.id)).status).toBe(200);
      expect((await first.get('/health')).status).toBe(200);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await pending;
    }
  });

  it('finishes a whole GraphQL response during shutdown grace, including later nested resolvers', async () => {
    const release = Effect.runSync(Deferred.make<void>());
    let entered = false;
    let searched = false;
    const read = Effect.sync(() => {
      entered = true;
    }).pipe(Effect.andThen(Deferred.await(release)), Effect.as(profile));
    const server = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(read, () => {
        searched = true;
      })
    );

    const response = server.getProfileWithWallpapers(profile.id).then((res) => res.json());
    await expect.poll(() => entered).toBe(true);
    const stopped = server.close();
    await expect.poll(() => server.app.connectionsState.isShuttingDown).toBe(true);
    await Effect.runPromise(Deferred.succeed(release, undefined));
    expect(await response).toEqual({
      data: { profile: { id: profile.id, wallpapers: { edges: [] } } },
    });
    expect(searched).toBe(true);
    await stopped;
  });

  it('interrupts a blocked request and closes its socket after shutdown grace expires', async () => {
    let entered = false;
    let interrupted = false;
    const read = Effect.sync(() => {
      entered = true;
    }).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          interrupted = true;
        })
      )
    );
    const server = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(read),
      {
        shutdownTimeoutMs: 30,
      }
    );

    const response = server
      .getProfileWithWallpapers(profile.id)
      .then((res) => res.json())
      .catch((error: unknown) => error);
    await expect.poll(() => entered).toBe(true);
    let stopped = false;
    const shutdown = server.close().then(() => {
      stopped = true;
    });
    await expect.poll(() => stopped, { timeout: 1000 }).toBe(true);
    await shutdown;
    expect(interrupted).toBe(true);
    expect(await response).toBeInstanceOf(Error);
  });

  it('interrupts abandoned work without refunding admitted cost', async () => {
    let entered = false;
    let interrupted = false;
    const read = Effect.sync(() => {
      entered = true;
    }).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          interrupted = true;
        })
      )
    );
    const server = await gatewayDsl.http.liveServer(
      gatewayDsl.http.controlledProfileCatalogue(read),
      {
        config: { quotaCapacity: 123 },
      }
    );
    const abort = new AbortController();
    const response = server
      .getProfileWithWallpapers(profile.id, abort.signal)
      .catch((error: unknown) => error);
    await expect.poll(() => entered).toBe(true);
    abort.abort();
    expect(await response).toBeInstanceOf(Error);
    await expect.poll(() => interrupted).toBe(true);
    expect((await server.getProfileWithWallpapers(profile.id)).status).toBe(429);
    await server.close();
  });
});

describe('HTTP application startup', drivingAdapterUnitTests, () => {
  it('releases resources acquired before startup fails and preserves the original failure', async () => {
    let released = false;
    const failure = new Error('controlled startup failure');
    const catalogue = Layer.effect(
      Catalogue,
      Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.void, () =>
          Effect.sync(() => {
            released = true;
          })
        );
        return yield* Effect.fail(failure);
      })
    );
    await expect(
      createHttpApp(httpConfig, httpTestLayer().pipe(Layer.provideMerge(catalogue)))
    ).rejects.toBe(failure);
    expect(released).toBe(true);
  });

  it('waits for acquired resources to close when dependency startup is cancelled', async () => {
    const release = Effect.runSync(Deferred.make<void>());
    const finishCleanup = Effect.runSync(Deferred.make<void>());
    const abort = new AbortController();
    let entered = false;
    let closing = false;
    let closed = false;
    let settled = false;
    const catalogue = Layer.effect(
      Catalogue,
      Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.void, () =>
          Effect.gen(function* () {
            closing = true;
            yield* Deferred.await(finishCleanup);
            closed = true;
          })
        );
        entered = true;
        yield* Deferred.await(release);
        return new EmptyCatalogue();
      })
    );
    const startup = createHttpApp(httpConfig, httpTestLayer().pipe(Layer.provideMerge(catalogue)), {
      signal: abort.signal,
    });
    const result = startup
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await expect.poll(() => entered).toBe(true);
      abort.abort();
      await expect.poll(() => closing, { timeout: 1000 }).toBe(true);
      expect(settled).toBe(false);
      await Effect.runPromise(Deferred.succeed(finishCleanup, undefined));
      expect(await result).toBeInstanceOf(Error);
      expect(closed).toBe(true);
    } finally {
      await Effect.runPromise(Deferred.succeed(finishCleanup, undefined));
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await startup.then(
        (app) => app.close(),
        () => undefined
      );
    }
  });
});
