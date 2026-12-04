import type { RecoveryStatus } from '../job/index.js';
import type { ProjectionContext } from './context.js';
import type { Maintenance, PullRequest, ThreadId } from './model.js';
import { entity, threadId } from './values.js';
export function populateMaintenance(context: ProjectionContext) {
  const { tables, input } = context;
  const threadFacts = input.threads?.facts;
  for (const recovery of input.recoveries ?? []) {
    const { phase } = recovery;
    if (phase === 'complete') continue;
    const pr = Object.values(tables.pullRequests).find(
      (p) => p.metadata.state === 'known' && p.metadata.value.url === recovery.pr
    );
    if (!pr) continue;
    const tid =
      threadFacts && recovery.threadId
        ? threadId(threadFacts.environmentId, recovery.threadId)
        : null;
    const maintenance = maintenanceEntity(context, recovery, phase, pr, tid);
    tables.maintenance[maintenance.id] = maintenance;
  }
}

function maintenanceEntity(
  { ensureIssue, tables }: ProjectionContext,
  recovery: RecoveryStatus,
  phase: Exclude<RecoveryStatus['phase'], 'complete'>,
  pr: PullRequest,
  candidateThreadId: ThreadId | null
): Maintenance {
  return entity({
    id: `maintenance:${recovery.issue}/${pr.number}` as const,
    issueId: ensureIssue(recovery.issue),
    pullRequestId: pr.id,
    threadId: candidateThreadId && tables.threads[candidateThreadId] ? candidateThreadId : null,
    phase:
      phase === 'waiting-capacity'
        ? ('restacking' as const)
        : phase === 'awaiting-answer' || !phase
          ? ('unknown' as const)
          : phase,
    resolution:
      recovery.classification === 'SIMPLE'
        ? ('simple' as const)
        : recovery.classification === 'COMPLEX'
          ? ('complex' as const)
          : ('unknown' as const),
    progress: recovery.question
      ? 'Awaiting an answer in the recovery thread.'
      : phase === 'manual-recovery'
        ? 'Operator reconciliation is required.'
        : 'Factory recovery is retained.',
    startedAt: null,
    occupiesCapacity: recovery.active !== false,
  });
}
