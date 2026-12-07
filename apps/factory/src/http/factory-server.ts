import Fastify from 'fastify';
import { serveAssets } from './assets.js';
import { registerV2Routes, type V2Data } from './v2/server.js';

export type FactoryHealth = () => { t3Mcp: { state: 'ok' } | { state: 'failing'; since: number } };

export function factoryServer(
  data: V2Data,
  clientActivity?: () => () => void,
  health?: FactoryHealth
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
  app.get('/health', (_request, reply) => {
    const checks = health?.();
    if (!checks || checks.t3Mcp.state === 'ok') return { status: 'ok' };
    // Persistent T3 MCP authentication failure stops launches and completion checks.
    return reply.code(503).send({
      status: 'degraded',
      t3Mcp: { state: 'authentication-failing', since: new Date(checks.t3Mcp.since).toISOString() },
    });
  });
  serveAssets(app);
  return app;
}
