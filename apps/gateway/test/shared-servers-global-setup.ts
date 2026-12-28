import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { OpenSearchContainer } from '@wallpaperdb/testcontainers';
import type { TestProject } from 'vitest/node';

/**
 * The wallpaper mapping makes OpenSearch allocate buffers over 512 KiB. In G1's default 1 MiB
 * regions those are humongous: they don't count toward the young collection trigger, so garbage
 * alone can pass the 95% parent breaker, and OpenSearch answers 429 because it forces a
 * collection at most every 5 s. In 4 MiB regions they are ordinary young objects.
 */
const avoidHumongousBuffers = '-XX:G1HeapRegionSize=4m';

interface SharedServer {
  answer(options: URLSearchParams): Promise<object>;
  stop(): Promise<unknown>;
}

function sharedServer<T>(server: {
  start(): Promise<T>;
  describe(started: T, options: URLSearchParams): object | Promise<object>;
  stop(started: T): Promise<unknown>;
}): SharedServer {
  let started: Promise<T> | undefined;
  const start = () => {
    if (!started) {
      const attempt = server.start();
      started = attempt;
      // A failed start does not stay cached; the next request from a worker retries.
      attempt.catch(() => {
        if (started === attempt) started = undefined;
      });
    }
    return started;
  };
  return {
    answer: async (options) => server.describe(await start(), options),
    async stop() {
      const running = await started?.catch(() => undefined);
      if (running !== undefined) await server.stop(running);
    },
  };
}

const openSearch = () =>
  sharedServer({
    start: () =>
      new OpenSearchContainer('opensearchproject/opensearch:2')
        .withSecurityEnabled(false)
        .withEnvironment({ OPENSEARCH_JAVA_OPTS: avoidHumongousBuffers })
        .start(),
    describe: (container) => ({
      url: container.getHttpUrl('host'),
      username: container.getUsername(),
      password: container.getPassword(),
    }),
    stop: (container) => container.stop(),
  });

const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

const postgres = () => {
  const created = new Map<string, Promise<object>>();
  // PostgreSQL rejects concurrent CREATE DATABASE calls cloning template1.
  let creating: Promise<unknown> = Promise.resolve();
  return sharedServer({
    async start() {
      const tester = new PostgresTester().withPostgres();
      await tester.setup();
      return tester;
    },
    describe({ postgres: { config } }, options) {
      const name = options.get('name');
      if (!name) throw new Error('Name the database');
      const existing = created.get(name);
      if (existing) return existing;
      const database = creating.then(async () => {
        const { exitCode, output } = await config.container.exec([
          'createdb',
          `--username=${config.options.username}`,
          name,
        ]);
        if (exitCode !== 0) throw new Error(output);
        const url = new URL(config.connectionStrings.fromHost);
        url.pathname = `/${name}`;
        return { url: url.href };
      });
      creating = database.catch(() => {});
      created.set(name, database);
      return database;
    },
    stop: (tester) => tester.destroy(),
  });
};

/** Answers within seconds, so that a slow pull never meets a client response timeout. */
async function respond(answer: Promise<object>, response: ServerResponse) {
  const pending: unique symbol = Symbol('pending');
  const waiting = new AbortController();
  try {
    const answered = await Promise.race([
      answer,
      // biome-ignore lint/plugin/noTestSetTimeout: bounds HTTP 202 response deadline while a container starts
      delay(5_000, pending, { signal: waiting.signal }).catch((): typeof pending => pending),
    ]);
    if (answered === pending) {
      response.statusCode = 202;
      response.end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(answered));
  } catch (error) {
    response.statusCode = 500;
    response.end(error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    waiting.abort();
  }
}

export default async function setup(project: TestProject) {
  const servers: Record<string, SharedServer> = {
    '/opensearch': openSearch(),
    '/postgres': postgres(),
  };
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://servers');
    const shared = servers[pathname];
    if (!shared) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (searchParams.has('warm')) {
      shared.answer(searchParams).catch(() => {});
      response.statusCode = 204;
      response.end();
      return;
    }
    void respond(shared.answer(searchParams), response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  project.provide('gatewaySharedServers', `http://127.0.0.1:${port}`);

  return async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    const stopped = await Promise.allSettled(Object.values(servers).map((shared) => shared.stop()));
    const failed = stopped.filter((result) => result.status === 'rejected');
    if (failed.length > 0)
      throw new AggregateError(
        failed.map((result) => result.reason),
        'Failed to stop shared test servers'
      );
  };
}
