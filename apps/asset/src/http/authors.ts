import type { IncomingHttpHeaders } from 'node:http';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import type { ServiceAuthenticator } from '@wallpaperdb/auth/service';
import { z } from 'zod';
import { AuthorAuthentication } from '../adapters/authors/index.js';
import { Lifecycle } from '../capabilities/lifecycle/index.js';
export interface AuthorExecution {
  run<A, E>(
    effect: Effect.Effect<A, E, AuthorAuthentication | Lifecycle>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}
const problem = (status: number, name: string, title: string) => ({
  type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`,
  status,
  title,
});
export function registerAuthorRoutes(app: FastifyInstance, execution?: AuthorExecution) {
  app.get<{ Params: { assetId: string } }>(
    '/assets/:assetId/sources',
    {
      schema: {
        summary: "Inspect the authenticated Owner's active Sources",
        tags: ['Assets'],
        params: {
          type: 'object',
          required: ['assetId'],
          properties: { assetId: { type: 'string', minLength: 1, maxLength: 256 } },
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!execution)
        return reply
          .code(401)
          .type('application/problem+json')
          .send(problem(401, 'unauthorized', 'Authentication required'));
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.raw.once('aborted', abort);
      reply.raw.once('close', abort);
      try {
        const result = await execution.run(
          Effect.gen(function* () {
            const authentication = yield* AuthorAuthentication;
            const owner = yield* authentication.verify(request.headers.authorization);
            if (!owner)
              return { status: 401, body: problem(401, 'unauthorized', 'Authentication required') };
            const lifecycle = yield* Lifecycle;
            const inspected = yield* lifecycle.inspect(owner, request.params.assetId);
            return inspected.kind === 'found'
              ? { status: 200, body: inspected.asset }
              : { status: 404, body: problem(404, 'not-found', 'Asset unavailable') };
          }).pipe(
            Effect.catch(() =>
              Effect.succeed({
                status: 503,
                body: problem(503, 'service-unavailable', 'Service unavailable'),
              })
            )
          ),
          request.headers,
          controller.signal
        );
        return reply
          .code(result.status)
          .type(result.status === 200 ? 'application/json' : 'application/problem+json')
          .send(result.body);
      } finally {
        request.raw.off('aborted', abort);
        reply.raw.off('close', abort);
      }
    }
  );
}
const ownerPage = z
  .object({
    ownerSubject: z.string().min(1).max(256),
    cursor: z
      .string()
      .regex(/^[1-9][0-9]{0,15}$/)
      .transform(Number)
      .pipe(z.number().safe())
      .optional(),
  })
  .strict();
/** Internal: a calling service lists an Owner's live Assets for a data export; see ADR 0018.
 * The Owner travels in the body because request URLs reach logs and traces. */
export function registerOwnerReadRoutes(
  app: FastifyInstance,
  execution: AuthorExecution,
  authenticate: ServiceAuthenticator<'user'>
) {
  app.post('/internal/owned-assets', { schema: { hide: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const refuse = (status: number, name: string, title: string) =>
      reply
        .code(status)
        .type('application/problem+json')
        .send(problem(status, name, title));
    const caller = authenticate(request.headers.authorization);
    if (!caller) return refuse(401, 'unauthorized', 'Authentication required');
    const parsed = ownerPage.safeParse(request.body);
    if (!parsed.success) return refuse(400, 'invalid-request', 'Invalid request');
    const { ownerSubject, cursor } = parsed.data;
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      const page = await execution.run(
        Lifecycle.use((lifecycle) => lifecycle.owned(caller, ownerSubject, cursor)).pipe(
          Effect.catch(() => Effect.succeed(null))
        ),
        request.headers,
        controller.signal
      );
      if (!page) return refuse(503, 'service-unavailable', 'Service unavailable');
      return reply.send({
        assets: page.assets.map(({ id, ...asset }) => ({ assetId: id, ...asset })),
        ...(page.next === null ? {} : { nextCursor: String(page.next) }),
      });
    } finally {
      reply.raw.off('close', abort);
    }
  });
}
