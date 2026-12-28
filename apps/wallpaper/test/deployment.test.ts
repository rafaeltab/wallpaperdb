import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freePorts } from '@wallpaperdb/scripts/test-ports';
import { openPool } from '@wallpaperdb/test-utils/postgres';
import { AckPolicy, connect, StorageType } from 'nats';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { dependencyProxy } from './fixtures/dependency-proxy.js';
import {
  contributorErasureAccount,
  contributorErasureCredential,
  provisionContributorErasure,
} from './fixtures/contributor-erasure-broker.js';
import { serviceCompositionTests } from './helpers/tags.js';

const brokerConnections = z.object({
  num_connections: z.number(),
  connections: z.array(z.object({ cid: z.number(), name: z.string().optional() })),
});

describe('deployed Wallpaper service', serviceCompositionTests, () => {
  let postgres: StartedTestContainer;
  let nats: StartedTestContainer;
  let directory: string;
  const proxies: Array<Awaited<ReturnType<typeof dependencyProxy>>> = [];
  const services: Array<ReturnType<typeof startArtifact>> = [];
  const databaseUrl = () =>
    `postgresql://postgres:test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/wallpaper`;
  const brokerUrl = () => `nats://${nats.getHost()}:${nats.getMappedPort(4222)}`;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'wallpaper-deployment-'));
    postgres = await new GenericContainer('postgres:16-alpine')
      .withLabels({ 'wallpaperdb.deployment-fixture': directory })
      .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'wallpaper' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    const { pool, close } = openPool(databaseUrl());
    const setupFailures: unknown[] = [];
    try {
      await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
    } catch (cause) {
      setupFailures.push(cause);
    }
    try {
      await close();
    } catch (cause) {
      setupFailures.push(cause);
    }
    if (setupFailures.length) throw new AggregateError(setupFailures);
    nats = await new GenericContainer('nats:2.10-alpine')
      .withLabels({ 'wallpaperdb.deployment-fixture': directory })
      .withCopyContentToContainer([
        {
          target: '/configuration.json',
          content: JSON.stringify({
            port: 4222,
            http: 8222,
            jetstream: { store_dir: '/data' },
            no_auth_user: 'legacy',
            accounts: {
              CONTRIBUTOR_ERASURE: contributorErasureAccount,
              LEGACY: { jetstream: 'enabled', users: [{ user: 'legacy', password: '' }] },
              ASSET_WALLPAPER: {
                jetstream: 'enabled',
                users: [
                  { user: 'operator', password: 'operator-test' },
                  { user: 'wallpaper-client', password: 'application-test' },
                ],
              },
            },
          }),
        },
      ])
      .withCommand(['-c', '/configuration.json'])
      .withExposedPorts(4222, 8222)
      .withWaitStrategy(Wait.forHttp('/healthz', 8222))
      .start();
    const operator = await connect({
      servers: brokerUrl(),
      user: 'operator',
      pass: 'operator-test',
    });
    try {
      const manager = await operator.jetstreamManager();
      await manager.streams.add({
        name: 'ASSET_RESULTS',
        subjects: ['asset.results.wallpaper'],
        storage: StorageType.File,
      });
      await manager.consumers.add('ASSET_RESULTS', {
        durable_name: 'results_wallpaper',
        filter_subject: 'asset.results.wallpaper',
        ack_policy: AckPolicy.Explicit,
      });
      await provisionContributorErasure(brokerUrl());
    } catch (cause) {
      setupFailures.push(cause);
    }
    try {
      await operator.close();
    } catch (cause) {
      setupFailures.push(cause);
    }
    if (setupFailures.length) throw new AggregateError(setupFailures);
    await writeFile(
      join(directory, 'workflow.json'),
      JSON.stringify({
        ownerNamespace: 'test-authors',
        credential: { user: 'wallpaper-client', password: 'application-test' },
        contributorErasure: { credential: contributorErasureCredential },
        identityProviders: [
          {
            issuer: 'https://identity.example.test',
            jwksUrl: 'https://identity.example.test/.well-known/jwks.json',
            ownerNamespace: 'test-authors',
            audience: [],
            authorizedParties: [],
            requireAuthorizedParty: false,
          },
        ],
        operatorNotification: { url: 'http://127.0.0.1:1/events', token: 'test' },
        maxAttempts: 3,
        retryDelayMs: 100,
        pollMs: 50,
        shutdownTimeoutMs: 3000,
      }),
      { mode: 0o600 }
    );
  });

  afterEach(async () => {
    const results = await Promise.allSettled([
      ...services.splice(0).map((service) => service.stop()),
      ...proxies.splice(0).map((proxy) => proxy.close()),
    ]);
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason));
  });

  afterAll(async () => {
    const results = await Promise.allSettled([
      nats?.stop(),
      postgres?.stop(),
      directory ? rm(directory, { recursive: true, force: true }) : Promise.resolve(),
    ]);
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason));
  });

  const connections = async () => {
    const response = await fetch(`http://${nats.getHost()}:${nats.getMappedPort(8222)}/connz`, {
      signal: AbortSignal.timeout(1000),
    });
    expect(response.status).toBe(200);
    return brokerConnections.parse(await response.json());
  };
  const sessions = async () =>
    (await connections()).connections
      .map(({ cid, name }) => ({ cid, name }))
      .sort((left, right) => left.cid - right.cid);
  const clientNames = async () => (await sessions()).map(({ name }) => name).sort();
  const allClientNames = [
    'wallpaper',
    'wallpaper-asset-workflow',
    'wallpaper-contributor-erasure',
    'wallpaper-publication',
  ];

  it('serves operational endpoints and releases all broker sessions on SIGTERM', async () => {
    const [port] = await freePorts(1);
    const service = startArtifact(directory, {
      PORT: String(port),
      DATABASE_URL: databaseUrl(),
      NATS_URL: brokerUrl(),
      WALLPAPER_WORKFLOW_FILE: join(directory, 'workflow.json'),
    });
    services.push(service);
    const url = `http://127.0.0.1:${port}`;
    await vi.waitFor(
      async () => {
        expect(service.exit(), service.output()).toBeUndefined();
        const ready = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(1000) });
        expect(ready.status).toBe(200);
        expect(await ready.json()).toMatchObject({ ready: true });
      },
      { timeout: 10000 }
    );
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      status: 'healthy',
      checks: { database: true, nats: true, otel: true },
    });
    const wallpaper = await fetch(`${url}/wallpaper`, { signal: AbortSignal.timeout(1000) });
    expect(wallpaper.status).toBe(404);
    await wallpaper.arrayBuffer();
    await expect.poll(connections).toMatchObject({ num_connections: allClientNames.length });
    service.child.kill('SIGTERM');
    expect(await service.waitForExit()).toEqual({ code: 0, signal: null });
    await expect.poll(connections).toMatchObject({ num_connections: 0 });
    await expect(
      fetch(`${url}/ready`, { signal: AbortSignal.timeout(1000) })
    ).rejects.toMatchObject({
      cause: { code: 'ECONNREFUSED' },
    });
  });

  it('recovers readiness after RTT and pre-INFO timeouts in the bundled process and shuts down concurrent work', async () => {
    const address = new URL(brokerUrl());
    const proxy = await dependencyProxy(address.hostname, Number(address.port));
    proxies.push(proxy);
    const [port] = await freePorts(1);
    const service = startArtifact(directory, {
      PORT: String(port),
      DATABASE_URL: databaseUrl(),
      NATS_URL: `nats://127.0.0.1:${proxy.port}`,
      WALLPAPER_WORKFLOW_FILE: join(directory, 'workflow.json'),
    });
    services.push(service);
    const readiness = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/ready`, {
        signal: AbortSignal.timeout(3000),
      });
      return { status: response.status, body: await response.json() };
    };
    await vi.waitFor(async () => expect(await readiness()).toMatchObject({ status: 200 }), {
      timeout: 10000,
    });
    await expect.poll(clientNames).toEqual(allClientNames);
    const workflowSessions = (await sessions()).filter(({ name }) => name !== 'wallpaper');
    const workflowSockets =
      proxy.socketCountFor('wallpaper-asset-workflow') +
      proxy.socketCountFor('wallpaper-contributor-erasure') +
      proxy.socketCountFor('wallpaper-publication');
    expect(workflowSockets).toBeGreaterThan(0);
    const healthySockets = proxy.socketCount();
    expect(proxy.socketCountFor('wallpaper')).toBeGreaterThan(0);
    expect(proxy.unidentifiedSocketCount()).toBe(0);
    const threadCount = async () => (await readdir(`/proc/${service.child.pid}/task`)).length;
    const healthyThreads = await threadCount();
    for (let cycle = 0; cycle < 2; cycle++) {
      proxy.block('wallpaper');
      expect(await readiness()).toMatchObject({ status: 503, body: { ready: false } });
      await expect.poll(() => proxy.socketCountFor('wallpaper')).toBe(0);
      await expect.poll(sessions).toEqual(workflowSessions);
      expect(proxy.socketCount()).toBe(workflowSockets);
      await expect.poll(threadCount).toBe(healthyThreads - 1);
      proxy.unblock();
      // Established workflow clients keep working; a new worker has no CONNECT name before INFO.
      proxy.pauseNewConnections();
      const [unavailable] = await Promise.all([
        readiness(),
        (async () => {
          await expect.poll(proxy.unidentifiedSocketCount).toBeGreaterThan(0);
        })(),
      ]);
      expect(unavailable).toMatchObject({ status: 503, body: { ready: false } });
      await expect.poll(proxy.unidentifiedSocketCount).toBe(0);
      await expect.poll(sessions).toEqual(workflowSessions);
      expect(proxy.socketCount()).toBe(workflowSockets);
      await expect.poll(threadCount).toBe(healthyThreads - 1);
      proxy.resume();
      expect(await readiness()).toMatchObject({ status: 200, body: { ready: true } });
      await expect.poll(clientNames).toEqual(allClientNames);
      expect((await sessions()).filter(({ name }) => name !== 'wallpaper')).toEqual(
        workflowSessions
      );
      expect(proxy.socketCount()).toBe(healthySockets);
      expect(await threadCount()).toBe(healthyThreads);
      console.info('Bundled health recovery', {
        cycle,
        healthyThreads,
        healthySockets,
        workflowSessions,
      });
    }
    proxy.block('wallpaper');
    const concurrent = Array.from({ length: 3 }, readiness);
    await expect.poll(proxy.hasBlockedTraffic).toBe(true);
    service.child.kill('SIGTERM');
    const stopping = Promise.allSettled([service.waitForExit(), ...concurrent]);
    // Broker work has its own two-second bound; HTTP retains its existing five-second drain.
    await expect.poll(() => proxy.socketCountFor('wallpaper'), { timeout: 3000 }).toBe(0);
    const results = await stopping;
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { code: 0, signal: null } });
    await expect.poll(proxy.socketCount).toBe(0);
    await expect.poll(connections).toMatchObject({ num_connections: 0 });
    await expect(readdir(`/proc/${service.child.pid}/task`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(1000) })
    ).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
  });

  it('reaps the bundled worker when initial acquisition stalls before broker INFO', async () => {
    const address = new URL(brokerUrl());
    const proxy = await dependencyProxy(address.hostname, Number(address.port));
    proxies.push(proxy);
    proxy.pause();
    const service = startArtifact(directory, {
      PORT: String((await freePorts(1))[0]),
      DATABASE_URL: databaseUrl(),
      NATS_URL: `nats://127.0.0.1:${proxy.port}`,
      WALLPAPER_WORKFLOW_FILE: join(directory, 'workflow.json'),
    });
    services.push(service);
    // Child module loading precedes the production two-second acquisition deadline.
    // Measure the reaper bound from broker TCP connection so cold imports under
    // concurrent coverage runs do not eat into the two-second acquisition timeout.
    await proxy.waitForConnection(AbortSignal.timeout(8000));
    const connectedAt = Date.now();
    expect(proxy.unidentifiedSocketCount()).toBeGreaterThan(0);
    expect(await clientNames()).not.toContain('wallpaper');
    expect(await service.waitForExit()).toEqual({ code: 1, signal: null });
    expect(Date.now() - connectedAt).toBeLessThan(4000);
    await expect.poll(proxy.socketCount).toBe(0);
    await expect.poll(connections).toMatchObject({ num_connections: 0 });
    await expect(readdir(`/proc/${service.child.pid}/task`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects malformed configuration without serving requests or exposing the supplied value', async () => {
    const [port] = await freePorts(1);
    const service = startArtifact(directory, {
      PORT: String(port),
      DATABASE_URL: databaseUrl(),
      NATS_URL: brokerUrl(),
      WALLPAPER_WORKFLOW_FILE: join(directory, 'workflow.json'),
      // Enum validation includes this input in its raw diagnostic. Only NODE_ENV is malformed.
      NODE_ENV: 'https://wallpaper:private-configuration-marker@database.example/wallpaper',
    });
    services.push(service);
    expect(await service.waitForExit()).toEqual({ code: 1, signal: null });
    expect(service.output()).toContain('Invalid wallpaper configuration');
    expect(service.output()).not.toContain('private-configuration-marker');
    await expect(
      fetch(`http://127.0.0.1:${port}/ready`, {
        signal: AbortSignal.timeout(1000),
      })
    ).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
    expect(await connections()).toMatchObject({ num_connections: 0 });
  });
});

function startArtifact(directory: string, environment: Record<string, string>) {
  let output = '';
  let closed = false;
  let stopping: Promise<void> | undefined;
  let exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  const child = spawn(process.execPath, [resolve('dist/compiled/src/index.mjs')], {
    cwd: directory,
    env: {
      NODE_ENV: 'production',
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  console.info('Owned Wallpaper artifact process', { pid: child.pid });
  child.stdout.on('data', (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-65536);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-65536);
  });
  child.once('exit', (code, signal) => {
    exit = { code, signal };
  });
  child.once('close', () => {
    closed = true;
  });
  child.once('error', (error) => {
    output += error.message;
    exit = { code: null, signal: null };
  });
  const waitForExit = async () => {
    await vi.waitFor(() => expect(closed, output).toBe(true), { timeout: 10000 });
    return exit;
  };
  return {
    child,
    output: () => output,
    exit: () => exit,
    waitForExit,
    stop: () => {
      stopping ??= (async () => {
        if (!exit) child.kill('SIGKILL');
        await waitForExit();
      })();
      return stopping;
    },
  };
}
