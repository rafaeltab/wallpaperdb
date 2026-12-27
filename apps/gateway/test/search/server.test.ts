import { once } from 'node:events';
import { createServer as createHttpServer, request as forwardHttpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest';
import { Cause, ConfigProvider, Effect, Exit, Fiber, Layer, Scope } from 'effect';
import { headers } from 'nats';
import { openSearchLayer } from '../../src/adapters/opensearch/index.js';
import { gatewayProgram } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config.js';
import { startGateway } from '../../src/server.js';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serveEmptyOwners } from '../dsl/protocols/owner-applications.js';
import {
  closeHttpServer,
  findAvailablePort,
  reserveHttpPort,
  runFailedGatewayExecutable,
  startGatewayExecutable,
  waitUntilOriginReady,
} from '../dsl/protocols/process-protocol.js';
import { serviceCompositionTests } from '../tags.js';

describe('Gateway bootstrap and process entrypoint', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  let owner: Awaited<ReturnType<typeof serveEmptyOwners>>;

  beforeAll(async () => {
    [owner] = await Promise.all([serveEmptyOwners(), stack.setup()]);
  }, openSearchDsl.setupTimeout);

  afterAll(async () => {
    await owner?.close();
    await stack.destroy();
  });

  function environment(): Record<string, string> {
    return {
      ...stack.getEnvironment(),
      OPENSEARCH_INDEX: stack.search.index('bootstrap_wallpapers'),
      RATE_LIMIT_ENABLED: 'false',
      ...owner.environment,
    };
  }

  const failedExecutable = (overrides: Record<string, string>) =>
    runFailedGatewayExecutable({ ...environment(), ...overrides });

  it('reports safe dependency context from the failed executable without a telemetry collector', async () => {
    const password = 'startup-private-opensearch-password';
    const cursorSecret = 'startup-private-cursor-secret-over-thirty-two-characters';
    const port = await findAvailablePort();
    const { output, failures } = await failedExecutable({
      OPENSEARCH_URL: `http://private-user:${password}@127.0.0.1:${port}`,
      OPENSEARCH_USERNAME: 'private-user',
      OPENSEARCH_PASSWORD: password,
      CURSOR_SECRET: cursorSecret,
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        kind: 'GatewayStartupError',
        stage: 'application',
        diagnostics: [
          expect.objectContaining({
            dependency: 'opensearch',
            operation: 'inspect-index',
            code: 'ConnectionError',
            index: environment().OPENSEARCH_INDEX,
          }),
        ],
      })
    );
    for (const secret of [
      password,
      cursorSecret,
      'private-user',
      Buffer.from(`private-user:${password}`).toString('base64'),
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  it.each(['inspect-index', 'update-index-mapping', 'create-index', 'recheck-index'])(
    'reports %s failures without logging upstream response or authentication metadata',
    async (operation) => {
      const secret = 'startup-private-upstream-response';
      const password = 'startup-private-http-password';
      let inspections = 0;
      if (operation === 'update-index-mapping') {
        await Effect.runPromise(
          Layer.build(
            openSearchLayer({
              ...stack.search.options,
              wallpaperIndex: environment().OPENSEARCH_INDEX,
            })
          ).pipe(Effect.scoped)
        );
      }
      const dependency = createHttpServer((request, response) => {
        if (
          operation === 'update-index-mapping' &&
          (request.method === 'GET' || request.url?.includes(environment().OPENSEARCH_INDEX))
        ) {
          const forwarded = forwardHttpRequest(
            new URL(request.url ?? '', stack.search.options.url),
            { method: request.method, headers: request.headers },
            (upstream) => {
              upstream.pipe(response.writeHead(upstream.statusCode ?? 500, upstream.headers));
            }
          );
          forwarded.on('error', () => response.destroy());
          request.pipe(forwarded);
          return;
        }
        if (request.method === 'HEAD') {
          inspections++;
          const status =
            operation === 'inspect-index' || (operation === 'recheck-index' && inspections > 1)
              ? 403
              : operation === 'update-index-mapping'
                ? 200
                : 404;
          response.writeHead(status).end();
          return;
        }
        response.writeHead(403, { 'Content-Type': 'application/json', 'X-Private': secret });
        response.end(JSON.stringify({ error: { type: secret, reason: secret }, status: 403 }));
      });
      dependency.listen(0, '127.0.0.1');
      await once(dependency, 'listening');
      const address = dependency.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      try {
        const { output, failures } = await failedExecutable({
          OPENSEARCH_URL: `http://127.0.0.1:${address.port}`,
          OPENSEARCH_USERNAME: 'private-http-user',
          OPENSEARCH_PASSWORD: password,
        });
        expect(failures).toContainEqual(
          expect.objectContaining({
            diagnostics: [
              expect.objectContaining({
                dependency: 'opensearch',
                operation,
                code: 'ResponseError',
                statusCode: 403,
              }),
            ],
          })
        );
        expect(output).not.toContain(secret);
        expect(output).not.toContain(password);
        expect(output).not.toContain(
          Buffer.from(`private-http-user:${password}`).toString('base64')
        );
      } finally {
        dependency.closeAllConnections();
        await closeHttpServer(dependency);
      }
    }
  );

  it('reports retained-message remediation from the executable without exposing the original', async () => {
    const manager = await (await stack.nats.getConnection()).jetstreamManager();
    const { config } = await manager.streams.info('WALLPAPER');
    await manager.streams.update('WALLPAPER', { max_msg_size: -1, metadata: {} });
    const payloadSecret = 'startup-private-retained-payload';
    const headerSecret = 'startup-private-retained-header';
    const payload = Buffer.alloc(65520, 0x78);
    payload.write(payloadSecret);
    const hdrs = headers();
    hdrs.set('X-Private', headerSecret);
    const headerBytes = Buffer.byteLength(`NATS/1.0\r\nX-Private: ${headerSecret}\r\n\r\n`);
    const published = await (await stack.nats.getJsClient()).publish(
      'wallpaper.published',
      payload,
      { headers: hdrs }
    );
    try {
      const { output, failures } = await failedExecutable({});
      expect(failures).toContainEqual(
        expect.objectContaining({
          kind: 'GatewayStartupError',
          stage: 'application',
          diagnostics: [
            expect.objectContaining({
              dependency: 'nats',
              operation: 'audit-retained-message',
              code: 'RETAINED_MESSAGE_TOO_LARGE',
              stream: 'WALLPAPER',
              sequence: published.seq,
              actualBytes: payload.byteLength + headerBytes,
              payloadBytes: payload.byteLength,
              headerBytes,
              limitBytes: 65536,
              remediation: expect.stringContaining('Export and resolve'),
            }),
          ],
        })
      );
      for (const secret of [payloadSecret, headerSecret, payload.toString('base64')]) {
        expect(output).not.toContain(secret);
      }
      const retained = await manager.streams.getMessage('WALLPAPER', { seq: published.seq });
      expect(Buffer.from(retained.data)).toEqual(payload);
      expect(retained.header.get('X-Private')).toBe(headerSecret);
      expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
    } finally {
      await manager.streams.deleteMessage('WALLPAPER', published.seq);
      await manager.streams.update('WALLPAPER', config);
    }
  });

  it('reports configuration field names from the executable while redacting invalid values', async () => {
    const secret = 'invalid-private-secret';
    const { output, failures } = await failedExecutable({ CURSOR_SECRET: secret });
    expect(failures).toEqual([{ kind: 'GatewayConfigurationError', fields: ['CURSOR_SECRET'] }]);
    expect(output).not.toContain(secret);
  });

  it('reports the listener operation, port and native error code from the executable', async () => {
    const reservation = await reserveHttpPort('0.0.0.0');
    try {
      const { failures } = await failedExecutable({ PORT: String(reservation.port) });
      expect(failures).toContainEqual(
        expect.objectContaining({
          kind: 'GatewayStartupError',
          stage: 'listener',
          diagnostics: [
            {
              dependency: 'http',
              operation: 'listen',
              code: 'EADDRINUSE',
              port: reservation.port,
            },
          ],
        })
      );
      expect(await (await fetch(`http://127.0.0.1:${reservation.port}`)).text()).toBe('reserved');
    } finally {
      await reservation.close();
    }
  });

  it.live('keeps a real listener running until its owner closes the scope', () =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const running = yield* startGateway({ ...loadConfig(environment()), port: 0 }).pipe(
        Scope.provide(scope)
      );
      const address = running.address.replace('0.0.0.0', '127.0.0.1');
      yield* waitUntilOriginReady(address);
      yield* Scope.close(scope, Exit.void);
      yield* Scope.close(scope, Exit.void);
      yield* Effect.promise((signal) =>
        expect(fetch(`${address}/ready`, { signal })).rejects.toThrow()
      );
    })
  );

  it.live('does not change embedding process signal handlers or exit policy', () =>
    Effect.gen(function* () {
      const sigterm = process.listeners('SIGTERM');
      const sigint = process.listeners('SIGINT');
      const exitCode = process.exitCode;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* startGateway({ ...loadConfig(environment()), port: 0 });
          expect(process.listeners('SIGTERM')).toEqual(sigterm);
          expect(process.listeners('SIGINT')).toEqual(sigint);
          expect(process.exitCode).toBe(exitCode);
        })
      );
      expect(process.listeners('SIGTERM')).toEqual(sigterm);
      expect(process.listeners('SIGINT')).toEqual(sigint);
      expect(process.exitCode).toBe(exitCode);
    })
  );

  it.live('returns a typed startup failure and releases partially acquired resources', () =>
    Effect.gen(function* () {
      const exitCode = process.exitCode;
      const result = yield* gatewayProgram.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...environment(), NATS_URL: 'nats://127.0.0.1:1' })
        ),
        Effect.flip
      );
      expect(result).toMatchObject({ _tag: 'GatewayStartupError', stage: 'application' });
      expect(process.exitCode).toBe(exitCode);
      yield* startGateway({ ...loadConfig(environment()), port: 0 });
    })
  );

  it('cancels blocked dependency initialization and closes its transport before startup exits', async () => {
    let requests = 0;
    let activeConnections = 0;
    const dependency = createHttpServer(() => {
      requests++;
    });
    dependency.on('connection', (socket) => {
      activeConnections++;
      socket.once('close', () => {
        activeConnections--;
      });
    });
    dependency.listen(0, '127.0.0.1');
    await once(dependency, 'listening');
    const address = dependency.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const pending = Effect.runFork(
      startGateway({
        ...loadConfig(environment()),
        opensearchUrl: `http://127.0.0.1:${address.port}`,
        port: 0,
      }).pipe(Effect.scoped)
    );
    try {
      await expect.poll(() => requests).toBe(1);
      pending.interruptUnsafe();
      await expect.poll(() => activeConnections).toBe(0);
      await expect.poll(() => pending.pollUnsafe(), { timeout: 2000 }).toBeDefined();
      const result = await Effect.runPromise(Fiber.await(pending));
      if (!Exit.isFailure(result)) throw new Error('Cancelled startup should be interrupted');
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(requests).toBe(1);
    } finally {
      dependency.closeAllConnections();
      await closeHttpServer(dependency);
      await Effect.runPromise(Fiber.interrupt(pending));
    }
  });

  it.live(
    'releases a failed listener startup without disturbing the process that owns the port',
    () =>
      Effect.gen(function* () {
        const config = yield* Effect.scoped(
          Effect.gen(function* () {
            const reservation = yield* Effect.acquireRelease(
              Effect.promise(() => reserveHttpPort('127.0.0.1')),
              (reserved) => Effect.promise(() => reserved.close())
            );
            const config = { ...loadConfig(environment()), port: reservation.port };
            const failure = yield* startGateway(config).pipe(Effect.scoped, Effect.flip);
            expect(failure).toMatchObject({ _tag: 'GatewayStartupError', stage: 'listener' });
            const response = yield* Effect.promise((signal) =>
              fetch(`http://127.0.0.1:${reservation.port}`, { signal })
            );
            expect(yield* Effect.promise(() => response.text())).toBe('reserved');
            return config;
          })
        );
        const url = `http://127.0.0.1:${config.port}`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startGateway(config);
            yield* waitUntilOriginReady(url);
          })
        );
        yield* Effect.promise((signal) =>
          expect(fetch(`${url}/ready`, { signal })).rejects.toThrow()
        );
      })
  );

  it.live('runs the source bootstrap until interruption and releases its real listener', () =>
    Effect.gen(function* () {
      const port = yield* Effect.promise(findAvailablePort);
      const pending = yield* Effect.forkScoped(
        gatewayProgram.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ ...environment(), PORT: String(port) })
          )
        )
      );
      const address = `http://127.0.0.1:${port}`;
      yield* waitUntilOriginReady(address);
      const response = yield* Effect.promise((signal) => fetch(`${address}/health`, { signal }));
      expect(response.status).toBe(200);
      yield* Fiber.interrupt(pending);
      const result = yield* Fiber.await(pending);
      if (!Exit.isFailure(result)) {
        throw new Error('Interrupted bootstrap should return interruption');
      }
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
      yield* Effect.promise((signal) =>
        expect(fetch(`${address}/ready`, { signal })).rejects.toThrow()
      );
    })
  );

  it.live('fails source bootstrap with safe typed configuration diagnostics', () =>
    Effect.gen(function* () {
      const suppliedSecret = 'private-short-secret';
      const result = yield* gatewayProgram.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...environment(), CURSOR_SECRET: suppliedSecret })
        ),
        Effect.flip
      );
      expect(result).toMatchObject({
        _tag: 'GatewayConfigurationError',
        fields: ['CURSOR_SECRET'],
      });
      expect(JSON.stringify(result)).not.toContain(suppliedSecret);
    })
  );

  it.each(['environment', 'dotenv'] as const)(
    'starts the built service with %s configuration, serves GraphQL, and exits cleanly on SIGINT',
    async (source) => {
      const port = await findAvailablePort();
      const proc = await startGatewayExecutable({ env: environment(), source, port });
      try {
        await proc.waitUntilReady();
        const response = await fetch(`${proc.origin}/graphql`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: '{ searchWallpapers { edges { node { wallpaperId } } } }',
          }),
        });
        expect(await response.json()).toEqual({ data: { searchWallpapers: { edges: [] } } });
        expect(await proc.stopWithSigint()).toEqual([0, null]);
      } finally {
        await proc.cleanup();
      }
    }
  );
});
