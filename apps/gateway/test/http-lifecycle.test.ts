import { afterEach, describe, expect, it } from 'vitest';
import { buildProfile } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { within } from './dsl/protocols/change-signal.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './tags.js';

const profile = buildProfile('profile-lifecycle', 'lifecycle', {
  displayName: 'Lifecycle',
  createdAt: '2026-09-16T00:00:00.000Z',
  updatedAt: '2026-09-16T00:00:00.000Z',
});

afterEach(gatewayDsl.http.closeAll);

describe('HTTP request lifecycle', drivingAdapterIntegrationTests, () => {
  it('rejects excess GraphQL work before inspection or charging and recovers capacity after completion', async () => {
    const catalogue = gatewayDsl.http.heldCatalogue(profile);
    const release = catalogue.holdReads();
    const server = await gatewayDsl.http.liveServer(catalogue, {
      config: { graphqlMaxActive: 1 },
    });

    const pending = server.getProfileWithWallpapers(profile.id);
    await catalogue.reads.waitFor(1);

    const rejected = await server.postGraphql('invalid GraphQL');
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toMatchObject({
      errors: [{ extensions: { code: 'GATEWAY_OVERLOADED' } }],
    });
    expect(rejected.headers.get('x-ratelimit-cost-remaining')).toBeNull();
    expect((await server.get('/ready')).status).not.toBe(429);

    release();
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
    const catalogue = gatewayDsl.http.heldCatalogue(profile);
    catalogue.holdFirstRead();
    const server = await gatewayDsl.http.liveServer(catalogue, {
      config: { graphqlMaxActive: 1, graphqlDeadlineMs: 50, quotaCapacity: 2000 },
    });

    const timedOut = await server.getProfileWithWallpapers(profile.id);
    expect(timedOut.status).toBe(503);
    expect(await timedOut.json()).toMatchObject({
      errors: [{ extensions: { code: 'GATEWAY_OVERLOADED', reason: 'timeout' } }],
    });
    await catalogue.interruptions.waitFor(1);
    expect(catalogue.searches.value).toBe(0);

    let remainingAfterRecovery: number | undefined;
    await expect
      .poll(
        async () => {
          const response = await server.getProfileWithWallpapers(profile.id);
          await response.body?.cancel();
          if (response.status === 200) {
            const remaining = response.headers.get('x-ratelimit-cost-remaining');
            remainingAfterRecovery = remaining === null ? Number.NaN : Number(remaining);
          }
          return response.status;
        },
        { timeout: 2000, interval: 10 }
      )
      .toBe(200);
    expect(remainingAfterRecovery).toBeLessThan(
      Number(timedOut.headers.get('x-ratelimit-cost-remaining'))
    );
  });

  it.each(['disconnect', 'timeout'])(
    'holds a %s request slot until its cancellation finalizer settles',
    async (cause) => {
      const catalogue = gatewayDsl.http.heldCatalogue(profile);
      catalogue.holdFirstRead();
      const finishCleanup = catalogue.holdCleanup();
      const server = await gatewayDsl.http.liveServer(catalogue, {
        config: {
          graphqlMaxActive: 1,
          graphqlDeadlineMs: cause === 'timeout' ? 50 : 5000,
        },
      });
      const abort = new AbortController();
      const pending = server
        .getProfileWithWallpapers(profile.id, abort.signal)
        .catch((error: unknown) => error);
      try {
        await catalogue.reads.waitFor(1);
        if (cause === 'disconnect') {
          abort.abort();
          expect(await pending).toBeInstanceOf(Error);
        } else {
          const response = await pending;
          expect(response).toBeInstanceOf(Response);
          if (response instanceof Response) expect(response.status).toBe(503);
        }
        await catalogue.interruptions.waitFor(1);
        expect((await server.getProfileWithWallpapers(profile.id)).status).toBe(503);
        expect(catalogue.reads.value).toBe(1);
      } finally {
        finishCleanup();
      }
      await expect
        .poll(
          async () => {
            const response = await server.getProfileWithWallpapers(profile.id);
            await response.body?.cancel();
            return response.status;
          },
          { timeout: 2000, interval: 10 }
        )
        .toBe(200);
    }
  );

  it('limits each replica independently and keeps other HTTP routes available', async () => {
    const catalogue = gatewayDsl.http.heldCatalogue(profile);
    const release = catalogue.holdReads();
    const first = await gatewayDsl.http.liveServer(catalogue, { config: { graphqlMaxActive: 1 } });
    const second = await gatewayDsl.http.liveServer(gatewayDsl.http.heldCatalogue(profile), {
      config: { graphqlMaxActive: 1 },
    });
    const pending = first.getProfileWithWallpapers(profile.id);
    try {
      await catalogue.reads.waitFor(1);
      expect((await first.getProfileWithWallpapers(profile.id)).status).toBe(503);
      expect((await second.getProfileWithWallpapers(profile.id)).status).toBe(200);
      expect((await first.get('/health')).status).toBe(200);
    } finally {
      release();
      await pending;
    }
  });

  it('finishes a whole GraphQL response during shutdown grace, including later nested resolvers', async () => {
    const catalogue = gatewayDsl.http.heldCatalogue(profile);
    const release = catalogue.holdReads();
    const server = await gatewayDsl.http.liveServer(catalogue);

    const response = server.getProfileWithWallpapers(profile.id).then((res) => res.json());
    await catalogue.reads.waitFor(1);
    const stopped = server.close();
    await expect.poll(() => server.app.connectionsState.isShuttingDown).toBe(true);
    release();
    expect(await response).toEqual({
      data: { profile: { id: profile.id, wallpapers: { edges: [] } } },
    });
    expect(catalogue.searches.value).toBe(1);
    await stopped;
  });

  it('interrupts a blocked request and closes its socket after shutdown grace expires', async () => {
    const catalogue = gatewayDsl.http.heldCatalogue(profile);
    catalogue.holdReads();
    const server = await gatewayDsl.http.liveServer(catalogue, { shutdownTimeoutMs: 30 });

    const response = server
      .getProfileWithWallpapers(profile.id)
      .then((res) => res.json())
      .catch((error: unknown) => error);
    await catalogue.reads.waitFor(1);
    await within(1000, server.close());
    expect(catalogue.interruptions.value).toBe(1);
    expect(await response).toBeInstanceOf(Error);
  });

  it('interrupts abandoned work without refunding admitted cost', async () => {
    const catalogue = gatewayDsl.http.heldCatalogue(profile);
    catalogue.holdReads();
    const server = await gatewayDsl.http.liveServer(catalogue, { config: { quotaCapacity: 123 } });
    const abort = new AbortController();
    const response = server
      .getProfileWithWallpapers(profile.id, abort.signal)
      .catch((error: unknown) => error);
    await catalogue.reads.waitFor(1);
    abort.abort();
    expect(await response).toBeInstanceOf(Error);
    await catalogue.interruptions.waitFor(1);
    expect((await server.getProfileWithWallpapers(profile.id)).status).toBe(429);
    await server.close();
  });
});

describe('HTTP application startup', drivingAdapterUnitTests, () => {
  it('releases resources acquired before startup fails and preserves the original failure', async () => {
    const startup = gatewayDsl.http.controlledStartup();
    const failure = new Error('controlled startup failure');
    await expect(startup.failWith(failure)).rejects.toBe(failure);
    expect(startup.closed).toBe(true);
  });

  it('waits for acquired resources to close when dependency startup is cancelled', async () => {
    const startup = gatewayDsl.http.controlledStartup();
    const abort = new AbortController();
    let settled = false;
    const app = startup.hold(abort.signal);
    const result = app
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await startup.acquisitions.waitFor(1);
      abort.abort();
      await startup.closings.waitFor(1, 1000);
      expect(settled).toBe(false);
      startup.finishClosing();
      expect(await result).toBeInstanceOf(Error);
      expect(startup.closed).toBe(true);
    } finally {
      startup.finishClosing();
      startup.finishStartup();
      await app.then(
        (started) => started.close(),
        () => undefined
      );
    }
  });
});
