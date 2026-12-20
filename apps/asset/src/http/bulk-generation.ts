import type { IncomingHttpHeaders } from 'node:http';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  BulkGeneration,
  type BulkGenerationPort,
  bulkGenerationLimits,
  bulkGenerationPatterns,
  type Plan,
  type PlanRejection,
  type SummaryKey,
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
type ProblemName = keyof typeof problems;
const dependencyRetryAfterSeconds = 5;

const identifier = z.string().regex(bulkGenerationPatterns.identifier);
const planRequest = z.union([
  z
    .object({
      assetTypes: z.array(identifier).min(1).max(bulkGenerationLimits.maxAssetTypes),
    })
    .strict()
    .describe('Every current Asset of these types.'),
  z
    .object({ assetIds: z.array(identifier).min(1).max(bulkGenerationLimits.maxAssetIds) })
    .strict()
    .describe('These Assets.'),
]);
const idempotencyKey = z.string().regex(bulkGenerationPatterns.idempotencyKey);
const scope = z.union([
  z.object({ assetTypes: z.array(z.string()) }),
  z.object({ assetIds: z.array(z.string()) }),
]);
const planReference = z.object({
  planId: z.string(),
  revision: z.string().describe('Materialization revision the plan is bound to.'),
  highWaterMark: z
    .number()
    .int()
    .describe('Assets created after this population position are not in the plan.'),
  scope,
  createdAt: z.string().datetime(),
});
const targetSummary = z.object({
  assetType: z.string(),
  target: z.string().describe('Canonical Rendition request identity of the target.'),
  configured: z
    .boolean()
    .describe('False for a target the Asset type no longer configures; it only counts retired.'),
  applicable: z
    .number()
    .int()
    .describe('Assets of the type, except those found inapplicable under the plan revision.'),
  new: z.number().int().describe('Applicable Assets not yet settled under the plan revision.'),
  unchanged: z.number().int().describe('Applicable Assets already settled under the revision.'),
  retired: z.number().int().describe('Assets with an outcome for a target no longer configured.'),
});
const planView = planReference.extend({
  state: z.enum(['planning', 'planned']),
  readiness: z
    .enum(['planning', 'ready', 'stale'])
    .describe('Stale when the active materialization revision is no longer the plan revision.'),
  activeRevision: z.string().nullable(),
  assets: z.number().int().describe('Population Assets summarized so far.'),
  plannedAt: z.string().datetime().optional(),
  targets: z.array(targetSummary).max(bulkGenerationLimits.maxSummaryPage),
  nextCursor: z.string().optional().describe('Pass as `after` to read the next page.'),
});
const configuration = z.object({
  revision: z.string().describe('Active materialization revision. It is read-only.'),
  assetTypes: z.array(z.object({ assetType: z.string(), targets: z.number().int() })),
});
const pageQuery = z
  .object({
    after: z.string().max(4096).optional(),
    limit: z.coerce.number().int().min(1).max(bulkGenerationLimits.maxSummaryPage).optional(),
  })
  .strict();

/** Inline every schema; shared references would point inside one document fragment. */
const jsonSchema = (schema: z.ZodType) => zodToJsonSchema(schema, { $refStrategy: 'none' });
const problemSchema = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});
const unavailable = {
  description: 'Processing unavailable (with Retry-After)',
  headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } },
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
};

function problem(reply: FastifyReply, name: ProblemName) {
  const { status, title } = problems[name];
  if (name === 'processing-unavailable')
    reply.header('Retry-After', String(dependencyRetryAfterSeconds));
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: `${problemBase}${name}.md`, title, status });
}
const encodeCursor = (key: SummaryKey) =>
  Buffer.from(JSON.stringify([key.assetType, key.target])).toString('base64url');
const cursorSchema = z.tuple([z.string(), z.string()]);
function decodeCursor(cursor: string): SummaryKey | undefined {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    );
    return parsed.success ? { assetType: parsed.data[0], target: parsed.data[1] } : undefined;
  } catch {
    return undefined;
  }
}
const publicScope = (plan: Plan) =>
  plan.scope.kind === 'asset-types'
    ? { assetTypes: plan.scope.assetTypes }
    : { assetIds: plan.scope.assetIds };
const reference = (plan: Plan) => ({
  planId: plan.planId,
  revision: plan.revision,
  highWaterMark: plan.highWaterMark,
  scope: publicScope(plan),
  createdAt: plan.createdAt.toISOString(),
});
const rejection: Record<PlanRejection, ProblemName> = {
  'invalid-request': 'invalid-request',
  'unknown-asset-type': 'unknown-asset-type',
  'idempotency-conflict': 'idempotency-conflict',
  'configuration-changed': 'configuration-changed',
};

/** Public bulk generation controls. They expose only plan facts and the read-only revision. */
export function registerBulkGenerationRoutes(
  app: FastifyInstance,
  execution: BulkGenerationExecution
) {
  const run = async <A>(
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
  const tags = ['Bulk generation'];
  app.get(
    '/bulk-generation/configuration',
    {
      schema: {
        summary: 'Read the active materialization revision',
        tags,
        security: [],
        response: {
          200: jsonSchema(configuration),
          503: problemSchema('No configuration is activated yet, or persistence is unavailable'),
        },
      },
    },
    (request, reply) =>
      run(
        request,
        reply,
        (bulk) => bulk.configuration(),
        (value) => (value ? reply.send(value) : problem(reply, 'processing-unavailable'))
      )
  );
  app.post(
    '/bulk-generation/plans',
    {
      schema: {
        summary: 'Plan bulk generation for Asset types or explicit Assets',
        description:
          'Records a durable plan bound to the active materialization revision and the current population high-water mark. Planning summarizes the population in the background. An equal request with the same Idempotency-Key returns the original response; a different request with that key is a conflict.',
        tags,
        security: [],
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 128 } },
        },
        body: jsonSchema(planRequest),
        response: {
          201: {
            description: 'The plan',
            headers: { Location: { schema: { type: 'string' } } },
            content: { 'application/json': { schema: jsonSchema(planReference) } },
          },
          400: problemSchema('Invalid request'),
          409: problemSchema('Idempotency conflict, or the active configuration changed'),
          422: problemSchema('Unknown Asset type'),
          503: unavailable,
        },
      },
      // Zod owns this HTTP contract, so AJV does not coerce or strip forbidden fields.
      validatorCompiler: () => (value: unknown) => ({ value }),
    },
    (request, reply) => {
      const body = planRequest.safeParse(request.body);
      const key = idempotencyKey.safeParse(request.headers['idempotency-key']);
      if (!body.success || !key.success) return problem(reply, 'invalid-request');
      return run(
        request,
        reply,
        (bulk) =>
          bulk.plan({
            idempotencyKey: key.data,
            scope:
              'assetTypes' in body.data
                ? { kind: 'asset-types', assetTypes: body.data.assetTypes }
                : { kind: 'asset-ids', assetIds: body.data.assetIds },
          }),
        (outcome) => {
          if (outcome.kind === 'rejected') return problem(reply, rejection[outcome.reason]);
          return reply
            .code(201)
            .header('Location', `/bulk-generation/plans/${encodeURIComponent(outcome.plan.planId)}`)
            .send(reference(outcome.plan));
        }
      );
    }
  );
  app.get<{ Params: { planId: string }; Querystring: Record<string, string> }>(
    '/bulk-generation/plans/:planId',
    {
      schema: {
        summary: 'Inspect a plan: readiness and one page of target summaries',
        tags,
        security: [],
        params: { type: 'object', properties: { planId: { type: 'string' } } },
        querystring: jsonSchema(pageQuery),
        response: {
          200: jsonSchema(planView),
          400: problemSchema('Invalid request'),
          404: problemSchema('Plan not found'),
          503: unavailable,
        },
      },
      validatorCompiler: () => (value: unknown) => ({ value }),
    },
    (request, reply) => {
      const query = pageQuery.safeParse(request.query);
      const after = query.success && query.data.after ? decodeCursor(query.data.after) : undefined;
      if (!query.success || (query.data.after && !after)) return problem(reply, 'invalid-request');
      return run(
        request,
        reply,
        (bulk) =>
          bulk.inspect(request.params.planId, {
            ...(after ? { after } : {}),
            ...(query.data.limit ? { limit: query.data.limit } : {}),
          }),
        (outcome) => {
          if (outcome.kind === 'unavailable') return problem(reply, 'plan-not-found');
          const { plan } = outcome;
          return reply.send({
            ...reference(plan),
            state: plan.state,
            readiness: outcome.readiness,
            activeRevision: outcome.activeRevision,
            assets: plan.assets,
            ...(plan.plannedAt ? { plannedAt: plan.plannedAt.toISOString() } : {}),
            targets: outcome.summaries,
            ...(outcome.next ? { nextCursor: encodeCursor(outcome.next) } : {}),
          });
        }
      );
    }
  );
}
