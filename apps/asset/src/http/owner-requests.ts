import type { IncomingHttpHeaders } from 'node:http';
import { Effect } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AuthorAuthentication } from '../adapters/authors/index.js';
import type { Owner } from '../capabilities/lifecycle/index.js';
import { SourceFailure } from '../capabilities/sources/index.js';
import { problem } from './source-responses.js';

export interface OwnerExecution<Services> {
  run<A, E>(
    effect: Effect.Effect<A, E, AuthorAuthentication | Services>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}

/** Processing slots free up within seconds. */
const busyRetryAfterSeconds = 5;
/** Work whose duration depends on the picture. Other deadlines, such as storage's, do not. */
const pictureWork: ReadonlySet<string> = new Set(['crop-picture', 'inspect-mandatory']);
const failureKind = (cause: unknown) => {
  if (!(cause instanceof SourceFailure)) return 'failure' as const;
  if (cause.bound === 'deadline' && pictureWork.has(cause.operation)) return 'timeout' as const;
  return cause.bound === 'capacity' || cause.bound === 'deadline'
    ? ('busy' as const)
    : ('failure' as const);
};

/** Runs one request for the authenticated Owner, and interrupts it when the client goes away. */
export function ownerRequests<Services>(execution: OwnerExecution<Services>) {
  return async <A>(
    request: FastifyRequest,
    reply: FastifyReply,
    call: (owner: Owner) => Effect.Effect<A, unknown, Services>,
    respond: (value: A) => unknown
  ) => {
    reply.header('Cache-Control', 'no-store');
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    reply.raw.once('close', abort);
    const refuse = (status: number, reason: string) =>
      reply.code(status).type('application/problem+json').send(problem(status, reason));
    try {
      const result = await execution.run(
        Effect.gen(function* () {
          const auth = yield* AuthorAuthentication;
          const owner = yield* auth.verify(request.headers.authorization);
          if (!owner) return { kind: 'unauthorized' as const };
          return { kind: 'result' as const, value: yield* call(owner) };
        }).pipe(Effect.catch((cause) => Effect.succeed({ kind: failureKind(cause) }))),
        request.headers,
        controller.signal
      );
      switch (result.kind) {
        case 'result':
          return await respond(result.value);
        case 'unauthorized':
          return refuse(401, 'unauthorized');
        case 'busy':
          reply.header('Retry-After', String(busyRetryAfterSeconds));
          return refuse(503, 'processing-busy');
        case 'timeout':
          return refuse(503, 'processing-timeout');
        case 'failure':
          return refuse(503, 'service-unavailable');
      }
    } finally {
      request.raw.off('aborted', abort);
      // A streamed original retains request cancellation until its response finishes.
      if (!reply.sent) reply.raw.off('close', abort);
    }
  };
}
