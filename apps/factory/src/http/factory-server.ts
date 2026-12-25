import { registerV2Routes, type V2Data } from '@wallpaperdb/factory-http-contract';
import type { Effect } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { serveAssets } from './assets.js';
import { compressResponses } from './compression.js';
import { requestOperation } from './tracing.js';
import {
  type ReconciliationResetHttp,
  registerReconciliationReset,
} from './v2/reconciliation-reset.js';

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

export type FactoryV2Data = V2Data & {
  ciPolicy?: {
    ignoredCiChecks: Effect.Effect<readonly string[], Unavailable>;
    run<A>(operation: Effect.Effect<A, Unavailable>): Promise<A>;
  };
  reconciliationReset?: ReconciliationResetHttp;
};

function registerLiveRoutes(app: FastifyInstance, data: FactoryV2Data) {
  if (data.reconciliationReset) registerReconciliationReset(app, data.reconciliationReset);
  const ciPolicy = data.ciPolicy;
  if (ciPolicy)
    app.get('/api/v2/ci-policy', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const ignoredCiChecks = await ciPolicy.run(
        requestOperation(request.headers, 'factory.http.v2.ci-policy', ciPolicy.ignoredCiChecks)
      );
      return { ignoredCiChecks };
    });
}

export function factoryServer(
  data: FactoryV2Data,
  clientActivity?: () => () => void,
  health: FactoryHealth = {}
) {
  const app = Fastify({ bodyLimit: 20000 });
  compressResponses(app);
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
    registerV2Routes(instance, data, {
      isUnavailable: (error) => error instanceof Unavailable,
      registerRoutes: (routeApp) => registerLiveRoutes(routeApp, data),
    });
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
