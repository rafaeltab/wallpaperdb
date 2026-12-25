import { privateError, requestLogSerializers } from '@wallpaperdb/telemetry';
import cors from '@fastify/cors';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { STATUS_CODES, type IncomingHttpHeaders } from 'node:http';
import { registerOpenAPI } from '@wallpaperdb/openapi';
import { Context, Effect, FiberSet, Layer, ManagedRuntime, Schema } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { Availability } from '../capabilities/availability/index.js';
import type { ServiceAuthenticator } from '@wallpaperdb/auth/service';
import {
  registerAuthorRoutes,
  registerOwnerReadRoutes,
  type AuthorExecution as AuthorExecutionPort,
} from './authors.js';
import { AuthorAuthentication } from '../adapters/authors/index.js';
import { Lifecycle } from '../capabilities/lifecycle/index.js';
import { tracingLayer } from '../runtime.js';
import { Sources, type TemporaryPictures } from '../capabilities/sources/index.js';
import { registerSourceRoutes, type SourceExecution as SourceExecutionPort } from './sources.js';
import {
  registerTemporaryPictureRoutes,
  TemporaryPictureExecution,
  temporaryPictureExecutionLayer,
} from './temporary-pictures.js';
import { Inspection } from '../capabilities/inspection/index.js';
import {
  registerInspectionRoutes,
  type InspectionExecution as InspectionExecutionPort,
} from './inspection.js';
import type { AnalysisInputs } from '../capabilities/analysis-inputs/index.js';
import {
  AnalysisInputExecution,
  analysisInputExecutionLayer,
  registerAnalysisInputRoutes,
} from './analysis-inputs.js';
import type { AnnouncedCapabilities } from '../capabilities/announcements/index.js';
import {
  BackfillExecution,
  backfillExecutionLayer,
  type BackfillExecutionPort,
  registerWallpaperAssetBackfill,
} from './backfill.js';
import type { FirstSources } from '../capabilities/first-sources/index.js';
import {
  FirstSourceExecution,
  firstSourceExecutionLayer,
  registerFirstSourceRoutes,
} from './first-sources.js';
import { registerRenditionRoutes } from './renditions.js';
import { BulkGeneration } from '../capabilities/bulk-generation/index.js';
import {
  registerBulkGenerationRoutes,
  type BulkGenerationExecution as BulkGenerationExecutionPort,
} from './bulk-generation.js';

export interface ConnectionsState {
  isShuttingDown: boolean;
  connectionsInitialized: boolean;
}
declare module 'fastify' {
  interface FastifyInstance {
    connectionsState: ConnectionsState;
  }
}
export interface HttpConfig {
  readonly nodeEnv: 'development' | 'production' | 'test';
  readonly port: number;
}
const isTransportError = Schema.is(
  Schema.Struct({ code: Schema.String, statusCode: Schema.Number })
);
const unavailableFields = {
  status: { type: 'integer', enum: [503] },
  timestamp: { type: 'string' },
};
const unavailableRequired = ['type', 'title', 'status', 'timestamp'];
function problem(status: number, name: string, title: string) {
  return {
    type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`,
    title,
    status,
  };
}
interface HttpExecution {
  run<A, E>(
    effect: Effect.Effect<A, E, Availability>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}
const HttpExecution = Context.Service<HttpExecution>('wallpaperdb.asset.http.Execution');
const executionLayer = Layer.effect(
  HttpExecution,
  Effect.gen(function* () {
    yield* Availability;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<Availability>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, Availability>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const active = context.active();
        const parent = (
          trace.getSpan(active) ?? trace.getSpan(propagation.extract(active, headers))
        )?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);
const AuthorExecution = Context.Service<AuthorExecutionPort>(
  'wallpaperdb.asset.http.AuthorExecution'
);
const authorExecutionLayer = Layer.effect(
  AuthorExecution,
  Effect.gen(function* () {
    yield* AuthorAuthentication;
    yield* Lifecycle;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<AuthorAuthentication | Lifecycle>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, AuthorAuthentication | Lifecycle>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);
const SourceExecution = Context.Service<SourceExecutionPort>(
  'wallpaperdb.asset.http.SourceExecution'
);
const sourceExecutionLayer = Layer.effect(
  SourceExecution,
  Effect.gen(function* () {
    yield* AuthorAuthentication;
    yield* Sources;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<AuthorAuthentication | Sources>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, AuthorAuthentication | Sources>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);
const InspectionExecution = Context.Service<InspectionExecutionPort>(
  'wallpaperdb.asset.http.InspectionExecution'
);
const inspectionExecutionLayer = Layer.effect(
  InspectionExecution,
  Effect.gen(function* () {
    yield* Inspection;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<Inspection>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, Inspection>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);
const BulkGenerationExecution = Context.Service<BulkGenerationExecutionPort>(
  'wallpaperdb.asset.http.BulkGenerationExecution'
);
const bulkGenerationExecutionLayer = Layer.effect(
  BulkGenerationExecution,
  Effect.gen(function* () {
    yield* BulkGeneration;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<BulkGeneration>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, BulkGeneration>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);
interface ExecutionServices<EAuthor, ESource, EInspection, EBulk, EAnalysis, EFirst, ETemporary> {
  readonly firstSourceServices?: Layer.Layer<FirstSources, EFirst>;
  readonly analysisInputServices?: Layer.Layer<AnalysisInputs, EAnalysis>;
  readonly backfillServices?: Layer.Layer<AnnouncedCapabilities, unknown>;
  readonly authorServices?: Layer.Layer<AuthorAuthentication | Lifecycle, EAuthor>;
  readonly sourceServices?: Layer.Layer<AuthorAuthentication | Sources, ESource>;
  readonly temporaryPictureServices?: Layer.Layer<
    AuthorAuthentication | TemporaryPictures,
    ETemporary
  >;
  readonly inspectionServices?: Layer.Layer<Inspection, EInspection>;
  readonly bulkGenerationServices?: Layer.Layer<BulkGeneration, EBulk>;
}
/** Route executions; one whose services are absent refuses every call. */
function routeExecutions<EAuthor, ESource, EInspection, EBulk, EAnalysis, EFirst, ETemporary>(
  options: ExecutionServices<EAuthor, ESource, EInspection, EBulk, EAnalysis, EFirst, ETemporary>
) {
  const firstSourceExecution = options.firstSourceServices
    ? firstSourceExecutionLayer.pipe(Layer.provide(options.firstSourceServices))
    : Layer.succeed(FirstSourceExecution, {
        run: () => Promise.reject(new Error('First Sources are not configured')),
      });
  const analysisInputExecution = options.analysisInputServices
    ? analysisInputExecutionLayer.pipe(Layer.provide(options.analysisInputServices))
    : Layer.succeed(AnalysisInputExecution, {
        run: () => Promise.reject(new Error('Analysis inputs are not configured')),
      });
  const authorExecution = options.authorServices
    ? authorExecutionLayer.pipe(Layer.provide(options.authorServices))
    : Layer.succeed(AuthorExecution, {
        run: () => Promise.reject(new Error('Author services are not configured')),
      });
  const sourceExecution = options.sourceServices
    ? sourceExecutionLayer.pipe(Layer.provide(options.sourceServices))
    : Layer.succeed(SourceExecution, {
        run: () => Promise.reject(new Error('Sources are not configured')),
      });
  const temporaryPictureExecution = options.temporaryPictureServices
    ? temporaryPictureExecutionLayer.pipe(Layer.provide(options.temporaryPictureServices))
    : Layer.succeed(TemporaryPictureExecution, {
        run: () => Promise.reject(new Error('Temporary pictures are not configured')),
      });
  const inspectionExecution = options.inspectionServices
    ? inspectionExecutionLayer.pipe(Layer.provide(options.inspectionServices))
    : Layer.succeed(InspectionExecution, {
        run: () => Promise.reject(new Error('Inspection is not configured')),
      });
  const bulkGenerationExecution = options.bulkGenerationServices
    ? bulkGenerationExecutionLayer.pipe(Layer.provide(options.bulkGenerationServices))
    : Layer.succeed(BulkGenerationExecution, {
        run: () => Promise.reject(new Error('Bulk generation is not configured')),
      });
  const backfillExecution = options.backfillServices
    ? backfillExecutionLayer.pipe(Layer.provide(options.backfillServices))
    : Layer.succeed(BackfillExecution, {
        run: () => Promise.reject(new Error('Backfill is not configured')),
      });
  return Layer.mergeAll(
    backfillExecution,
    authorExecution,
    sourceExecution,
    temporaryPictureExecution,
    inspectionExecution,
    bulkGenerationExecution,
    analysisInputExecution,
    firstSourceExecution
  );
}
const allowedOrigins = ({ nodeEnv }: HttpConfig) =>
  nodeEnv === 'development'
    ? [/^https?:\/\/localhost:\d+$/, /^https?:\/\/127\.0\.0\.1:\d+$/]
    : false;
async function registerOwnerReads(
  app: FastifyInstance,
  options: {
    readonly authorServices?: unknown;
    readonly authenticateService?: ServiceAuthenticator<'user'>;
  },
  execution: () => Promise<AuthorExecutionPort>
) {
  if (options.authorServices && options.authenticateService)
    registerOwnerReadRoutes(app, await execution(), options.authenticateService);
}
async function registerBackfill(
  app: FastifyInstance,
  options: { readonly backfillServices?: unknown; readonly gatewayBackfillServiceToken?: string },
  execution: () => Promise<BackfillExecutionPort>
) {
  if (options.backfillServices)
    registerWallpaperAssetBackfill(app, await execution(), options.gatewayBackfillServiceToken);
}

export async function createHttpApp<
  E,
  EAuthor = never,
  ESource = never,
  EInspection = never,
  EBulk = never,
  EAnalysis = never,
  EFirst = never,
  ETemporary = never,
>(
  config: HttpConfig,
  services: Layer.Layer<Availability, E>,
  options: {
    readonly logger?: boolean;
    readonly signal?: AbortSignal;
    readonly shutdownTimeoutMs?: number;
    /** Credential of the one analysis caller; without it every analysis read is refused. */
    readonly analysisServiceToken?: string;
    /** User's credential; without it every first Source is refused. */
    readonly firstSourceServiceToken?: string;
    /** Gateway's credential; without it every backfill read is refused. */
    readonly gatewayBackfillServiceToken?: string;
    readonly authenticateService?: ServiceAuthenticator<'user'>;
  } & ExecutionServices<EAuthor, ESource, EInspection, EBulk, EAnalysis, EFirst, ETemporary> = {}
): Promise<FastifyInstance> {
  const graph = Layer.mergeAll(
    executionLayer.pipe(Layer.provide(services)),
    routeExecutions(options)
  ).pipe(Layer.provide(tracingLayer));
  const runtime = ManagedRuntime.make(graph);
  const app = Fastify({
    logger: options.logger === true && { serializers: requestLogSerializers },
    forceCloseConnections: 'idle',
    // Long enough for the largest upload at 4 Mbit/s. A silent connection still closes sooner.
    requestTimeout: 120000,
    http: { headersTimeout: 10000 },
    connectionTimeout: 10000,
  });
  app.decorate('connectionsState', { isShuttingDown: false, connectionsInitialized: false });
  let shutdownDeadline: ReturnType<typeof setTimeout> | undefined;
  app.addHook('preClose', async () => {
    app.connectionsState.isShuttingDown = true;
    shutdownDeadline = setTimeout(
      () => app.server.closeAllConnections(),
      options.shutdownTimeoutMs ?? 5000
    );
    shutdownDeadline.unref();
  });
  app.addHook('onClose', async () => {
    clearTimeout(shutdownDeadline);
    await runtime.dispose();
  });
  app.setNotFoundHandler((_request, reply) =>
    reply
      .code(404)
      .type('application/problem+json')
      .send(problem(404, 'not-found', 'Not found'))
  );
  app.setErrorHandler((error, request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.removeHeader('Content-Length');
    if (
      isTransportError(error) &&
      Object.hasOwn(Fastify.errorCodes, error.code) &&
      Number.isInteger(error.statusCode) &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    ) {
      return reply
        .code(error.statusCode)
        .type('application/problem+json')
        .send(
          problem(
            error.statusCode,
            'invalid-request',
            STATUS_CODES[error.statusCode] ?? 'Invalid request'
          )
        );
    }
    request.log.error({ err: privateError(error) }, 'Asset request failed');
    return reply
      .code(500)
      .type('application/problem+json')
      .send(problem(500, 'generic-server', 'Internal server error'));
  });
  try {
    const { run } = await runtime.runPromise(HttpExecution, { signal: options.signal });
    await app.register(cors, {
      origin: allowedOrigins(config),
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'X-Correlation-ID',
        'If-None-Match',
      ],
      exposedHeaders: ['ETag', 'Content-Disposition', 'Retry-After'],
      credentials: true,
    });
    await registerOpenAPI(app, {
      title: 'WallpaperDB Asset API',
      securitySchemes: {
        ownerSession: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        analysisService: { type: 'http', scheme: 'bearer' },
        firstSourceService: { type: 'http', scheme: 'bearer' },
      },
      version: '1.0.0',
      description: 'Manages Assets and delivers Renditions.',
      servers:
        config.nodeEnv === 'production'
          ? undefined
          : [{ url: `http://localhost:${config.port}`, description: 'Local development server' }],
    });
    app.get(
      '/health',
      {
        schema: {
          summary: 'Dependency health',
          tags: ['Health'],
          response: {
            200: { $ref: 'HealthResponse#' },
            503: {
              description: 'Service is degraded, unhealthy, or shutting down',
              content: {
                'application/problem+json': {
                  schema: {
                    allOf: [
                      { $ref: 'ProblemDetails#' },
                      {
                        type: 'object',
                        required: [...unavailableRequired, 'healthStatus', 'checks'],
                        properties: {
                          ...unavailableFields,
                          healthStatus: {
                            type: 'string',
                            enum: ['degraded', 'unhealthy', 'shutting_down'],
                          },
                          checks: { type: 'object', additionalProperties: { type: 'boolean' } },
                          totalDurationMs: { type: 'number' },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const result = await run(
          Availability.use((service) => service.health(app.connectionsState.isShuttingDown)),
          request.headers
        );
        if (result.status === 'healthy') return result;
        return reply
          .code(503)
          .type('application/problem+json')
          .send({
            ...result,
            ...problem(503, 'service-unavailable', 'Service unavailable'),
            healthStatus: result.status,
          });
      }
    );
    app.get(
      '/ready',
      {
        schema: {
          summary: 'Readiness',
          tags: ['Health'],
          response: {
            200: { $ref: 'ReadyResponse#' },
            503: {
              description: 'Service is not initialized or is shutting down',
              content: {
                'application/problem+json': {
                  schema: {
                    allOf: [
                      { $ref: 'ProblemDetails#' },
                      {
                        type: 'object',
                        required: [...unavailableRequired, 'ready', 'reason'],
                        properties: {
                          ...unavailableFields,
                          ready: { type: 'boolean', enum: [false] },
                          reason: { type: 'string' },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const result = await run(
          Availability.use((service) =>
            service.ready(
              app.connectionsState.isShuttingDown,
              app.connectionsState.connectionsInitialized
            )
          ),
          request.headers
        );
        if (result.ready) return result;
        return reply
          .code(503)
          .type('application/problem+json')
          .send({ ...problem(503, 'service-unavailable', 'Service unavailable'), ...result });
      }
    );
    if (options.inspectionServices)
      registerInspectionRoutes(app, await runtime.runPromise(InspectionExecution));
    if (options.bulkGenerationServices)
      registerBulkGenerationRoutes(app, await runtime.runPromise(BulkGenerationExecution));
    if (options.analysisInputServices)
      registerAnalysisInputRoutes(
        app,
        await runtime.runPromise(AnalysisInputExecution),
        options.analysisServiceToken
      );
    await registerBackfill(app, options, () => runtime.runPromise(BackfillExecution));
    if (options.sourceServices) {
      const execution = await runtime.runPromise(SourceExecution);
      registerSourceRoutes(app, execution);
      registerRenditionRoutes(app, execution);
      if (options.temporaryPictureServices)
        registerTemporaryPictureRoutes(app, await runtime.runPromise(TemporaryPictureExecution));
      if (options.firstSourceServices)
        registerFirstSourceRoutes(
          app,
          await runtime.runPromise(FirstSourceExecution),
          options.firstSourceServiceToken
        );
    } else
      registerAuthorRoutes(
        app,
        options.authorServices ? await runtime.runPromise(AuthorExecution) : undefined
      );
    await registerOwnerReads(app, options, () => runtime.runPromise(AuthorExecution));
    await app.ready();
    app.connectionsState.connectionsInitialized = true;
    return app;
  } catch (error) {
    await app.close().catch(() => undefined);
    await runtime.dispose();
    throw error;
  }
}
