import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_RESULTS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { serviceAuthenticator } from '@wallpaperdb/auth/service';
import { openPool } from '@wallpaperdb/test-utils/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import Fastify from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { connect, type NatsConnection } from 'nats';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contributorErasureLayer } from '../src/adapters/contributor-erasure/index.js';
import { creatorAuthenticationLayer } from '../src/adapters/creators/index.js';
import { workflowPostgresLayer } from '../src/adapters/workflow/index.js';
import {
  Creation,
  creationLayer,
  CreatorAuthentication,
  WorkflowDelivery,
  WorkflowHealth,
} from '../src/capabilities/creation/index.js';
import { Deletion, deletionLayer, ErasureHealth } from '../src/capabilities/deletion/index.js';
import { registerCreationHttp } from '../src/http/index.js';
import {
  contributorErasureAccount,
  contributorErasureCredential,
  contributorErasureOperator,
  provisionContributorErasure,
} from './fixtures/contributor-erasure-broker.js';
import { serviceCompositionTests } from './helpers/tags.js';
import { beginWallpaper } from './helpers/wallpapers.js';

const namespace = 'authors';
const command = (commandId: string, contributorId: string) => ({
  specversion: '1.0',
  id: `event-${commandId}`,
  source: 'https://wallpaperdb/user',
  type: ERASE_CONTRIBUTOR_SUBJECT,
  time: '2026-12-24T00:00:00.000Z',
  datacontenttype: 'application/json',
  data: { commandId, contributorId },
});

describe('contributor erasure', serviceCompositionTests, () => {
  let postgres: StartedTestContainer;
  let nats: StartedTestContainer;
  let user: NatsConnection;
  let runtime: ReturnType<typeof start>;
  const databaseUrl = () =>
    `postgresql://postgres:test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/wallpaper`;
  const natsUrl = () => `nats://${nats.getHost()}:${nats.getMappedPort(4222)}`;

  function start() {
    const store = workflowPostgresLayer({
      databaseUrl: databaseUrl(),
      maxAttempts: 3,
      retryDelayMs: 10,
      leaseMs: 5000,
    });
    return ManagedRuntime.make(
      contributorErasureLayer({
        natsUrl: natsUrl(),
        contributorErasure: { credential: contributorErasureCredential },
        maxAttempts: 3,
        retryDelayMs: 10,
        pollMs: 10,
        shutdownTimeoutMs: 3000,
      }).pipe(
        Layer.provideMerge(deletionLayer(namespace)),
        Layer.provideMerge(creationLayer(namespace)),
        Layer.provideMerge(store)
      )
    );
  }
  beforeAll(async () => {
    [postgres, nats] = await Promise.all([
      new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'wallpaper' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start(),
      new GenericContainer('nats:2.10-alpine')
        .withCopyContentToContainer([
          {
            target: '/configuration.json',
            content: JSON.stringify({
              port: 4222,
              http: 8222,
              jetstream: { store_dir: '/data' },
              accounts: { CONTRIBUTOR_ERASURE: contributorErasureAccount },
            }),
          },
        ])
        .withCommand(['-c', '/configuration.json'])
        .withExposedPorts(4222, 8222)
        .withWaitStrategy(Wait.forHttp('/healthz', 8222))
        .start(),
    ]);
    const { pool, close } = openPool(databaseUrl());
    try {
      await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
    } finally {
      await close();
    }
    await provisionContributorErasure(natsUrl());
    user = await connect({ servers: natsUrl(), ...contributorErasureOperator });
    runtime = start();
    await runtime.runPromise(ErasureHealth);
  });
  afterAll(async () => {
    await runtime?.dispose();
    await user?.close();
    await Promise.all([postgres?.stop(), nats?.stop()]);
  });
  const send = (body: unknown) =>
    user.jetstream().publish(ERASE_CONTRIBUTOR_SUBJECT, JSON.stringify(body));
  const nextResult = async () => {
    const results = await user
      .jetstream()
      .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_RESULTS_CONSUMER);
    const message = await results.next({ expires: 10_000 });
    message?.ack();
    return message?.json();
  };
  const settledCommands = async () => {
    const manager = await user.jetstreamManager();
    const { num_pending, num_ack_pending } = await manager.consumers.info(
      CONTRIBUTOR_ERASURE_STREAM,
      CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER
    );
    return num_pending + num_ack_pending === 0;
  };

  it('erases the contributor and confirms the first count to User', async () => {
    const owner = { namespace, subject: 'erased-contributor' };
    await runtime.runPromise(beginWallpaper(owner, 'one'));
    await runtime.runPromise(beginWallpaper(owner, 'two'));
    await send(command('erase-1', owner.subject));
    const result = {
      specversion: '1.0',
      id: 'contributor-erased:erase-1',
      source: 'https://wallpaperdb/wallpaper',
      type: CONTRIBUTOR_ERASED_SUBJECT,
      time: expect.any(String),
      datacontenttype: 'application/json',
      correlationid: 'erase-1',
      causationid: 'event-erase-1',
      causationsource: 'https://wallpaperdb/user',
      data: { commandId: 'erase-1', deletedWallpapers: 2 },
    };
    expect(await nextResult()).toEqual(result);
    expect(await runtime.runPromise(Creation.use((c) => c.list(owner)))).toEqual([]);
    await expect.poll(settledCommands).toBe(true);
    expect(await runtime.runPromise(ErasureHealth.use((h) => h.check()))).toBe(true);
  });

  it('quarantines a command it cannot trust without keeping its content', async () => {
    const owner = { namespace, subject: 'untouched-contributor' };
    const { id } = await runtime.runPromise(beginWallpaper(owner, 'one'));
    await send(command('reused', 'someone-else'));
    expect(await nextResult()).toMatchObject({ data: { commandId: 'reused' } });
    const valid = command('untrusted', owner.subject);
    const rejected = [
      'not an event',
      { ...valid, source: 'https://attacker' },
      { ...valid, data: { ...valid.data, ownerNamespace: 'other' } },
      { ...command('reused', owner.subject), id: 'reused-for-another-contributor' },
    ];
    const sequences: number[] = [];
    for (const body of rejected) sequences.push((await send(body)).seq);
    await expect.poll(settledCommands).toBe(true);
    const alerts = await runtime.runPromise(WorkflowDelivery.use((d) => d.alerts()));
    expect(alerts.map(({ scope, reason }) => ({ scope, reason }))).toEqual(
      rejected.map(() => ({ scope: 'erasure', reason: 'invalid' }))
    );
    const retained = await Promise.all(
      alerts.map(({ id: alert }) =>
        runtime.runPromise(WorkflowDelivery.use((d) => d.retainedConfirmation(alert)))
      )
    );
    expect(retained.map((payload) => JSON.parse(payload ?? 'null').sequence).sort()).toEqual(
      sequences.sort()
    );
    expect(retained.join()).not.toContain(owner.subject);
    expect(await runtime.runPromise(Creation.use((c) => c.get(owner, id)))).toMatchObject({
      kind: 'wallpaper',
    });
  });

  it("leaves deleted Wallpapers out of the contributor's export", async () => {
    const owner = { namespace, subject: 'exported-contributor' };
    const deleted = await runtime.runPromise(beginWallpaper(owner, 'deleted'));
    const kept = await runtime.runPromise(beginWallpaper(owner, 'kept'));
    await runtime.runPromise(Deletion.use((d) => d.deleteWallpaper(deleted.id)));
    const token = 'user-export-token'.padEnd(40, 'x');
    const app = Fastify();
    await registerCreationHttp(
      app,
      Layer.mergeAll(
        Layer.succeed(Creation, await runtime.runPromise(Creation)),
        Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
        Layer.succeed(CreatorAuthentication, { verify: () => Effect.succeed(null) })
      ),
      {
        contributorReads: {
          authenticate: serviceAuthenticator({ user: token }),
          contributorNamespace: namespace,
        },
      }
    );
    const exported = async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/internal/contributor-wallpapers',
        headers: { authorization: `Bearer ${token}` },
        payload: { contributorId: owner.subject },
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    try {
      expect(await exported()).toEqual({
        wallpapers: [expect.objectContaining({ wallpaperId: kept.id })],
      });
      await runtime.runPromise(Deletion.use((d) => d.deleteWallpaper(kept.id)));
      expect(await exported()).toEqual({ wallpapers: [] });
    } finally {
      await app.close();
    }
  });

  it('rejects a late creation that carries a still-valid session token', async () => {
    const key = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(key.publicKey)), kid: 'key', alg: 'RS256', use: 'sig' };
    const jwks = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ keys: [jwk] }));
    });
    jwks.listen(0, '127.0.0.1');
    await once(jwks, 'listening');
    const address = jwks.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const issuer = 'https://selected.clerk.accounts.dev';
    const token = await new SignJWT({ sid: 'session' })
      .setProtectedHeader({ alg: 'RS256', kid: 'key' })
      .setIssuer(issuer)
      .setSubject('late-contributor')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key.privateKey);
    const app = Fastify();
    const creation = await runtime.runPromise(Creation);
    await registerCreationHttp(
      app,
      Layer.mergeAll(
        Layer.succeed(Creation, creation),
        Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
        creatorAuthenticationLayer([
          {
            issuer,
            jwksUrl: `http://127.0.0.1:${address.port}/keys`,
            ownerNamespace: namespace,
            audience: [],
            authorizedParties: [],
            requireAuthorizedParty: false,
          },
        ])
      )
    );
    const create = (idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: '/wallpapers',
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey },
        payload: {},
      });
    try {
      expect((await create('before')).statusCode).toBe(202);
      await send(command('late', 'late-contributor'));
      expect(await nextResult()).toMatchObject({
        data: { commandId: 'late', deletedWallpapers: 1 },
      });
      for (const idempotencyKey of ['before', 'after']) {
        const refused = await create(idempotencyKey);
        expect(refused.statusCode).toBe(410);
        expect(refused.headers['content-type']).toContain('application/problem+json');
        expect(refused.json()).toMatchObject({ title: 'contributor erased', status: 410 });
      }
      const list = await app.inject({
        url: '/wallpapers',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(list.json()).toEqual({ wallpapers: [] });
    } finally {
      await app.close();
      jwks.closeAllConnections();
      await new Promise((resolve) => jwks.close(resolve));
    }
  });
});
