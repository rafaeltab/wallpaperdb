import type { ThreadFacts, ThreadMetadata } from '../observe/index.js';
import { type ProjectionContext, t3 } from './context.js';
import type { IssueId, PullRequestId, Thread } from './contract/model.js';
import { entity, known, pullId, threadId, timestamp, unknown } from './values.js';
import * as messages from './messages.js';
export function populateThreads(context: ProjectionContext) {
  const { tables, input, ensureIssue } = context;
  // Associations use explicit provider/factory evidence. T3 status never grants execution authority.
  const threadFacts = input.threads?.facts,
    threadAt = timestamp(input.threads?.observedAt);
  if (!threadFacts) return;
  for (const t of threadFacts.threads) {
    const id = threadId(threadFacts.environmentId, t.threadId);
    const issues = [...new Set((t.associations ?? []).map((a) => ensureIssue(a.issue)))];
    const pulls = t.pullRequests
      .filter((p) => p.repository === 'rafaeltab/wallpaperdb')
      .map((p) => pullId(p.number))
      .filter((p) => tables.pullRequests[p]);
    const path = `${encodeURIComponent(threadFacts.environmentId)}/${encodeURIComponent(t.threadId)}`;
    tables.threads[id] = entity({
      id,
      metadata: threadAt
        ? known(
            {
              title: t.title,
              createdAt: t.createdAt,
              updatedAt: t.updatedAt,
              status: t.status,
              environmentId: threadFacts.environmentId,
              threadId: t.threadId,
              webUrl: input.threads?.browserOrigin
                ? `${input.threads.browserOrigin}/${path}`
                : null,
              nativeUrl: `t3code://threads/${path}`,
            },
            t3,
            threadAt
          )
        : unknown(t3),
      association: threadAssociation(t, issues, pulls),
    });
  }
  populateRetainedPlanningThreads(context, threadFacts);
}

function threadAssociation(
  thread: ThreadMetadata,
  issueIds: readonly IssueId[],
  pullRequestIds: readonly PullRequestId[]
): Thread['association'] {
  if (thread.associationState === 'evidenced')
    return {
      state: 'confirmed',
      issueIds,
      pullRequestIds,
      evidence: (thread.associations ?? []).some((a) => a.evidence === 'factory-binding')
        ? 'factory-binding'
        : 'closing-reference',
    };
  return {
    state:
      thread.associationState === 'conflicting'
        ? 'ambiguous'
        : thread.associationState === 'absent'
          ? 'absent'
          : 'unknown',
    reasons: [],
  };
}

function populateRetainedPlanningThreads(
  { input, tables }: ProjectionContext,
  threadFacts: ThreadFacts
) {
  for (const failure of input.planningSafety?.notice?.failures ?? []) {
    if (!failure.threadId) continue;
    const id = threadId(threadFacts.environmentId, failure.threadId);
    tables.threads[id] ??= entity({
      id,
      metadata: unknown(t3),
      association: {
        state: 'unknown' as const,
        reasons: [
          {
            code: 'planning-context',
            message: messages.retainedPlanningFailureThreadAssociationsUnavailable,
          },
        ],
      },
    });
  }
}
