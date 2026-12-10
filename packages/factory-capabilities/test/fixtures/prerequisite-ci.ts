import {
  freshAdmissionCheck,
  type AdmissionEvidence,
  type FreshAdmissionFacts,
} from '../../src/capabilities/admission/index.js';
import type { AdmissionCheck } from '../../src/capabilities/job/index.js';
import type { IssueObservation, PullObservation } from '../../src/capabilities/observe/index.js';

const head = 'e'.repeat(40);
const requiredChecks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
const issueUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/issues/${number}`;

function observedIssue(number: number, blockers: readonly number[]): IssueObservation {
  return {
    number,
    url: issueUrl(number),
    title: `Issue ${number}`,
    author: 'rafaeltab',
    open: true,
    candidate: blockers.length > 0,
    onProject: true,
    labels: ['ready-for-agent'],
    assignees: [],
    projectStatus: blockers.length ? 'Planned' : 'In Review',
    projectPriority: null,
    projectSize: null,
    commentCount: 0,
    blockers,
    parents: [],
    pullRequests: [],
  };
}

const checkRuns = (failing?: string): PullObservation['checkRuns'] =>
  requiredChecks.map((name, index) => ({
    id: `check-${index}`,
    name,
    state: name === failing ? ('failed' as const) : ('passed' as const),
    url: null,
    head,
    startedAt: null,
    completedAt: null,
  }));

/**
 * The fresh admission check of `dependent`, whose blocker's factory-published pull request
 * passed CI at the latest sync and then failed an applicable check on the same head.
 */
export function prerequisiteCiFailedAfterSync(dependent: number, blocker: number): AdmissionCheck {
  const pr = blocker * 10;
  const planned: AdmissionEvidence = {
    facts: {
      issues: [observedIssue(dependent, [blocker]), observedIssue(blocker, [])],
      pullRequests: [
        {
          number: pr,
          url: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`,
          state: 'OPEN',
          head,
          headBranch: `factory/issue-${blocker}`,
          base: 'd'.repeat(40),
          baseBranch: 'main',
          mergeability: 'MERGEABLE',
          linkedIssues: [blocker],
          crossReferencedIssues: [],
          review: 'UNKNOWN',
          ci: 'SUCCESS',
          evidenceHead: head,
          checkRuns: checkRuns(),
        },
      ],
      defaultBranch: { name: 'main', tip: 'd'.repeat(40) },
    },
    published: [{ issue: blocker, pr, commit: head }],
    ci: { ignored: [], failures: [], managedRebases: [] },
    defaultBranchContains: () => true,
  };
  const fresh: FreshAdmissionFacts = {
    issue: {
      number: dependent,
      open: true,
      author: 'rafaeltab',
      labels: ['ready-for-agent'],
      projectStatus: 'Planned',
      blockers: [blocker],
    },
    blockers: [{ number: blocker, open: true }],
    pullRequests: [{ number: pr, state: 'OPEN', head, checkRuns: checkRuns('E2E Tests') }],
  };
  return freshAdmissionCheck(planned, fresh);
}
