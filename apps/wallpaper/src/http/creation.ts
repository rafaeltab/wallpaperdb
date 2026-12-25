import { Clock, Effect, type Layer, ManagedRuntime, Metric } from 'effect';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  Creation,
  WorkflowHealth,
  type Wallpaper,
  CreatorAuthentication,
  type WallpaperOutcome,
} from '../capabilities/creation/index.js';
const problem = (status: number, reason: string) => ({
  status,
  title: reason.replaceAll('-', ' '),
  type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${reason}.md`,
});
const identity = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const sourceIntent = z.object({ candidateId: identity, intentId: identity }).strict();
function schemaOptions(schema: z.ZodTypeAny) {
  return {
    schema: { body: zodToJsonSchema(schema, { $refStrategy: 'none' }) },
    validatorCompiler: () => (value: unknown) => {
      const result = schema.safeParse(value);
      return result.success ? { value: result.data } : { error: new Error('Invalid request') };
    },
  };
}
type UploadOperation = 'create' | 'first_source';
const uploadDurationBuckets = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];
function uploadStatus(
  result:
    | { readonly kind: 'result'; readonly value: WallpaperOutcome }
    | { readonly kind: 'unauthorized' | 'failure' }
) {
  if (result.kind === 'failure') return 'error' as const;
  if (result.kind === 'result' && result.value.kind === 'wallpaper') return 'success' as const;
  return 'rejected' as const;
}
function recordUpload(
  operation: UploadOperation,
  status: 'success' | 'rejected' | 'error',
  durationMs: number
) {
  return Effect.all([
    Metric.update(
      Metric.counter('wallpaper.upload.requests.total', {
        incremental: true,
        attributes: { operation, status },
      }),
      1
    ),
    Metric.update(
      Metric.histogram('wallpaper.upload.duration_ms', {
        boundaries: uploadDurationBuckets,
        attributes: { operation },
      }),
      durationMs
    ),
  ]);
}
function respond(reply: FastifyReply, result: WallpaperOutcome, accepted = false) {
  if (result.kind !== 'wallpaper') {
    const status = result.kind === 'unavailable' ? 404 : result.kind === 'forbidden' ? 403 : 409;
    return reply
      .code(status)
      .type('application/problem+json')
      .send(problem(status, result.kind === 'unavailable' ? 'not-found' : result.kind));
  }
  return reply.code(accepted ? 202 : 200).send(publicWallpaper(result.wallpaper));
}
function publicWallpaper(w: Wallpaper) {
  return {
    wallpaperId: w.id,
    state: w.state,
    assetId: w.assetId,
    sourceId: w.sourceId,
    createdAt: w.createdAt,
    ...(w.intent ? { candidateId: w.intent.candidateId } : {}),
    ...(w.attentionRequired ? { attentionRequired: true } : {}),
  };
}
export async function registerCreationHttp<E>(
  app: FastifyInstance,
  services: Layer.Layer<Creation | CreatorAuthentication | WorkflowHealth, E>,
  options: { readonly monitorWorkflow?: boolean } = {}
) {
  const runtime = ManagedRuntime.make(services);
  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/wallpapers'))
      route.schema = { tags: ['Wallpapers'], security: [{ ownerSession: [] }], ...route.schema };
  });
  await runtime.runPromise(Creation).catch(async (error) => {
    await runtime.dispose();
    throw error;
  });
  if (options.monitorWorkflow)
    app.addHook('onRequest', async (request, reply) => {
      if (request.url !== '/ready' && request.url !== '/health') return;
      const healthy = await runtime.runPromise(WorkflowHealth.use((service) => service.check()));
      if (!healthy)
        return reply
          .code(503)
          .type('application/problem+json')
          .send(problem(503, 'service-unavailable'));
    });
  const controllers = new Set<AbortController>();
  let closing: ReturnType<typeof setTimeout> | undefined;
  app.addHook('preClose', async () => {
    closing = setTimeout(() => {
      for (const controller of controllers) controller.abort();
    }, 5000);
    closing.unref();
  });
  app.addHook('onClose', async () => {
    clearTimeout(closing);
    for (const controller of controllers) controller.abort();
    await runtime.dispose();
  });
  const run = async (
    request: FastifyRequest,
    reply: FastifyReply,
    call: (
      creation: Creation['Service'],
      owner: { namespace: string; subject: string }
    ) => Effect.Effect<WallpaperOutcome, unknown>,
    accepted = false,
    uploadOp?: UploadOperation
  ) => {
    reply.header('Cache-Control', 'no-store');
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    reply.raw.once('close', abort);
    try {
      const parent = trace
        .getSpan(propagation.extract(context.active(), request.headers))
        ?.spanContext();
      const operation = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const outcome = yield* Effect.gen(function* () {
          const auth = yield* CreatorAuthentication;
          const owner = yield* auth.verify(request.headers.authorization);
          if (!owner) return { kind: 'unauthorized' as const };
          const c = yield* Creation;
          return { kind: 'result' as const, value: yield* call(c, owner) };
        }).pipe(Effect.catch(() => Effect.succeed({ kind: 'failure' as const })));
        if (uploadOp)
          yield* recordUpload(
            uploadOp,
            uploadStatus(outcome),
            (yield* Clock.currentTimeMillis) - started
          );
        return outcome;
      });
      const result = await runtime.runPromise(
        parent ? OtelTracer.withSpanContext(operation, parent) : operation,
        { signal: controller.signal }
      );
      if (result.kind === 'result') return respond(reply, result.value, accepted);
      const status = result.kind === 'unauthorized' ? 401 : 503;
      return reply
        .code(status)
        .type('application/problem+json')
        .send(problem(status, status === 401 ? 'unauthorized' : 'service-unavailable'));
    } finally {
      controllers.delete(controller);
      request.raw.off('aborted', abort);
      reply.raw.off('close', abort);
    }
  };
  app.get('/wallpapers', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = z
      .object({
        cursor: z
          .string()
          .max(160)
          .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z~[A-Za-z0-9_-]{1,128}$/)
          .refine((value) => {
            const date = value.split('~')[0];
            return (
              date !== undefined &&
              Number.isFinite(Date.parse(date)) &&
              new Date(date).toISOString() === date
            );
          })
          .optional(),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success)
      return reply.code(400).type('application/problem+json').send(problem(400, 'invalid-request'));
    const [createdAt, id] = parsed.data.cursor?.split('~') ?? [];
    const before = createdAt && id ? { createdAt, id } : undefined;
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    reply.raw.once('close', abort);
    try {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const auth = yield* CreatorAuthentication;
          const owner = yield* auth.verify(request.headers.authorization);
          if (!owner) return { kind: 'unauthorized' as const };
          const c = yield* Creation;
          return { kind: 'list' as const, wallpapers: yield* c.list(owner, before) };
        }).pipe(Effect.catch(() => Effect.succeed({ kind: 'failure' as const }))),
        { signal: controller.signal }
      );
      if (result.kind === 'list') {
        const last = result.wallpapers.at(-1);
        return {
          wallpapers: result.wallpapers.map(publicWallpaper),
          ...(result.wallpapers.length === 100 && last
            ? { nextCursor: `${last.createdAt}~${last.id}` }
            : {}),
        };
      }
      const status = result.kind === 'unauthorized' ? 401 : 503;
      return reply
        .code(status)
        .type('application/problem+json')
        .send(problem(status, status === 401 ? 'unauthorized' : 'service-unavailable'));
    } finally {
      controllers.delete(controller);
      request.raw.off('aborted', abort);
      reply.raw.off('close', abort);
    }
  });
  app.post('/wallpapers', schemaOptions(z.object({}).strict()), (request, reply) => {
    const key = z
      .string()
      .regex(/^[\x21-\x7e]{1,128}$/)
      .safeParse(request.headers['idempotency-key']);
    if (!key.success)
      return reply.code(400).type('application/problem+json').send(problem(400, 'invalid-request'));
    const carrier: Record<string, string> = {};
    propagation.inject(propagation.extract(context.active(), request.headers), carrier);
    return run(
      request,
      reply,
      (c, owner) =>
        c.begin(owner, key.data, {
          ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
          ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
        }),
      true,
      'create'
    );
  });
  app.get<{ Params: { wallpaperId: string } }>('/wallpapers/:wallpaperId', (request, reply) =>
    run(request, reply, (c, owner) => c.get(owner, request.params.wallpaperId))
  );
  app.put<{ Params: { wallpaperId: string } }>(
    '/wallpapers/:wallpaperId/first-source',
    schemaOptions(sourceIntent),
    (request, reply) => {
      const parsed = sourceIntent.safeParse(request.body);
      if (!parsed.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      return run(
        request,
        reply,
        (c, owner) => c.expectSource(owner, request.params.wallpaperId, parsed.data),
        true,
        'first_source'
      );
    }
  );
}
