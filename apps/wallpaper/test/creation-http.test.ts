import Fastify from 'fastify';
import { Effect, Layer, Metric } from 'effect';
import { expect, it } from 'vitest';
import {
  Creation,
  WorkflowHealth,
  CreatorAuthentication,
  WorkflowFailure,
} from '../src/capabilities/creation/index.js';
import { registerCreationHttp } from '../src/http/index.js';
import { drivingAdapterIntegrationTests, drivingAdapterUnitTests } from './helpers/tags.js';
it(
  'uses verified Creator identity, returns durable progress and hides private workflow fields',
  drivingAdapterUnitTests,
  async () => {
    const calls: unknown[] = [];
    const services = Layer.merge(
      Layer.succeed(CreatorAuthentication, {
        verify: (authorization) =>
          Effect.succeed(
            authorization === 'Bearer valid' ? { namespace: 'authors', subject: 'creator' } : null
          ),
      }),
      Layer.succeed(Creation, {
        listPublished: () => Effect.succeed([]),
        list: () => Effect.succeed([]),
        begin: (owner, key) => {
          calls.push({ owner, key });
          return Effect.succeed({
            kind: 'wallpaper',
            wallpaper: {
              id: 'wallpaper-1',
              owner,
              key,
              commandId: 'private-command',
              creationEventId: 'private-event',
              createdAt: '2026-10-22T00:00:00.000Z',
              state: 'creating-asset',
              assetId: null,
              intent: null,
              sourceId: null,
              initialAnalysisSourceId: null,
              version: 0,
            },
          });
        },
        get: () => Effect.succeed({ kind: 'unavailable' }),
        expectSource: () => Effect.succeed({ kind: 'conflict' }),
        assetResult: () => Effect.succeed('ignored'),
        sourceAccepted: () => Effect.succeed('ignored'),
      })
    );
    const app = Fastify();
    await registerCreationHttp(
      app,
      services.pipe(
        Layer.merge(Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }))
      )
    );
    try {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/wallpapers',
            headers: { 'idempotency-key': 'request-1' },
            payload: {},
          })
        ).statusCode
      ).toBe(401);
      const response = await app.inject({
        method: 'POST',
        url: '/wallpapers',
        headers: { authorization: 'Bearer valid', 'idempotency-key': 'request-1' },
        payload: {},
      });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({
        wallpaperId: 'wallpaper-1',
        state: 'creating-asset',
        assetId: null,
        sourceId: null,
        createdAt: '2026-10-22T00:00:00.000Z',
      });
      expect(
        (
          await app.inject({ url: '/wallpapers', headers: { authorization: 'Bearer valid' } })
        ).json()
      ).toEqual({ wallpapers: [] });
      expect(calls).toEqual([
        { owner: { namespace: 'authors', subject: 'creator' }, key: 'request-1' },
      ]);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/wallpapers',
            headers: { authorization: 'Bearer valid', 'idempotency-key': 'key' },
            payload: { userId: 'attacker' },
          })
        ).statusCode
      ).toBe(400);
      const missing = await app.inject({
        url: '/wallpapers/missing',
        headers: { authorization: 'Bearer valid' },
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers['content-type']).toContain('application/problem+json');
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/wallpapers/wallpaper-1/first-source',
            headers: { authorization: 'Bearer valid' },
            payload: { candidateId: 'candidate', intentId: 'intent' },
          })
        ).statusCode
      ).toBe(409);
    } finally {
      await app.close();
    }
  }
);
it(
  'reports infrastructure failure safely as retryable unavailability',
  drivingAdapterUnitTests,
  async () => {
    const app = Fastify();
    await registerCreationHttp(
      app,
      Layer.merge(
        Layer.succeed(CreatorAuthentication, {
          verify: () => Effect.succeed({ namespace: 'authors', subject: 'creator' }),
        }),
        Layer.succeed(Creation, {
          listPublished: () => Effect.succeed([]),
          list: () => Effect.succeed([]),
          begin: () =>
            Effect.fail(
              new WorkflowFailure({ operation: 'private-secret', cause: new Error('password') })
            ),
          get: () => Effect.succeed({ kind: 'unavailable' }),
          expectSource: () => Effect.succeed({ kind: 'unavailable' }),
          assetResult: () => Effect.succeed('ignored'),
          sourceAccepted: () => Effect.succeed('ignored'),
        })
      ).pipe(Layer.merge(Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) })))
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/wallpapers',
        headers: { 'idempotency-key': 'key' },
        payload: {},
      });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toMatch(/private-secret|password/);
    } finally {
      await app.close();
    }
  }
);

it('refuses creation for an erased contributor as gone', drivingAdapterUnitTests, async () => {
  const app = Fastify();
  await registerCreationHttp(
    app,
    Layer.mergeAll(
      Layer.succeed(CreatorAuthentication, {
        verify: () => Effect.succeed({ namespace: 'authors', subject: 'creator' }),
      }),
      Layer.succeed(Creation, {
        listPublished: () => Effect.succeed([]),
        list: () => Effect.succeed([]),
        begin: () => Effect.succeed({ kind: 'contributor-erased' }),
        get: () => Effect.succeed({ kind: 'unavailable' }),
        expectSource: () => Effect.succeed({ kind: 'unavailable' }),
        assetResult: () => Effect.succeed('ignored'),
        sourceAccepted: () => Effect.succeed('ignored'),
      }),
      Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) })
    )
  );
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/wallpapers',
      headers: { 'idempotency-key': 'key' },
      payload: {},
    });
    expect(response.statusCode).toBe(410);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toEqual({
      status: 410,
      title: 'contributor erased',
      type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/contributor-erased.md',
    });
  } finally {
    await app.close();
  }
});

it.each([
  {
    authorization: undefined,
    status: 401,
    problem: 'unauthorized',
    title: 'unauthorized',
    listCalls: 0,
  },
  {
    authorization: 'Bearer valid',
    status: 503,
    problem: 'service-unavailable',
    title: 'service unavailable',
    listCalls: 1,
  },
])(
  'returns a no-store $status problem for a failed wallpaper list',
  drivingAdapterUnitTests,
  async (scenario) => {
    let listCalls = 0;
    const app = Fastify();
    await registerCreationHttp(
      app,
      Layer.mergeAll(
        Layer.succeed(CreatorAuthentication, {
          verify: (authorization) =>
            Effect.succeed(
              authorization === 'Bearer valid' ? { namespace: 'authors', subject: 'creator' } : null
            ),
        }),
        Layer.succeed(Creation, {
          listPublished: () => Effect.succeed([]),
          list: () => {
            listCalls++;
            return Effect.fail(
              new WorkflowFailure({
                operation: 'list',
                cause: new Error('private storage failure'),
              })
            );
          },
          begin: () => Effect.succeed({ kind: 'unavailable' }),
          get: () => Effect.succeed({ kind: 'unavailable' }),
          expectSource: () => Effect.succeed({ kind: 'unavailable' }),
          assetResult: () => Effect.succeed('ignored'),
          sourceAccepted: () => Effect.succeed('ignored'),
        }),
        Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) })
      )
    );
    try {
      const response = await app.inject({
        url: '/wallpapers',
        headers: scenario.authorization ? { authorization: scenario.authorization } : {},
      });

      expect(response.statusCode).toBe(scenario.status);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json()).toEqual({
        status: scenario.status,
        title: scenario.title,
        type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${scenario.problem}.md`,
      });
      expect(listCalls).toBe(scenario.listCalls);
    } finally {
      await app.close();
    }
  }
);

it(
  'translates bounded list continuations using the verified owner and rejects malformed cursors',
  drivingAdapterUnitTests,
  async () => {
    const owner = { namespace: 'authors', subject: 'creator' };
    const calls: unknown[] = [];
    const wallpaper = {
      id: 'wlp_last',
      owner,
      key: 'private',
      commandId: 'private',
      creationEventId: 'private',
      createdAt: '2026-10-22T00:00:00.000Z',
      state: 'awaiting-source' as const,
      assetId: 'asset',
      intent: null,
      sourceId: null,
      initialAnalysisSourceId: null,
      version: 0,
    };
    const app = Fastify();
    await registerCreationHttp(
      app,
      Layer.mergeAll(
        Layer.succeed(CreatorAuthentication, { verify: () => Effect.succeed(owner) }),
        Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
        Layer.succeed(Creation, {
          listPublished: () => Effect.succeed([]),
          list: (principal, before) => {
            calls.push({ principal, before });
            return Effect.succeed(
              before ? [wallpaper] : Array.from({ length: 100 }, () => wallpaper)
            );
          },
          begin: () => Effect.succeed({ kind: 'unavailable' }),
          get: () => Effect.succeed({ kind: 'unavailable' }),
          expectSource: () => Effect.succeed({ kind: 'unavailable' }),
          assetResult: () => Effect.succeed('ignored'),
          sourceAccepted: () => Effect.succeed('ignored'),
        })
      )
    );
    try {
      const first = await app.inject({ url: '/wallpapers' });
      const cursor = '2026-10-22T00:00:00.000Z~wlp_last';
      expect(first.json().nextCursor).toBe(cursor);
      const second = await app.inject({ url: `/wallpapers?cursor=${encodeURIComponent(cursor)}` });
      expect(second.json().wallpapers).toHaveLength(1);
      expect(second.json().nextCursor).toBeUndefined();
      expect(calls).toEqual([
        { principal: owner, before: undefined },
        { principal: owner, before: { createdAt: wallpaper.createdAt, id: wallpaper.id } },
      ]);
      for (const invalid of ['bad', 'x'.repeat(300), '2026-99-99T00:00:00.000Z~wlp_last'])
        expect(
          (await app.inject({ url: `/wallpapers?cursor=${encodeURIComponent(invalid)}` }))
            .statusCode
        ).toBe(400);
      expect(calls).toHaveLength(2);
    } finally {
      await app.close();
    }
  }
);

it.each([
  { stage: 'authentication', lifetime: 'disconnect' },
  { stage: 'list', lifetime: 'disconnect' },
  { stage: 'list', lifetime: 'shutdown' },
] as const)(
  'releases pending $stage work on real HTTP list $lifetime',
  { ...drivingAdapterIntegrationTests, timeout: 10000 },
  async ({ stage, lifetime }) => {
    let entered = false;
    let released = false;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const pending = Effect.promise(() => gate).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          released = true;
        })
      )
    );
    const owner = { namespace: 'authors', subject: 'creator' };
    const app = Fastify();
    await registerCreationHttp(
      app,
      Layer.mergeAll(
        Layer.succeed(CreatorAuthentication, {
          verify: () =>
            stage === 'authentication'
              ? Effect.sync(() => {
                  entered = true;
                }).pipe(Effect.andThen(pending), Effect.as(owner))
              : Effect.succeed(owner),
        }),
        Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
        Layer.succeed(Creation, {
          listPublished: () => Effect.succeed([]),
          list: () =>
            Effect.sync(() => {
              entered = true;
            }).pipe(Effect.andThen(pending), Effect.as([])),
          begin: () => Effect.succeed({ kind: 'unavailable' }),
          get: () => Effect.succeed({ kind: 'unavailable' }),
          expectSource: () => Effect.succeed({ kind: 'unavailable' }),
          assetResult: () => Effect.succeed('ignored'),
          sourceAccepted: () => Effect.succeed('ignored'),
        })
      )
    );
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const response = fetch(`${address}/wallpapers`, {
      signal: controller.signal,
      headers: { connection: 'close' },
    }).then(
      (response) => response.text(),
      () => null
    );
    try {
      await expect.poll(() => entered).toBe(true);
      if (lifetime === 'disconnect') {
        controller.abort();
        await response;
        await expect.poll(() => released, { timeout: 1000 }).toBe(true);
      } else {
        const closing = app.close();
        await expect.poll(() => released, { timeout: 6500 }).toBe(true);
        await closing;
        await response;
      }
    } finally {
      controller.abort();
      finish();
      await response;
      await app.close();
    }
  }
);

it(
  'records upload request and duration metrics for wallpaper creation steps',
  drivingAdapterUnitTests,
  async () => {
    const registry = new Map();
    const app = Fastify();
    await registerCreationHttp(
      app,
      Layer.mergeAll(
        Layer.succeed(Metric.MetricRegistry, registry),
        Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
        Layer.succeed(CreatorAuthentication, {
          verify: () => Effect.succeed({ namespace: 'authors', subject: 'creator' }),
        }),
        Layer.succeed(Creation, {
          list: () => Effect.succeed([]),
          listPublished: () => Effect.succeed([]),
          begin: (owner, key) =>
            key === 'fail'
              ? Effect.fail(new WorkflowFailure({ operation: 'begin', cause: 'boom' }))
              : Effect.succeed({
                  kind: 'wallpaper',
                  wallpaper: {
                    id: 'wallpaper-1',
                    owner,
                    key,
                    commandId: 'cmd-1',
                    creationEventId: 'evt-1',
                    createdAt: '2026-10-22T00:00:00.000Z',
                    state: 'creating-asset',
                    version: 1,
                    assetId: null,
                    intent: null,
                    sourceId: null,
                    initialAnalysisSourceId: null,
                  },
                }),
          get: () => Effect.succeed({ kind: 'unavailable' }),
          expectSource: () => Effect.succeed({ kind: 'conflict' }),
          assetResult: () => Effect.succeed('ignored'),
          sourceAccepted: () => Effect.succeed('ignored'),
        })
      )
    );
    try {
      await app.inject({
        method: 'POST',
        url: '/wallpapers',
        headers: { authorization: 'Bearer valid', 'idempotency-key': 'ok' },
        payload: {},
      });
      await app.inject({
        method: 'POST',
        url: '/wallpapers',
        headers: { authorization: 'Bearer valid', 'idempotency-key': 'fail' },
        payload: {},
      });
      await app.inject({
        method: 'PUT',
        url: '/wallpapers/wallpaper-1/first-source',
        headers: { authorization: 'Bearer valid' },
        payload: { candidateId: 'cand-1', intentId: 'intent-1' },
      });
      const snapshots = await Effect.runPromise(
        Metric.snapshot.pipe(Effect.provideService(Metric.MetricRegistry, registry))
      );
      const count = (operation: string, status: string) => {
        const m = snapshots.find(
          (s) =>
            s.id === 'wallpaper.upload.requests.total' &&
            s.attributes?.operation === operation &&
            s.attributes?.status === status
        );
        return m?.type === 'Counter' ? m.state.count : undefined;
      };
      expect(count('create', 'success')).toBe(1);
      expect(count('create', 'error')).toBe(1);
      expect(count('first_source', 'rejected')).toBe(1);
      expect(
        snapshots.some(
          (m) => m.id === 'wallpaper.upload.duration_ms' && m.attributes?.operation === 'create'
        )
      ).toBe(true);
    } finally {
      await app.close();
    }
  }
);
