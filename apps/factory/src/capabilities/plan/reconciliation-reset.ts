import { Effect } from 'effect';
import type { ReconciliationReset, Scheduler } from './contract.js';

export function reconciliationReset(config: {
  target: ReconciliationReset['target'];
  resume: Scheduler['resume'];
}): ReconciliationReset {
  return {
    target: config.target,
    reset: (issue, target) =>
      Effect.gen(function* () {
        const current = yield* config.target(issue);
        if (
          !current ||
          current.jobId !== target.jobId ||
          current.index !== target.index ||
          current.runId !== target.runId ||
          current.revision !== target.revision
        )
          return 'stale' as const;
        const result = yield* config.resume({ ...target, resetReconciliation: true });
        if (result.kind === 'occupied') return 'occupied' as const;
        return result.kind === 'job' ? ('reset' as const) : ('stale' as const);
      }),
  };
}
