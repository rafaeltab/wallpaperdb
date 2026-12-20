import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  bulkGenerationLimits,
  type Plan,
  type PlanRejection,
  type StartRejection,
  type SummaryKey,
} from '../capabilities/bulk-generation/index.js';
import {
  type BulkGenerationExecution,
  idempotencyHeaders,
  idempotencyKey,
  identifier,
  jsonSchema,
  type ProblemName,
  problem,
  problemSchema,
  routeRunner,
  scope,
  unavailable,
} from './bulk-generation-common.js';
import {
  registerBulkGenerationRunRoutes,
  runReference,
  runReferenceOf,
} from './bulk-generation-runs.js';

export type { BulkGenerationExecution } from './bulk-generation-common.js';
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
  runId: z.string().optional().describe('The run of the plan, once started.'),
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
const startRejection: Record<StartRejection, ProblemName> = {
  'invalid-request': 'invalid-request',
  'plan-not-found': 'plan-not-found',
  'plan-not-ready': 'plan-not-ready',
  'configuration-changed': 'configuration-changed',
  'idempotency-conflict': 'idempotency-conflict',
};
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
  const run = routeRunner(execution);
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
        headers: idempotencyHeaders,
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
            ...(outcome.runId ? { runId: outcome.runId } : {}),
            targets: outcome.summaries,
            ...(outcome.next ? { nextCursor: encodeCursor(outcome.next) } : {}),
          });
        }
      );
    }
  );
  app.post<{ Params: { planId: string } }>(
    '/bulk-generation/plans/:planId/start',
    {
      schema: {
        summary: 'Start a ready plan',
        description:
          'Starts that exact plan once. Starting a started plan returns its run. An unfinished run whose scope shares an Asset refuses the start, naming that run. An equal request with the same Idempotency-Key returns the original run; a different request with that key is a conflict.',
        tags,
        security: [],
        params: { type: 'object', properties: { planId: { type: 'string' } } },
        headers: idempotencyHeaders,
        response: {
          200: {
            description: 'The plan was already started; its run',
            headers: { Location: { schema: { type: 'string' } } },
            content: { 'application/json': { schema: jsonSchema(runReference) } },
          },
          201: {
            description: 'The started run',
            headers: { Location: { schema: { type: 'string' } } },
            content: { 'application/json': { schema: jsonSchema(runReference) } },
          },
          400: problemSchema('Invalid request'),
          404: problemSchema('Plan not found'),
          409: problemSchema(
            'Idempotency conflict, the plan is not ready, the active configuration changed, or an overlapping run is unfinished (its `runId` is given)'
          ),
          503: unavailable,
        },
      },
      validatorCompiler: () => (value: unknown) => ({ value }),
    },
    (request, reply) => {
      const key = idempotencyKey.safeParse(request.headers['idempotency-key']);
      const planId = identifier.safeParse(request.params.planId);
      if (!key.success || !planId.success) return problem(reply, 'invalid-request');
      return run(
        request,
        reply,
        (bulk) => bulk.start({ idempotencyKey: key.data, planId: planId.data }),
        (outcome) => {
          if (outcome.kind === 'rejected') return problem(reply, startRejection[outcome.reason]);
          if (outcome.kind === 'overlapping-run')
            return problem(reply, 'overlapping-run', { runId: outcome.runId });
          return reply
            .code(outcome.kind === 'already-started' ? 200 : 201)
            .header('Location', `/bulk-generation/runs/${encodeURIComponent(outcome.run.runId)}`)
            .send(runReferenceOf(outcome.run));
        }
      );
    }
  );
  registerBulkGenerationRunRoutes(app, run);
}
