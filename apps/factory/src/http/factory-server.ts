import Fastify from 'fastify';
import { serveAssets } from './assets.js';
import { registerV2Routes, type V2Data } from './v2/server.js';

export function factoryServer(data: V2Data, clientActivity?: () => () => void) {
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
  app.get('/health', () => ({ status: 'ok' }));
  serveAssets(app);
  return app;
}
