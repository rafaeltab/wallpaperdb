import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { problem } from '@wallpaperdb/factory-http-contract';
import { requestOperation } from '../tracing.js';
import type { Effect } from 'effect';
import type { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import type { ReconciliationReset } from '@wallpaperdb/factory-capabilities/board';

const issueParams = z.object({ issue: z.coerce.number().int().positive().safe() });
const resetTarget = z
  .object({
    jobId: z.string().min(1),
    index: z.number().int().nonnegative().safe(),
    runId: z.string().min(1),
    revision: z.number().int().min(-1).safe(),
  })
  .strict();

export interface ReconciliationResetHttp extends ReconciliationReset {
  run<A>(operation: Effect.Effect<A, Unavailable>): Promise<A>;
}

export function registerReconciliationReset(
  app: FastifyInstance,
  recovery: ReconciliationResetHttp
) {
  const path = '/api/v2/reconciliation-resets/:issue';
  app.get(path, async (request, reply) => {
    const params = issueParams.safeParse(request.params);
    if (!params.success)
      return reply
        .code(400)
        .type('application/problem+json')
        .send(problem(400, 'invalid-request', 'A positive issue number is required.'));
    const target = await recovery.run(
      requestOperation(
        request.headers,
        'factory.http.v2.reconciliation.target',
        recovery.target(params.data.issue)
      )
    );
    if (target) return target;
    return reply
      .code(404)
      .type('application/problem+json')
      .send(problem(404, 'not-found', 'No current reconciliation reset target for this issue.'));
  });
  app.post(path, async (request, reply) => {
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      return reply
        .code(415)
        .type('application/problem+json')
        .send(problem(415, 'unsupported', 'JSON required.'));
    const params = issueParams.safeParse(request.params);
    const target = resetTarget.safeParse(request.body);
    if (!params.success || !target.success)
      return reply
        .code(400)
        .type('application/problem+json')
        .send(
          problem(400, 'invalid-request', 'A current reconciliation reset target is required.')
        );
    const result = await recovery.run(
      requestOperation(
        request.headers,
        'factory.http.v2.reconciliation.reset',
        recovery.reset(params.data.issue, target.data)
      )
    );
    if (result === 'reset') return reply.code(204).send();
    return reply
      .code(409)
      .type('application/problem+json')
      .send(
        problem(
          409,
          'stale-action',
          result === 'occupied'
            ? 'The scheduler could not reserve the reset. Refresh the target before retrying.'
            : 'The job, stage, run or control changed. Refresh the target before retrying.'
        )
      );
  });
}
