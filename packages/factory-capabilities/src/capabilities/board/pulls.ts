import { type ProjectionContext, gh, local, reason, repositoryId } from './context.js';
import type { PullObservation } from '../observe/index.js';
import type {
  CheckSummary,
  EvidenceComparison,
  PullRequest,
  Readiness,
  ReviewSummary,
} from './contract/model.js';
import { entity, pullId, unknown } from './values.js';
import * as messages from './messages.js';
type ItemFact = ReturnType<ProjectionContext['itemFact']>;
type CheckRuns = NonNullable<PullObservation['checkRuns']>;
type PullFact = NonNullable<ProjectionContext['facts']>['pullRequests'][number];

function managedPull(context: ProjectionContext, p: PullFact) {
  return (
    p.state === 'OPEN' &&
    context.hasManagedComparison({
      pr: p.number,
      branch: p.headBranch,
      head: p.head,
      target: p.baseBranch,
    })
  );
}

/** Readiness is the factory's own decision; a job that verifies this comparison replaces it. */
function unverifiedReadiness(state: PullFact['state']): Readiness {
  return {
    state: 'not-ready',
    reasons: [
      state === 'MERGED'
        ? reason('merged', messages.mergedWithoutFactoryVerification)
        : state === 'CLOSED'
          ? reason('closed', messages.closedWithoutMerging)
          : reason('unverified', messages.comparisonNotVerifiedByFactory),
    ],
    sourceIds: [local, gh],
  };
}

export function populatePulls(context: ProjectionContext) {
  const { tables, addUser, addLabel, ensureIssue, facts } = context;
  for (const p of facts?.pullRequests ?? []) {
    const id = pullId(p.number);
    const fact = context.itemFact(`pull:${p.number}`);
    const evidence = { headOid: p.evidenceHead, baseOid: null, baseRef: null };
    const managed = managedPull(context, p);
    const readiness = unverifiedReadiness(p.state);
    tables.pullRequests[id] = entity({
      id,
      repositoryId,
      number: p.number,
      observation: context.input.observations.items?.[`pull:${p.number}`],
      metadata: pullMetadata(p, fact, addLabel),
      checks: pullChecks(p, fact, evidence, context.input.state.ignoredCiChecks ?? [], managed),
      reviews: pullReviews(p, fact, evidence, addUser),
      readiness,
    });
    for (const n of [...p.linkedIssues, ...p.crossReferencedIssues]) {
      const iid = ensureIssue(n);
      const rid = `relationship:issue-pr/${n}/${p.number}` as const;
      const closing = p.linkedIssues.includes(n);
      tables.relationships[rid] = entity({
        id: rid,
        kind: 'issue-pr',
        issueId: iid,
        pullRequestId: id,
        evidence: fact(closing ? ('closing-reference' as const) : ('cross-reference' as const)),
        ownership: closing ? ('confirmed' as const) : ('context-only' as const),
      });
    }
  }
}

function pullMetadata(
  pull: PullObservation,
  fact: ItemFact,
  addLabel: ProjectionContext['addLabel']
): PullRequest['metadata'] {
  const { title, draft, updatedAt, labelDetails } = pull;
  if (title === undefined || draft === undefined || !updatedAt || !labelDetails)
    return unknown(gh, messages.refreshRichPullMetadata);
  return fact({
    title,
    url: pull.url,
    state: pull.state === 'OPEN' ? 'open' : pull.state === 'MERGED' ? 'merged' : 'closed',
    draft,
    labelIds: labelDetails.map(addLabel),
    headRef: pull.headBranch,
    baseRef: pull.baseBranch,
    comparison: { headOid: pull.head, baseOid: pull.base, baseRef: pull.baseBranch },
    mergeability:
      pull.mergeability === 'MERGEABLE'
        ? 'clean'
        : pull.mergeability === 'CONFLICTING'
          ? 'conflicting'
          : pull.mergeability === 'UNKNOWN'
            ? 'pending'
            : 'unknown',
    updatedAt,
  });
}

function pullChecks(
  pull: PullObservation,
  fact: ItemFact,
  comparison: EvidenceComparison,
  ignored: readonly string[],
  managed: boolean
): PullRequest['checks'] {
  const runs = pull.checkRuns;
  if (!runs) return unknown(gh, messages.individualChecksNotObserved);
  return fact({
    comparison,
    state: checkStatus(pull, runs, ignored, managed),
    complete: true,
    groups: runs.map((run) => ({
      id: run.id,
      name: run.name,
      state: run.state,
      requirement: run.requirement ?? 'unknown',
      total: 1,
      completed: ['passed', 'failed', 'skipped', 'neutral'].includes(run.state) ? 1 : 0,
      url: run.url,
    })),
  });
}

function pullReviews(
  pull: PullObservation,
  fact: ItemFact,
  comparison: EvidenceComparison,
  addUser: ProjectionContext['addUser']
): PullRequest['reviews'] {
  if (!pull.reviewers) return unknown(gh, messages.reviewersNotObserved);
  return fact({
    comparison,
    state: reviewDecision(pull, pull.reviewers),
    complete: pull.reviewersComplete ?? false,
    reviewers: pull.reviewers.map((reviewer) => ({
      userId: addUser(reviewer.user),
      state: reviewer.state,
      submittedAt: reviewer.submittedAt,
      reviewedHeadOid: reviewer.head,
    })),
  });
}

function reviewDecision(
  pull: PullObservation,
  reviewers: NonNullable<PullObservation['reviewers']>
): ReviewSummary['state'] {
  if (pull.review === 'APPROVED') return 'approved';
  if (pull.review === 'CHANGES_REQUESTED') return 'changes-requested';
  if (pull.review === 'REVIEW_REQUIRED') return 'required';
  // GitHub gave no decision for this head. A complete reviewer list explains why.
  if (!pull.reviewersComplete) return 'unknown';
  const deciding = reviewers.filter((reviewer) =>
    ['approved', 'changes-requested'].includes(reviewer.state)
  );
  if (!deciding.length) return 'none';
  return deciding.every((reviewer) => reviewer.state === 'approved' && reviewer.head !== pull.head)
    ? 'outdated'
    : 'unknown';
}

function checkStatus(
  pull: PullObservation,
  runs: CheckRuns,
  ignored: readonly string[],
  managed: boolean
): CheckSummary['state'] {
  if (pull.evidenceHead !== pull.head) return 'unknown';
  if (!runs.length) return managed && pull.ci === 'PENDING' ? 'pending' : 'unknown';

  const states = runs
    .filter((run) => run.head === pull.head && !ignored.includes(run.name))
    .map((run) => run.state);
  if (states.includes('failed')) return 'failed';
  if (states.includes('queued') || states.includes('running')) return 'pending';
  return states.includes('passed') && !states.includes('unknown') ? 'passed' : 'unknown';
}
