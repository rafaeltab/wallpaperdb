import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  bulkGenerationLimits,
  type ControlRejection,
  type FileFailure,
  type Run,
  type RunOutcome,
} from '../capabilities/bulk-generation/index.js';
import {
  idempotencyHeaders,
  idempotencyKey,
  identifier,
  jsonSchema,
  type ProblemName,
  problem,
  problemSchema,
  type routeRunner,
  scope,
  unavailable,
} from './bulk-generation-common.js';

const runStates = [
  'planned',
  'running',
  'pausing',
  'paused',
  'needs-replan',
  'completed',
  'completed-with-failures',
] as const;
const runFiles = (item: z.ZodType) => z.array(item).max(bulkGenerationLimits.maxRunFiles);
const failure = z.union([
  z.object({
    kind: z.literal('targets'),
    targets: z.array(
      z.object({
        target: z.string(),
        reason: z.enum([
          'output-limit-exceeded',
          'output-mismatch',
          'identity-conflict',
          'processing',
        ]),
      })
    ),
  }),
  z.object({ kind: z.literal('exhausted') }).describe('Retries were exhausted.'),
]);
export const runReference = z.object({
  runId: z.string(),
  planId: z.string(),
  revision: z.string().describe('Materialization revision the run is bound to.'),
  highWaterMark: z.number().int(),
  scope,
  state: z.enum(runStates),
  createdAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
});
const runView = runReference.extend({
  activeRevision: z.string().nullable(),
  cursor: z.number().int().describe('The last population position the run dispatched or skipped.'),
  progress: z.object({
    assets: z.number().int().describe('Population Assets the plan summarized.'),
    dispatched: z.number().int(),
    skipped: z.number().int().describe('Assets with nothing to generate under the revision.'),
    running: z.number().int(),
    completed: z.number().int(),
    failed: z.number().int(),
  }),
  running: runFiles(
    z.object({ assetId: z.string(), dispatchedAt: z.string().datetime() })
  ).describe('The oldest running files.'),
  failures: runFiles(
    z.object({ assetId: z.string(), failedAt: z.string().datetime(), failure })
  ).describe('The oldest failed files. They stay failed until a new plan covers them.'),
  recovery: z
    .literal('new-scoped-plan')
    .optional()
    .describe('Present with failures: plan and start the failed Assets again.'),
});

const publicRunScope = (run: Run) =>
  run.scope.kind === 'asset-types'
    ? { assetTypes: run.scope.assetTypes }
    : { assetIds: run.scope.assetIds };
export const runReferenceOf = (run: Run) => ({
  runId: run.runId,
  planId: run.planId,
  revision: run.revision,
  highWaterMark: run.highWaterMark,
  scope: publicRunScope(run),
  state: run.state,
  createdAt: run.createdAt.toISOString(),
  ...(run.finishedAt ? { finishedAt: run.finishedAt.toISOString() } : {}),
});
const publicFailure = (value: FileFailure) =>
  value.kind === 'targets'
    ? {
        kind: value.kind,
        targets: value.targets.map(({ target, reason }) => ({ target, reason })),
      }
    : { kind: value.kind };
function runViewOf(outcome: Extract<RunOutcome, { kind: 'run' }>) {
  const { run } = outcome;
  const { progress } = run;
  return {
    ...runReferenceOf(run),
    activeRevision: outcome.activeRevision,
    cursor: run.cursor,
    progress: {
      assets: progress.assets,
      dispatched: progress.dispatched,
      skipped: progress.skipped,
      running: progress.dispatched - progress.completed - progress.failed,
      completed: progress.completed,
      failed: progress.failed,
    },
    running: outcome.running.map((file) => ({
      assetId: file.assetId,
      dispatchedAt: file.dispatchedAt.toISOString(),
    })),
    failures: outcome.failures.map((file) => ({
      assetId: file.assetId,
      failedAt: file.failedAt.toISOString(),
      failure: publicFailure(file.failure),
    })),
    ...(progress.failed > 0 ? { recovery: 'new-scoped-plan' as const } : {}),
  };
}
const controlRejection: Record<ControlRejection, ProblemName> = {
  'invalid-request': 'invalid-request',
  'run-not-found': 'run-not-found',
  'run-finished': 'run-finished',
  'needs-replan': 'needs-replan',
  'idempotency-conflict': 'idempotency-conflict',
};

/** Reading, pausing and resuming runs. */
export function registerBulkGenerationRunRoutes(
  app: FastifyInstance,
  run: ReturnType<typeof routeRunner>
) {
  const tags = ['Bulk generation'];
  app.get<{ Params: { runId: string } }>(
    '/bulk-generation/runs/:runId',
    {
      schema: {
        summary: 'Read a run: state, progress, running work and failure summaries',
        description: 'Reading a run never restarts failed work; a new scoped plan recovers it.',
        tags,
        security: [],
        params: { type: 'object', properties: { runId: { type: 'string' } } },
        response: {
          200: jsonSchema(runView),
          404: problemSchema('Run not found'),
          503: unavailable,
        },
      },
    },
    (request, reply) =>
      run(
        request,
        reply,
        (bulk) => bulk.run(request.params.runId),
        (outcome) =>
          outcome.kind === 'unavailable'
            ? problem(reply, 'run-not-found')
            : reply.send(runViewOf(outcome))
      )
  );
  const controls = {
    pause: {
      summary: 'Pause a run',
      description:
        'The run dispatches no new file at once. It is `pausing` until its running files finish, then `paused`; it keeps blocking overlapping starts. Pausing a paused run changes nothing. An equal request with the same Idempotency-Key returns the run as it is now; a different request with that key is a conflict.',
    },
    resume: {
      summary: 'Resume a paused run',
      description:
        'The run continues from its durable cursor without generating a dispatched file again. A run that needs a replan never resumes: plan and start its scope again. Resuming a running run changes nothing. An equal request with the same Idempotency-Key returns the run as it is now; a different request with that key is a conflict.',
    },
  } as const;
  for (const operation of ['pause', 'resume'] as const)
    app.post<{ Params: { runId: string } }>(
      `/bulk-generation/runs/:runId/${operation}`,
      {
        schema: {
          ...controls[operation],
          tags,
          security: [],
          params: { type: 'object', properties: { runId: { type: 'string' } } },
          headers: idempotencyHeaders,
          response: {
            200: {
              description: 'The run',
              content: { 'application/json': { schema: jsonSchema(runReference) } },
            },
            400: problemSchema('Invalid request'),
            404: problemSchema('Run not found'),
            409: problemSchema(
              'Idempotency conflict, the run already finished, or it needs a replan'
            ),
            503: unavailable,
          },
        },
        validatorCompiler: () => (value: unknown) => ({ value }),
      },
      (request, reply) => {
        const key = idempotencyKey.safeParse(request.headers['idempotency-key']);
        const runId = identifier.safeParse(request.params.runId);
        if (!key.success || !runId.success) return problem(reply, 'invalid-request');
        return run(
          request,
          reply,
          (bulk) => bulk[operation]({ idempotencyKey: key.data, runId: runId.data }),
          (outcome) =>
            outcome.kind === 'rejected'
              ? problem(reply, controlRejection[outcome.reason])
              : reply.send(runReferenceOf(outcome.run))
        );
      }
    );
}
