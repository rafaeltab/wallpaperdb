import {
  admissible,
  admissionProjectStatus,
  plannedForAdmission,
  trustedAuthor,
} from '../job/index.js';
import type { Facts, IssueObservation, PullObservation } from '../observe/index.js';
import type { ScheduleState } from '../plan/index.js';
import type { Comparison, Decision, Relationship } from './contract/model.js';
import { known, pullId, unknown } from './values.js';
export function issueEligibility(issue: IssueObservation, state: ScheduleState): Decision {
  const decision = (status: Decision['state'], message: string): Decision => ({
    state: status,
    reasons: message ? [{ code: status, message }] : [],
    sourceIds: ['source:github', 'source:factory'],
  });
  if (!issue.open || !issue.candidate)
    return decision('blocked', 'An open ready-for-agent issue is required.');
  if (state.admissions.some((a) => a.issue === issue.number))
    return decision('blocked', 'Issue already admitted.');
  if (!plannedForAdmission(issue.projectStatus))
    return decision('blocked', `Project status must be ${admissionProjectStatus} for admission.`);
  if (issue.evaluation)
    return issue.evaluation.allowed
      ? decision('allowed', '')
      : decision('blocked', blockedReason(issue.evaluation));
  if (issue.blockers.length || !issue.author)
    return decision('unknown', 'Current factory eligibility verification is unavailable.');
  return decision(
    admissible({ ...issue, author: issue.author, blockersReady: true }) ? 'allowed' : 'blocked',
    ''
  );
}
function blockedReason(evaluation: NonNullable<IssueObservation['evaluation']>) {
  return (
    evaluation.reason ?? 'Current factory policy or prerequisite verification prevents admission.'
  );
}
export function relationshipEvidence(native: boolean, issue: IssueObservation, at: string | null) {
  if (!at) return unknown('source:github');
  if (native) return known('github-native' as const, 'source:github', at);
  return issue.author && trustedAuthor(issue.author)
    ? known('trusted-fallback' as const, 'source:github', at)
    : unknown('source:github', 'Fallback relationship is not authored by a trusted maintainer.');
}
export function satisfaction(
  issue: IssueObservation,
  blocker: number,
  facts: Facts
): Extract<Relationship, { kind: 'prerequisite' }>['satisfaction'] {
  const unavailable = {
    state: 'unknown' as const,
    reasons: [
      { code: 'unverified', message: 'Current-tree prerequisite verification is unavailable.' },
    ],
  };
  const evaluation = issue.evaluation;
  if (!evaluation?.blockersReady) return withoutPullRequest(blocker, facts) ?? unavailable;
  const proof = evaluation.prerequisites.find((p) => p.issue === blocker);
  if (!proof) return unavailable;
  const pr = facts.pullRequests.find((p) => p.number === proof.pr);
  if (!pr) return unavailable;
  const comparison = verifiedPrerequisiteComparison(proof, pr);
  if (!comparison) return unavailable;
  return {
    state: 'satisfied',
    basis: proof.basis,
    pullRequestId: pullId(pr.number),
    comparison,
    verifiedAt: new Date(evaluation.verifiedAt).toISOString(),
  };
}

/** An open prerequisite is satisfied only through a pull request, so one without any is not. */
function withoutPullRequest(blocker: number, facts: Facts) {
  const prerequisite = facts.issues.find((issue) => issue.number === blocker);
  if (!prerequisite?.open || prerequisite.pullRequests.length || facts.unobserved) return undefined;
  if (facts.pullRequests.some((pull) => pull.linkedIssues.includes(blocker))) return undefined;
  return {
    state: 'unsatisfied' as const,
    reasons: [
      { code: 'no-pull-request', message: 'Prerequisite issue is open and has no pull request.' },
    ],
  };
}

function verifiedPrerequisiteComparison(
  proof: NonNullable<IssueObservation['evaluation']>['prerequisites'][number],
  pr: PullObservation
): Comparison | undefined {
  if (pr.head !== proof.commit) return undefined;
  if (
    proof.basis === 'verified-unmerged' &&
    (pr.state !== 'OPEN' || proof.parent !== pr.base || proof.prBase !== pr.baseBranch)
  )
    return undefined;
  if (proof.basis === 'verified-landed' && pr.state !== 'MERGED') return undefined;
  return { headOid: pr.head, baseOid: pr.base, baseRef: pr.baseBranch };
}
