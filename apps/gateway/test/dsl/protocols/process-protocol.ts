import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { expect } from 'vitest';

export async function findAvailablePort(): Promise<number> {
  const reservation = createTcpServer();
  await new Promise<void>((resolveReady, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolveReady);
  });
  const address = reservation.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  await new Promise<void>((resolveClosed, reject) =>
    reservation.close((error) => (error ? reject(error) : resolveClosed()))
  );
  return address.port;
}

export async function reserveHttpPort(host = '0.0.0.0', body = 'reserved') {
  const server = createHttpServer((_request, response) => response.end(body));
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return {
    port: address.port,
    async close() {
      server.closeAllConnections();
      await closeHttpServer(server);
    },
  };
}

export function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClosed, reject) => {
    if (!server.listening) return resolveClosed();
    server.close((error) => (error ? reject(error) : resolveClosed()));
  });
}

export function waitUntilOriginReady(origin: string) {
  return Effect.promise(async (signal) => {
    await expect
      .poll(
        () =>
          fetch(`${origin}/ready`, { signal }).then(
            ({ status }) => status,
            () => 0
          ),
        { timeout: 15000, interval: 50 }
      )
      .toBe(200);
  });
}

export async function runFailedGatewayExecutable(env: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-startup-failure-'));
  const child = spawn(process.execPath, [resolve('dist/compiled/src/index.mjs')], {
    cwd: directory,
    env: { ...env, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  const closed = once(child, 'close');
  try {
    await expect.poll(() => child.exitCode, { timeout: 15000, interval: 25 }).toBe(1);
    await closed;
    const records = output.split('\n').flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
    const failure = records.find((record) => record.message === 'Gateway failed to start or stop');
    expect(failure, output).toBeDefined();
    return { output, failures: failure.annotations.failures };
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
}

export async function startGatewayExecutable(options: {
  env: Record<string, string>;
  source: 'environment' | 'dotenv';
  port: number;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-bootstrap-'));
  const config = { ...options.env, PORT: String(options.port) };
  if (options.source === 'dotenv') {
    await writeFile(
      join(directory, '.env'),
      Object.entries(config)
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
        .join('\n')
    );
  }
  const child = spawn(process.execPath, [resolve('dist/compiled/src/index.mjs')], {
    cwd: directory,
    env: {
      ...(options.source === 'dotenv' ? {} : config),
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  const exited = once(child, 'exit');

  return {
    origin: `http://127.0.0.1:${options.port}`,
    async waitUntilReady() {
      await expect
        .poll(
          async () => {
            if (child.exitCode !== null) {
              throw new Error(`Built gateway exited prematurely: ${output}`);
            }
            try {
              return (await fetch(`http://127.0.0.1:${options.port}/ready`)).status;
            } catch {
              return 0;
            }
          },
          { timeout: 15000, interval: 50 }
        )
        .toBe(200);
    },
    async browseWallpaperIds(): Promise<string[]> {
      const response = await fetch(`http://127.0.0.1:${options.port}/graphql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: '{ searchWallpapers { edges { node { wallpaperId } } } }',
        }),
      });
      const payload = (await response.json()) as {
        data?: { searchWallpapers: { edges: Array<{ node: { wallpaperId: string } }> } };
        errors?: unknown[];
      };
      if (!response.ok || payload.errors || !payload.data) {
        throw new Error(`GraphQL searchWallpapers failed: ${JSON.stringify(payload)}`);
      }
      return payload.data.searchWallpapers.edges.map(({ node }) => node.wallpaperId);
    },
    async stopWithSigint() {
      child.kill('SIGINT');
      await expect.poll(() => child.exitCode, { timeout: 10000, interval: 25 }).toBe(0);
      return exited;
    },
    async cleanup() {
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited;
      await rm(directory, { recursive: true, force: true });
    },
  };
}
