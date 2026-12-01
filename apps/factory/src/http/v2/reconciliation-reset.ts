import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { problem } from './protocol.js';
import type { RequestHeaders } from '../tracing.js';

const issueParams = z.object({ issue: z.coerce.number().int().positive().safe() });
const resetTarget = z
  .object({
    jobId: z.string().min(1),
    index: z.number().int().nonnegative().safe(),
    runId: z.string().min(1),
    revision: z.number().int().min(-1).safe(),
  })
  .strict();

export type ReconciliationResetTarget = z.infer<typeof resetTarget>;
export interface ReconciliationReset {
  target(issue: number, headers: RequestHeaders): Promise<ReconciliationResetTarget | undefined>;
  reset(
    issue: number,
    target: ReconciliationResetTarget,
    headers: RequestHeaders
  ): Promise<'reset' | 'stale' | 'occupied'>;
}

export function registerReconciliationReset(app: FastifyInstance, recovery: ReconciliationReset) {
  const path = '/api/v2/reconciliation-resets/:issue';
  app.get(path, async (request, reply) => {
    const params = issueParams.safeParse(request.params);
    if (!params.success)
      return reply
        .code(400)
        .type('application/problem+json')
        .send(problem(400, 'invalid-request', 'A positive issue number is required.'));
    const target = await recovery.target(params.data.issue, request.headers);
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
    const result = await recovery.reset(params.data.issue, target.data, request.headers);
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
