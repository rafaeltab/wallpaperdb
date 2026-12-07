import Fastify from 'fastify';
import { serveAssets } from './assets.js';
import { registerV2Routes, type V2Data } from './v2/server.js';

/** The `/health` runtime contract. An unavailable runtime names the path an operator
 * must repair. */
export type RuntimeHealth =
  | { readonly state: 'available'; readonly binary: string }
  | { readonly state: 'unavailable'; readonly reason: string; readonly path: string };

/** Dependency checks reported by `/health`. Any failing check makes Factory degraded. */
export interface FactoryHealth {
  readonly t3Mcp?: () => { state: 'ok' } | { state: 'failing'; since: number };
  readonly t3Runtime?: () => Promise<RuntimeHealth>;
}

export function factoryServer(
  data: V2Data,
  clientActivity?: () => () => void,
  health: FactoryHealth = {}
) {
  const app = Fastify({ bodyLimit: 20000 });
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/v2/')) return;
    const release = clientActivity?.();
    if (!release) return;
    const finish = () => {
      reply.raw.off('finish', finish);
      reply.raw.off('close', finish);
      release();
    };
    reply.raw.once('finish', finish);
    reply.raw.once('close', finish);
  });
  app.register(async (instance) => {
    registerV2Routes(instance, data);
  });
  app.get('/health', async (_request, reply) => {
    const mcp = health.t3Mcp?.();
    const runtime = await health.t3Runtime?.();
    const t3Runtime = runtime && { t3Runtime: runtime };
    if (mcp?.state !== 'failing' && runtime?.state !== 'unavailable')
      return { status: 'ok', ...t3Runtime };
    // Persistent T3 MCP authentication failure or an unusable T3 runtime stops launches
    // and completion checks.
    return reply.code(503).send({
      status: 'degraded',
      ...(mcp?.state === 'failing' && {
        t3Mcp: {
          state: 'authentication-failing',
          since: new Date(mcp.since).toISOString(),
        },
      }),
      ...t3Runtime,
    });
  });
  serveAssets(app);
  return app;
}
