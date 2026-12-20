import type { IncomingHttpHeaders } from 'node:http';
import { Effect } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  BulkGeneration,
  type BulkGenerationPort,
  bulkGenerationPatterns,
} from '../capabilities/bulk-generation/index.js';

export interface BulkGenerationExecution {
  run<A, E>(
    effect: Effect.Effect<A, E, BulkGeneration>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}
const problemBase = 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/';
const problems = {
  'invalid-request': { status: 400, title: 'Invalid request' },
  'plan-not-found': { status: 404, title: 'Plan not found' },
  'run-not-found': { status: 404, title: 'Run not found' },
  'run-finished': { status: 409, title: 'The run already finished' },
  'needs-replan': {
    status: 409,
    title: 'The configuration changed since the run was planned; plan and start it again',
  },
  'plan-not-ready': {
    status: 409,
    title: 'The plan is still planning; start it once it is ready',
  },
  'overlapping-run': {
    status: 409,
    title: 'An unfinished run already covers some of these Assets',
  },
  'idempotency-conflict': {
    status: 409,
    title: 'The idempotency key was used for a different request',
  },
  'configuration-changed': {
    status: 409,
    title: 'The active materialization configuration changed; retry against the new revision',
  },
  'unknown-asset-type': { status: 422, title: 'Unknown Asset type' },
  'processing-unavailable': { status: 503, title: 'Processing unavailable' },
} as const;
export type ProblemName = keyof typeof problems;
const dependencyRetryAfterSeconds = 5;

export const identifier = z.string().regex(bulkGenerationPatterns.identifier);
export const idempotencyKey = z.string().regex(bulkGenerationPatterns.idempotencyKey);
export const idempotencyHeaders = {
  type: 'object',
  required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 128 } },
} as const;
export const scope = z.union([
  z.object({ assetTypes: z.array(z.string()) }),
  z.object({ assetIds: z.array(z.string()) }),
]);

/** Inline every schema; shared references would point inside one document fragment. */
export const jsonSchema = (schema: z.ZodType) => zodToJsonSchema(schema, { $refStrategy: 'none' });
export const problemSchema = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});
export const unavailable = {
  description: 'Processing unavailable (with Retry-After)',
  headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } },
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
};

export function problem(
  reply: FastifyReply,
  name: ProblemName,
  extensions: Readonly<Record<string, string>> = {}
) {
  const { status, title } = problems[name];
  if (name === 'processing-unavailable')
    reply.header('Retry-After', String(dependencyRetryAfterSeconds));
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: `${problemBase}${name}.md`, title, status, ...extensions });
}

/** Runs one route's capability call without caching; an unavailable dependency is a 503. */
export const routeRunner =
  (execution: BulkGenerationExecution) =>
  async <A>(
    request: FastifyRequest,
    reply: FastifyReply,
    call: (bulk: BulkGenerationPort) => Effect.Effect<A, unknown>,
    respond: (value: A) => unknown
  ) => {
    reply.header('Cache-Control', 'no-store');
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    try {
      const result = await execution.run(
        Effect.gen(function* () {
          return { ok: true as const, value: yield* call(yield* BulkGeneration) };
        }).pipe(Effect.catch(() => Effect.succeed({ ok: false as const }))),
        request.headers,
        controller.signal
      );
      return result.ok ? await respond(result.value) : problem(reply, 'processing-unavailable');
    } finally {
      request.raw.off('aborted', abort);
    }
  };
