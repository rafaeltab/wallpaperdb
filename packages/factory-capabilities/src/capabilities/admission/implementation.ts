import { admissionRuleFailure } from '../job/index.js';
import type { IssueObservation, PullObservation } from '../observe/index.js';
import {
  isCheckApplicable,
  rebaseLineage,
  reusableChecks,
  usableChecks,
  validBranchName,
  type CheckEvidence,
  type PublishedRebase,
} from '../rebase/index.js';
import type {
  AdmissionEvidence,
  AdmissionVerdict,
  FreshAdmissionDecision,
  FreshAdmissionFacts,
  FreshAdmissionScope,
  PrerequisiteProof,
  PrerequisiteVerdict,
} from './contract.js';
import * as messages from './messages.js';

type Satisfaction = PrerequisiteProof | string;

const pullUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;

/**
 * Admission policy and prerequisite satisfaction over one complete sync.
 * The sync-time verdict and the fresh admission check both decide through this function.
 */
export function admissionVerdict(issue: number, evidence: AdmissionEvidence): AdmissionVerdict {
  const observed = evidence.facts.issues.find((item) => item.number === issue);
  if (!observed)
    return {
      allowed: false,
      blockersReady: false,
      prerequisites: [],
      reason: messages.issueNotInLatestCompleteSync,
    };
  const prerequisites = prerequisiteVerdict(observed.blockers, evidence);
  const reason = admissionRuleFailure(observed) ?? prerequisites.reason;
  return {
    allowed: reason === undefined,
    blockersReady: prerequisites.ready,
    prerequisites: prerequisites.proofs,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Whether every named prerequisite is satisfied by synced facts and the factory's own record. */
export function prerequisiteVerdict(
  blockers: readonly number[],
  evidence: AdmissionEvidence
): PrerequisiteVerdict {
  const proofs: PrerequisiteProof[] = [];
  let reason: string | undefined;
  for (const blocker of blockers) {
    const result = satisfaction(blocker, evidence);
    if (typeof result === 'string') reason ??= result;
    else proofs.push(result);
  }
  return { ready: reason === undefined, proofs, ...(reason === undefined ? {} : { reason }) };
}

function satisfaction(blocker: number, evidence: AdmissionEvidence): Satisfaction {
  const issue = evidence.facts.issues.find((item) => item.number === blocker);
  if (!issue?.onProject) return messages.prerequisiteNotOnProject(blocker);
  return issue.open ? unmerged(blocker, evidence) : landed(blocker, evidence);
}

function landed(blocker: number, evidence: AdmissionEvidence): Satisfaction {
  const target = evidence.facts.defaultBranch;
  if (!target) return messages.prerequisiteNoDefaultBranch(blocker);
  const delivered = evidence.facts.pullRequests.filter(
    (pull) => pull.linkedIssues.includes(blocker) && pull.state === 'MERGED' && pull.landing
  );
  const pull = delivered.length === 1 ? delivered[0] : undefined;
  if (!pull?.landing) return messages.prerequisiteClosedWithoutUniqueLanding(blocker, target.name);
  if (!evidence.defaultBranchContains(pull.landing.commit))
    return messages.prerequisiteLandingNotOnDefaultBranch(blocker, pull.number, target.name);
  return {
    basis: 'verified-landed',
    issue: blocker,
    pr: pull.number,
    commit: pull.head,
    mergeCommit: pull.landing.commit,
    branch: target.name,
    tip: target.tip,
    url: pull.url,
  };
}

function unmerged(blocker: number, evidence: AdmissionEvidence): Satisfaction {
  const record = publishedProof(blocker, evidence);
  if (!record) return messages.prerequisiteOpenWithoutFactoryPull(blocker);
  const pull = evidence.facts.pullRequests.find((item) => item.number === record.pr);
  if (!pull) return messages.prerequisitePullNotInLatestSync(blocker, record.pr);
  const lineage =
    pull.state === 'OPEN'
      ? rebaseLineage(evidence.ci.managedRebases, {
          pr: pull.number,
          branch: pull.headBranch,
          head: pull.head,
          target: pull.baseBranch,
        })
      : [];
  // The factory's own record is newer than the sync once it has rebased this head away.
  if (evidence.ci.managedRebases.some((rebase) => rebaseSupersedes(rebase, pull)))
    return messages.prerequisitePullRebasedAfterSync(blocker, pull.number);
  if (!eligiblePull(pull, lineage))
    return messages.prerequisitePullIneligible(blocker, pull.number);
  if (pull.head !== record.commit && !lineage.some((edge) => edge.previousHead === record.commit))
    return messages.prerequisitePullMovedPastPublishedHead(blocker, pull.number);
  if (!eligibleCi(pull, lineage, evidence))
    return messages.prerequisitePullNoEligibleCi(blocker, pull.number);
  return {
    basis: 'verified-unmerged',
    issue: blocker,
    pr: pull.number,
    commit: pull.head,
    parent: lineage[0]?.onto ?? pull.base,
    prBase: pull.baseBranch,
    branch: pull.headBranch,
    url: pull.url,
  };
}

/** The one pull request the factory published for a blocker; ambiguous records prove nothing. */
function publishedProof(blocker: number, evidence: AdmissionEvidence) {
  const records = evidence.published.filter((record) => record.issue === blocker);
  return new Set(records.map((item) => item.pr)).size === 1 ? records[0] : undefined;
}

/** Whether the factory has since rebased a pull request away from the head the sync shows. */
export function rebaseSupersedes(rebase: PublishedRebase, pull: PullObservation) {
  return (
    rebase.pr === pull.number && rebase.previousHead === pull.head && rebase.head !== pull.head
  );
}

function eligiblePull(pull: PullObservation, lineage: readonly PublishedRebase[]) {
  return (
    pull.state !== 'CLOSED' &&
    pull.mergeability === 'MERGEABLE' &&
    pull.url === pullUrl(pull.number) &&
    (lineage.length > 0
      ? validBranchName(pull.headBranch)
      : /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(pull.headBranch))
  );
}

function eligibleCi(
  pull: PullObservation,
  lineage: readonly PublishedRebase[],
  { ci }: AdmissionEvidence
) {
  const checks = headChecks(pull);
  const retained = ci.failures.flatMap((failure) =>
    failure.pr === pull.number && failure.head === pull.head
      ? failure.checks.filter((name) => isCheckApplicable(name, ci.ignored))
      : []
  );
  return (
    retained.every((name) =>
      checks.some((check) => check.name === name && check.state === 'passed')
    ) && usableChecks(checks, retained.length ? [] : reusableChecks(lineage), ci.ignored)
  );
}

const checkStates: Record<
  NonNullable<PullObservation['checkRuns']>[number]['state'],
  CheckEvidence['state']
> = {
  passed: 'passed',
  skipped: 'skipped',
  neutral: 'skipped',
  running: 'pending',
  queued: 'pending',
  failed: 'failed',
  unknown: 'failed',
};

function headChecks(pull: PullObservation): CheckEvidence[] {
  return (pull.checkRuns ?? [])
    .filter((check) => check.head === pull.head)
    .map((check) => ({ name: check.name, state: checkStates[check.state] }));
}

/** The candidate, direct blockers and proof pull requests one fresh admission check reads. */
export function freshAdmissionScope(
  issue: number,
  planned: AdmissionEvidence
): FreshAdmissionScope {
  const observed = planned.facts.issues.find((item) => item.number === issue);
  const blockers = observed?.blockers ?? [];
  return {
    issue,
    blockers,
    pullRequests: prerequisiteVerdict(blockers, planned).proofs.map((proof) => proof.pr),
  };
}

/**
 * Compare one fresh read with the planning snapshot. Only a failed admission rule,
 * an added blocker, a changed direct-blocker pull request or its current CI no longer
 * being eligible rejects the admission.
 */
export function freshAdmissionCheck(
  planned: AdmissionEvidence,
  fresh: FreshAdmissionFacts
): FreshAdmissionDecision {
  const rejected = (reason: string): FreshAdmissionDecision => ({ kind: 'rejected', reason });
  const number = fresh.issue.number;
  const snapshot = planned.facts.issues.find((item) => item.number === number);
  if (!snapshot) return rejected(messages.issueNotInLatestCompleteSync);
  const added = fresh.issue.blockers.filter((blocker) => !snapshot.blockers.includes(blocker));
  if (added.length)
    return rejected(
      messages.blockerAddedSinceSync(added.map((blocker) => `#${blocker}`).join(', '))
    );
  const proofs = prerequisiteVerdict(fresh.issue.blockers, planned).proofs;
  for (const proof of proofs) {
    const current = fresh.pullRequests.find((pull) => pull.number === proof.pr);
    const synced = planned.facts.pullRequests.find((pull) => pull.number === proof.pr);
    if (!current || !synced)
      return rejected(messages.blockerPullCouldNotBeRead(proof.pr, proof.issue));
    if (current.head !== synced.head || current.state !== synced.state)
      return rejected(messages.blockerPullChangedSinceSync(proof.pr, proof.issue));
  }
  const unread = fresh.issue.blockers.find(
    (blocker) => !fresh.blockers.some((item) => item.number === blocker)
  );
  if (unread !== undefined) return rejected(messages.blockerCouldNotBeRead(unread));
  const verdict = admissionVerdict(number, {
    ...planned,
    facts: {
      ...planned.facts,
      issues: overlay(planned.facts.issues, fresh),
      pullRequests: overlayChecks(planned.facts.pullRequests, fresh),
    },
  });
  return verdict.allowed
    ? { kind: 'admitted' }
    : rejected(verdict.reason ?? messages.admissionRuleNoLongerHolds);
}

function overlay(
  issues: readonly IssueObservation[],
  fresh: FreshAdmissionFacts
): IssueObservation[] {
  return issues.map((issue) => {
    if (issue.number === fresh.issue.number) {
      const { open, author, labels, projectStatus, blockers } = fresh.issue;
      return { ...issue, open, author, labels, projectStatus, blockers };
    }
    const blocker = fresh.blockers.find((item) => item.number === issue.number);
    return blocker ? { ...issue, open: blocker.open } : issue;
  });
}

/** The fresh read replaces the synced check results of each pull request it read. */
function overlayChecks(
  pulls: readonly PullObservation[],
  fresh: FreshAdmissionFacts
): PullObservation[] {
  return pulls.map((pull) => {
    const current = fresh.pullRequests.find((item) => item.number === pull.number);
    return current ? { ...pull, checkRuns: current.checkRuns } : pull;
  });
}
