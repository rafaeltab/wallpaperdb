import {
  admissionProjectStatus,
  eligible,
  plannedForAdmission,
  trustedAuthor,
} from '../job/index.js';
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
      reason: 'Issue is not in the latest complete sync.',
    };
  const prerequisites = prerequisiteVerdict(observed.blockers, evidence);
  const reason = ruleFailure(observed) ?? prerequisites.reason;
  return {
    allowed: reason === undefined,
    blockersReady: prerequisites.ready,
    prerequisites: prerequisites.proofs,
    ...(reason === undefined ? {} : { reason }),
  };
}

function ruleFailure(issue: IssueObservation): string | undefined {
  if (!issue.open) return 'Issue is closed.';
  if (!issue.author || !trustedAuthor(issue.author))
    return 'Issue author is not a trusted maintainer.';
  if (!issue.labels.includes('ready-for-agent')) return 'Issue is not labelled ready-for-agent.';
  const excluded = issue.labels.find((label) => ['future-work', 'spec'].includes(label));
  if (excluded) return `Issue is labelled ${excluded}.`;
  if (!plannedForAdmission(issue.projectStatus))
    return `Project status must be ${admissionProjectStatus} for admission.`;
  // The named rules above mirror the shared authorization; a mismatch must still fail closed.
  if (!eligible({ ...issue, author: issue.author, blockersReady: true }))
    return 'Issue is not authorized for admission.';
  return undefined;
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
  if (!issue?.onProject)
    return `Prerequisite #${blocker} is not on the WallpaperDB Project in the latest sync.`;
  return issue.open ? unmerged(blocker, evidence) : landed(blocker, evidence);
}

function landed(blocker: number, evidence: AdmissionEvidence): Satisfaction {
  const target = evidence.facts.defaultBranch;
  if (!target) return `Prerequisite #${blocker} has no synced default branch to land on.`;
  const delivered = evidence.facts.pullRequests.filter(
    (pull) => pull.linkedIssues.includes(blocker) && pull.state === 'MERGED' && pull.landing
  );
  const pull = delivered.length === 1 ? delivered[0] : undefined;
  if (!pull?.landing)
    return `Prerequisite #${blocker} is closed without a unique closing pull request landed on ${target.name}.`;
  if (!evidence.defaultBranchContains(pull.landing.commit))
    return `Prerequisite #${blocker} landed in #${pull.number}, which ${target.name} does not contain.`;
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
  const records = evidence.published.filter((record) => record.issue === blocker);
  const record = new Set(records.map((item) => item.pr)).size === 1 ? records[0] : undefined;
  if (!record)
    return `Prerequisite #${blocker} is open without a pull request published by the factory.`;
  const pull = evidence.facts.pullRequests.find((item) => item.number === record.pr);
  if (!pull)
    return `Prerequisite #${blocker} pull request #${record.pr} is not in the latest sync.`;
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
    return `Prerequisite #${blocker} pull request #${pull.number} was rebased by the factory after the latest sync.`;
  if (!eligiblePull(pull, lineage))
    return `Prerequisite #${blocker} pull request #${pull.number} is closed, conflicting or unrecognized.`;
  if (pull.head !== record.commit && !lineage.some((edge) => edge.previousHead === record.commit))
    return `Prerequisite #${blocker} pull request #${pull.number} moved past the head the factory published.`;
  if (!eligibleCi(pull, lineage, evidence))
    return `Prerequisite #${blocker} pull request #${pull.number} has no eligible CI on its head.`;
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

function rebaseSupersedes(rebase: PublishedRebase, pull: PullObservation) {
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
 * an added blocker or a changed direct-blocker pull request rejects the admission.
 */
export function freshAdmissionCheck(
  planned: AdmissionEvidence,
  fresh: FreshAdmissionFacts
): FreshAdmissionDecision {
  const rejected = (reason: string): FreshAdmissionDecision => ({ kind: 'rejected', reason });
  const number = fresh.issue.number;
  const snapshot = planned.facts.issues.find((item) => item.number === number);
  if (!snapshot) return rejected('Issue is not in the latest complete sync.');
  const added = fresh.issue.blockers.filter((blocker) => !snapshot.blockers.includes(blocker));
  if (added.length)
    return rejected(
      `Blocker ${added.map((blocker) => `#${blocker}`).join(', ')} was added since the sync.`
    );
  const proofs = prerequisiteVerdict(fresh.issue.blockers, planned).proofs;
  for (const proof of proofs) {
    const current = fresh.pullRequests.find((pull) => pull.number === proof.pr);
    const synced = planned.facts.pullRequests.find((pull) => pull.number === proof.pr);
    if (!current || !synced)
      return rejected(`Pull request #${proof.pr} of blocker #${proof.issue} could not be read.`);
    if (current.head !== synced.head || current.state !== synced.state)
      return rejected(
        `Pull request #${proof.pr} of blocker #${proof.issue} changed its head or state since the sync.`
      );
  }
  const unread = fresh.issue.blockers.find(
    (blocker) => !fresh.blockers.some((item) => item.number === blocker)
  );
  if (unread !== undefined) return rejected(`Blocker #${unread} could not be read.`);
  const verdict = admissionVerdict(number, {
    ...planned,
    facts: { ...planned.facts, issues: overlay(planned.facts.issues, fresh) },
  });
  return verdict.allowed
    ? { kind: 'admitted' }
    : rejected(verdict.reason ?? 'An admission rule no longer holds.');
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
