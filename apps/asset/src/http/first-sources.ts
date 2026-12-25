import type { IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { OwnerValueSchema } from '@wallpaperdb/events/schemas';
import { Context, Effect, FiberSet, Layer } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  FirstSources,
  type FirstSourcesPort,
  type FirstSourceTarget,
} from '../capabilities/first-sources/index.js';
import type { SourceOutcome } from '../capabilities/sources/index.js';
import { serviceCredential } from './service-credential.js';
import {
  acceptanceStatus,
  outcome,
  problem,
  receiveBytes,
  requestContext,
} from './source-responses.js';

interface FirstSourceExecutionPort {
  run<A, E>(
    effect: Effect.Effect<A, E, FirstSources>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}
export const FirstSourceExecution = Context.Service<FirstSourceExecutionPort>(
  'wallpaperdb.asset.http.FirstSourceExecution'
);
export const firstSourceExecutionLayer = Layer.effect(
  FirstSourceExecution,
  Effect.gen(function* () {
    yield* FirstSources;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<FirstSources>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, FirstSources>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);

const failure = {
  description: 'Problem Details',
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
};
const schema = {
  tags: ['First Sources'],
  security: [{ firstSourceService: [] }],
  headers: {
    type: 'object',
    properties: {
      'x-owner-subject': { type: 'string', description: 'The User the service acts for' },
    },
  },
  response: {
    400: failure,
    401: failure,
    404: failure,
    409: failure,
    413: failure,
    422: failure,
    503: failure,
  },
};

/** One service credential adds the first Source of the Assets its application created. */
export function registerFirstSourceRoutes(
  app: FastifyInstance,
  execution: FirstSourceExecutionPort,
  serviceToken: string | undefined
) {
  const authorized = serviceCredential(serviceToken);
  const invalid = (reply: FastifyReply, status: number, reason: string) =>
    reply.code(status).type('application/problem+json').send(problem(status, reason));
  const run = async (
    request: FastifyRequest<{ Params: { assetId: string } }>,
    reply: FastifyReply,
    use: (
      sources: FirstSourcesPort,
      target: FirstSourceTarget
    ) => Effect.Effect<SourceOutcome, unknown>,
    settle: () => void = () => undefined
  ) => {
    reply.header('Cache-Control', 'no-store');
    const refuse = (status: number, reason: string) => {
      settle();
      return invalid(reply, status, reason);
    };
    if (!authorized(request.headers.authorization)) return refuse(401, 'unauthorized');
    const owner = OwnerValueSchema.safeParse(request.headers['x-owner-subject']);
    if (!owner.success) return refuse(400, 'invalid-request');
    const target = { assetId: request.params.assetId, ownerSubject: owner.data };
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      const result = await execution.run(
        FirstSources.use((sources) => use(sources, target)).pipe(
          Effect.catch(() => Effect.succeed({ kind: 'failure' as const }))
        ),
        request.headers,
        controller.signal
      );
      if (result.kind === 'failure') return refuse(503, 'service-unavailable');
      settle();
      return outcome(reply, result, acceptanceStatus(result));
    } finally {
      reply.raw.off('close', abort);
    }
  };
  app.put<{ Params: { assetId: string } }>(
    '/internal/assets/:assetId/first-source',
    { schema: { ...schema, summary: "Upload an empty Asset's first Source" } },
    (request, reply) => {
      if (!(request.body instanceof Readable)) return invalid(reply, 400, 'invalid-request');
      const { bytes, finish } = receiveBytes(request.body, reply);
      return run(
        request,
        reply,
        (sources, target) => sources.submit(target, bytes, requestContext(request)),
        finish
      );
    }
  );
  app.post<{ Params: { assetId: string; candidateId: string } }>(
    '/internal/assets/:assetId/first-source/:candidateId/accept',
    { schema: { ...schema, summary: 'Accept the uploaded first Source' } },
    (request, reply) =>
      run(request, reply, (sources, target) =>
        sources.accept(target, request.params.candidateId, requestContext(request))
      )
  );
}
