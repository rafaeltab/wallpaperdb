import { serviceAuthenticator } from '@wallpaperdb/auth/service';
import { Effect, Redacted } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  type BackfillOperator,
  type BackfillStart,
  type BackfillStatus,
  Backfills,
} from '../capabilities/backfill/index.js';
import type { HttpExecution } from '../runtime.js';
import { problem } from './problems.js';

interface OperatorAccess {
  readonly projectionVersion: number;
  /** Without one, the operator routes refuse every call. */
  readonly operatorToken?: Redacted.Redacted;
}
type Response = { readonly status: number; readonly body: object };

const unauthorized = { status: 401, body: problem(401, 'unauthorized', 'Authentication required') };
const unavailable = {
  status: 503,
  body: problem(503, 'service-unavailable', 'Service unavailable'),
};

function backfill({ source, required, run, completedAt, caughtUpAt }: BackfillStatus) {
  return { source, required, state: run?.state ?? 'not-started', ...run, completedAt, caughtUpAt };
}

function startResponse(started: BackfillStart['_tag'], source: string): Response {
  switch (started) {
    case 'Started':
      return { status: 202, body: { source, state: 'running' } };
    case 'AlreadyRunning':
      return {
        status: 409,
        body: problem(409, 'backfill-already-running', 'Backfill already running'),
      };
    case 'UnknownSource':
      return { status: 404, body: problem(404, 'not-found', 'Not found') };
  }
}

/** The ingress refuses every `/internal/` path, so operators call these from the private network. */
export function installBackfills(
  app: FastifyInstance,
  execution: HttpExecution['Service'],
  { operatorToken, projectionVersion }: OperatorAccess
) {
  const authenticate = serviceAuthenticator({
    operator: operatorToken && Redacted.value(operatorToken),
  });
  const answer = async (
    request: FastifyRequest,
    reply: FastifyReply,
    operation: (
      backfills: Backfills,
      operator: BackfillOperator
    ) => Effect.Effect<Response, unknown>
  ) => {
    reply.header('Cache-Control', 'no-store');
    const operator = authenticate(request.headers.authorization);
    const { status, body } = operator
      ? await execution.run(
          Backfills.use((backfills) => operation(backfills, { operator })).pipe(
            Effect.tapError((error) => Effect.logError('Backfill operation failed', error)),
            Effect.catch(() => Effect.succeed(unavailable))
          ),
          { signal: request.gatewaySignal }
        )
      : unauthorized;
    return reply
      .code(status)
      .type(status < 400 ? 'application/json' : 'application/problem+json')
      .send(body);
  };
  app.get('/internal/backfills', { schema: { hide: true } }, (request, reply) =>
    answer(request, reply, (backfills, operator) =>
      Effect.gen(function* () {
        const catalogue = yield* backfills.catalogue();
        const sources = yield* backfills.status(operator);
        return {
          status: 200,
          body: { projectionVersion, catalogue, backfills: sources.map(backfill) },
        };
      })
    )
  );
  app.post<{ Params: { source: string } }>(
    '/internal/backfills/:source',
    { schema: { hide: true } },
    (request, reply) =>
      answer(request, reply, (backfills, operator) =>
        backfills
          .start(operator, request.params.source)
          .pipe(Effect.map(({ _tag }) => startResponse(_tag, request.params.source)))
      )
  );
}
