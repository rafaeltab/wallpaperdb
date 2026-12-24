import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { Context, Effect, FiberSet, Layer } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AnalysisInputs,
  type AnalysisAdmission,
  type AnalysisInput,
} from '../capabilities/analysis-inputs/index.js';

interface AnalysisInputExecutionPort {
  run<A, E>(
    effect: Effect.Effect<A, E, AnalysisInputs>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}
export const AnalysisInputExecution = Context.Service<AnalysisInputExecutionPort>(
  'wallpaperdb.asset.http.AnalysisInputExecution'
);
export const analysisInputExecutionLayer = Layer.effect(
  AnalysisInputExecution,
  Effect.gen(function* () {
    yield* AnalysisInputs;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<AnalysisInputs>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, AnalysisInputs>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);

const refusals = {
  unauthorized: { status: 401, type: 'unauthorized', title: 'Unauthorized' },
  unknown: { status: 404, type: 'not-found', title: 'Analysis input not found' },
  deleted: { status: 403, type: 'asset-deleted', title: 'Asset deleted' },
  unavailable: {
    status: 410,
    type: 'analysis-input-unavailable',
    title: 'Analysis input no longer available',
  },
  failure: { status: 503, type: 'service-unavailable', title: 'Service unavailable' },
} as const;
function refuse(reply: FastifyReply, kind: keyof typeof refusals) {
  const { status, type, title } = refusals[kind];
  return reply
    .code(status)
    .type('application/problem+json')
    .send({
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${type}.md`,
      title,
      status,
    });
}
const describe = (reply: FastifyReply, input: AnalysisInput) =>
  reply
    .type(input.facts.mimeType)
    .header('Content-Length', input.facts.byteLength)
    .header('X-Asset-ID', input.assetId)
    .header('X-Source-ID', input.sourceId)
    .header('X-Content-SHA256', input.facts.digest);

/** Exact bytes for one service credential, whose only purpose is wallpaper color analysis. */
export function registerAnalysisInputRoutes(
  app: FastifyInstance,
  execution: AnalysisInputExecutionPort,
  serviceToken: string | undefined
) {
  const expected = serviceToken ? Buffer.from(`Bearer ${serviceToken}`) : undefined;
  const authorized = (header: string | undefined) => {
    const supplied = Buffer.from(header ?? '');
    return (
      expected !== undefined &&
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected)
    );
  };
  const url = '/internal/analysis-inputs/:analysisInputId';
  const failure = {
    description: 'Problem Details',
    content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
  };
  const schema = {
    tags: ['Analysis inputs'],
    security: [{ analysisService: [] }],
    params: {
      type: 'object',
      required: ['analysisInputId'],
      properties: { analysisInputId: { type: 'string', minLength: 1, maxLength: 256 } },
    },
    response: { 401: failure, 403: failure, 404: failure, 410: failure, 503: failure },
  };
  type Input = { Params: { analysisInputId: string } };
  const guarded = async <A extends { readonly kind: string }>(
    request: FastifyRequest,
    reply: FastifyReply,
    use: (inputs: AnalysisInputs['Service']) => Effect.Effect<A, unknown>
  ) => {
    reply.header('Cache-Control', 'no-store');
    if (!authorized(request.headers.authorization)) return { kind: 'unauthorized' as const };
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      return await execution.run(
        AnalysisInputs.use(use).pipe(
          Effect.catch(() => Effect.succeed({ kind: 'failure' as const }))
        ),
        request.headers,
        controller.signal
      );
    } finally {
      reply.raw.off('close', abort);
    }
  };
  app.head<Input>(
    url,
    { schema: { ...schema, summary: 'Whether the bound bytes may still be read' } },
    async (request, reply) => {
      const outcome = await guarded<AnalysisAdmission>(request, reply, (inputs) =>
        inputs.inspect('wallpaper-colors', request.params.analysisInputId)
      );
      return outcome.kind === 'available'
        ? describe(reply, outcome.input).send()
        : refuse(reply, outcome.kind);
    }
  );
  app.get<Input>(
    url,
    {
      exposeHeadRoute: false,
      schema: { ...schema, summary: 'Exact bytes of one first Default Source' },
    },
    async (request, reply) => {
      const outcome = await guarded(request, reply, (inputs) =>
        inputs.open('wallpaper-colors', request.params.analysisInputId)
      );
      if (outcome.kind !== 'opened') return refuse(reply, outcome.kind);
      const body = Readable.from(outcome.bytes);
      const close = () => {
        body.destroy();
        void execution.run(outcome.close(), request.headers).catch(() => undefined);
      };
      if (reply.raw.destroyed) close();
      reply.raw.once('close', close);
      return describe(reply, outcome.input).send(body);
    }
  );
}
