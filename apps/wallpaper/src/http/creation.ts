import { Clock, Effect, type Layer, ManagedRuntime, Metric } from 'effect';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ServiceAuthenticator } from '@wallpaperdb/auth/service';
import {
  Creation,
  WorkflowHealth,
  type Creator,
  type LiveWallpaper,
  CreatorAuthentication,
  type WallpaperOutcome,
} from '../capabilities/creation/index.js';
import { registerWallpaperBackfill } from './backfill.js';
const problem = (status: number, reason: string) => ({
  status,
  title: reason.replaceAll('-', ' '),
  type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${reason}.md`,
});
const identity = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const sourceIntent = z.object({ candidateId: identity, intentId: identity }).strict();
const pageCursor = z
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
  });
const contributorPage = z
  .object({ contributorId: z.string().min(1).max(256), cursor: pageCursor.optional() })
  .strict();
function pagePosition(cursor: string | undefined) {
  const [createdAt, id] = cursor?.split('~') ?? [];
  return createdAt && id ? { createdAt, id } : undefined;
}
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
const refusalStatus = {
  unavailable: 404,
  forbidden: 403,
  conflict: 409,
  'contributor-erased': 410,
};
function respond(reply: FastifyReply, result: WallpaperOutcome, accepted = false) {
  if (result.kind !== 'wallpaper') {
    const status = refusalStatus[result.kind];
    return reply
      .code(status)
      .type('application/problem+json')
      .send(problem(status, result.kind === 'unavailable' ? 'not-found' : result.kind));
  }
  return reply.code(accepted ? 202 : 200).send(publicWallpaper(result.wallpaper));
}
function publicWallpaper(w: LiveWallpaper) {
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
function wallpaperPage(wallpapers: readonly LiveWallpaper[]) {
  const last = wallpapers.at(-1);
  return {
    wallpapers: wallpapers.map(publicWallpaper),
    ...(wallpapers.length === 100 && last ? { nextCursor: `${last.createdAt}~${last.id}` } : {}),
  };
}
/** User reads a contributor's Wallpapers for a data export; see ADR 0018. */
export interface ContributorReads {
  readonly authenticate: ServiceAuthenticator<'user'>;
  readonly contributorNamespace: string;
}
export interface CreationHttpOptions {
  readonly monitorWorkflow?: boolean;
  readonly contributorReads?: ContributorReads;
  readonly gatewayBackfill?: { readonly token: string | undefined };
}
export async function registerCreationHttp<E>(
  app: FastifyInstance,
  services: Layer.Layer<Creation | CreatorAuthentication | WorkflowHealth, E>,
  options: CreationHttpOptions = {}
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
  const execute = async <A>(
    request: FastifyRequest,
    reply: FastifyReply,
    operation: Effect.Effect<A, unknown, Creation | CreatorAuthentication | WorkflowHealth>,
    send: (value: A) => unknown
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
      const settled = operation.pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() => Effect.succeed({ ok: false as const }))
      );
      const result = await runtime.runPromise(
        parent ? OtelTracer.withSpanContext(settled, parent) : settled,
        { signal: controller.signal }
      );
      if (result.ok) return send(result.value);
      return reply
        .code(503)
        .type('application/problem+json')
        .send(problem(503, 'service-unavailable'));
    } finally {
      controllers.delete(controller);
      request.raw.off('aborted', abort);
      reply.raw.off('close', abort);
    }
  };
  const unauthorized = (reply: FastifyReply) =>
    reply.code(401).type('application/problem+json').send(problem(401, 'unauthorized'));
  const executeAsCreator = <A>(
    request: FastifyRequest,
    reply: FastifyReply,
    call: (creation: Creation['Service'], owner: Creator) => Effect.Effect<A, unknown>,
    send: (value: A) => unknown
  ) =>
    execute(
      request,
      reply,
      Effect.gen(function* () {
        const auth = yield* CreatorAuthentication;
        const owner = yield* auth.verify(request.headers.authorization);
        return owner ? { value: yield* call(yield* Creation, owner) } : null;
      }),
      (result) => (result ? send(result.value) : unauthorized(reply))
    );
  const run = (
    request: FastifyRequest,
    reply: FastifyReply,
    call: (
      creation: Creation['Service'],
      owner: Creator
    ) => Effect.Effect<WallpaperOutcome, unknown>,
    accepted = false,
    uploadOp?: UploadOperation
  ) =>
    execute(
      request,
      reply,
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const outcome = yield* Effect.gen(function* () {
          const auth = yield* CreatorAuthentication;
          const owner = yield* auth.verify(request.headers.authorization);
          if (!owner) return { kind: 'unauthorized' as const };
          return { kind: 'result' as const, value: yield* call(yield* Creation, owner) };
        }).pipe(Effect.catch(() => Effect.succeed({ kind: 'failure' as const })));
        if (uploadOp)
          yield* recordUpload(
            uploadOp,
            uploadStatus(outcome),
            (yield* Clock.currentTimeMillis) - started
          );
        return outcome;
      }),
      (result) =>
        result.kind === 'result'
          ? respond(reply, result.value, accepted)
          : result.kind === 'unauthorized'
            ? unauthorized(reply)
            : reply
                .code(503)
                .type('application/problem+json')
                .send(problem(503, 'service-unavailable'))
    );
  app.get('/wallpapers', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = z
      .object({
        cursor: pageCursor.optional(),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success)
      return reply.code(400).type('application/problem+json').send(problem(400, 'invalid-request'));
    const before = pagePosition(parsed.data.cursor);
    return executeAsCreator(request, reply, (c, owner) => c.list(owner, before), wallpaperPage);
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
  if (options.gatewayBackfill)
    registerWallpaperBackfill(app, options.gatewayBackfill.token, (effect, headers, signal) => {
      const active = context.active();
      const parent = (
        trace.getSpan(active) ?? trace.getSpan(propagation.extract(active, headers))
      )?.spanContext();
      return runtime.runPromise(parent ? OtelTracer.withSpanContext(effect, parent) : effect, {
        signal,
      });
    });
  const reads = options.contributorReads;
  if (!reads) return;
  // The contributor travels in the body: request URLs reach logs and traces.
  app.post(
    '/internal/contributor-wallpapers',
    { schema: { hide: true } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!reads.authenticate(request.headers.authorization)) return unauthorized(reply);
      const parsed = contributorPage.safeParse(request.body);
      if (!parsed.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      const { contributorId, cursor } = parsed.data;
      const owner = { namespace: reads.contributorNamespace, subject: contributorId };
      return execute(
        request,
        reply,
        Creation.use((creation) => creation.list(owner, pagePosition(cursor))),
        wallpaperPage
      );
    }
  );
}
