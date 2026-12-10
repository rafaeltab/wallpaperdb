import { expect, it } from 'vitest';
import {
  admissionVerdict,
  freshAdmissionCheck,
  freshAdmissionScope,
  type AdmissionEvidence,
  type FreshAdmissionFacts,
} from '../src/capabilities/admission/index.js';
import type { IssueObservation, PullObservation } from '../src/capabilities/observe/index.js';
import { capabilityTests } from './helpers/tags.js';

const head = 'a'.repeat(40);
const merge = 'c'.repeat(40);
const tip = 'd'.repeat(40);
const requiredChecks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];

function issue(number: number, overrides: Partial<IssueObservation> = {}): IssueObservation {
  return {
    number,
    url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
    title: `Issue ${number}`,
    author: 'rafaeltab',
    open: true,
    candidate: true,
    onProject: true,
    labels: ['ready-for-agent'],
    assignees: [],
    projectStatus: 'Planned',
    projectPriority: null,
    projectSize: null,
    commentCount: 0,
    blockers: [],
    parents: [],
    pullRequests: [],
    ...overrides,
  };
}

function pull(number: number, overrides: Partial<PullObservation> = {}): PullObservation {
  return {
    number,
    url: `https://github.com/rafaeltab/wallpaperdb/pull/${number}`,
    state: 'OPEN',
    head,
    headBranch: `factory/issue-${number}`,
    base: tip,
    baseBranch: 'main',
    mergeability: 'MERGEABLE',
    linkedIssues: [],
    crossReferencedIssues: [],
    review: 'UNKNOWN',
    ci: 'SUCCESS',
    evidenceHead: head,
    checkRuns: requiredChecks.map((name, index) => ({
      id: `check-${number}-${index}`,
      name,
      state: 'passed' as const,
      url: null,
      head,
      startedAt: null,
      completedAt: null,
    })),
    ...overrides,
  };
}

function evidence(
  issues: readonly IssueObservation[],
  pullRequests: readonly PullObservation[] = [],
  overrides: Partial<AdmissionEvidence> = {}
): AdmissionEvidence {
  return {
    facts: { issues, pullRequests, defaultBranch: { name: 'main', tip } },
    published: [],
    ci: { ignored: [], failures: [], managedRebases: [] },
    defaultBranchContains: () => true,
    ...overrides,
  };
}

const landedPull = pull(20, {
  state: 'MERGED',
  mergeability: 'UNKNOWN',
  linkedIssues: [2],
  landing: { commit: merge },
});
const closedBlocker = issue(2, { open: false, candidate: false, pullRequests: [20] });
const openBlocker = issue(2, { candidate: false, projectStatus: 'In Review', pullRequests: [20] });
const factoryPull = pull(20, { linkedIssues: [2] });
const factoryRecord = [{ issue: 2, pr: 20, commit: head }];

it('allows a Planned ready issue without blockers', capabilityTests, () => {
  expect(admissionVerdict(1, evidence([issue(1)]))).toEqual({
    allowed: true,
    blockersReady: true,
    prerequisites: [],
  });
});

it.each([
  [{ open: false }, 'Issue is closed.'],
  [{ author: 'outside' }, 'Issue author is not a trusted maintainer.'],
  [{ labels: [] }, 'Issue is not labelled ready-for-agent.'],
  [{ labels: ['ready-for-agent', 'future-work'] }, 'Issue is labelled future-work.'],
  [{ labels: ['ready-for-agent', 'spec'] }, 'Issue is labelled spec.'],
  [{ projectStatus: 'In Progress' }, 'Project status must be Planned for admission.'],
  [{ projectStatus: null }, 'Project status must be Planned for admission.'],
] as const)(
  'blocks an issue that fails an admission rule %#',
  capabilityTests,
  (change, reason) => {
    expect(admissionVerdict(1, evidence([issue(1, change)]))).toMatchObject({
      allowed: false,
      blockersReady: true,
      reason,
    });
  }
);

it('blocks an issue that the latest sync does not contain', capabilityTests, () => {
  expect(admissionVerdict(1, evidence([]))).toMatchObject({ allowed: false, blockersReady: false });
});

it('satisfies a closed blocker through its landed closing pull request', capabilityTests, () => {
  const verdict = admissionVerdict(
    1,
    evidence([issue(1, { blockers: [2] }), closedBlocker], [landedPull])
  );
  expect(verdict).toEqual({
    allowed: true,
    blockersReady: true,
    prerequisites: [
      {
        basis: 'verified-landed',
        issue: 2,
        pr: 20,
        commit: head,
        mergeCommit: merge,
        branch: 'main',
        tip,
        url: landedPull.url,
      },
    ],
  });
});

it.each([
  ['its closing pull request has no landing evidence', [{ ...landedPull, landing: undefined }]],
  ['it has no closing pull request', []],
  [
    'two closing pull requests landed',
    [landedPull, { ...landedPull, number: 21, url: `${landedPull.url}1` }],
  ],
] as const)(
  'keeps a dependent blocked on a closed blocker when %s',
  capabilityTests,
  (_, pulls) => {
    expect(
      admissionVerdict(1, evidence([issue(1, { blockers: [2] }), closedBlocker], pulls))
    ).toMatchObject({ allowed: false, blockersReady: false, prerequisites: [] });
  }
);

it('keeps a dependent blocked when main does not contain the landing', capabilityTests, () => {
  expect(
    admissionVerdict(
      1,
      evidence([issue(1, { blockers: [2] }), closedBlocker], [landedPull], {
        defaultBranchContains: () => false,
      })
    )
  ).toMatchObject({ allowed: false, blockersReady: false });
});

it(
  'satisfies an open blocker through a pull request the factory published',
  capabilityTests,
  () => {
    const verdict = admissionVerdict(
      1,
      evidence([issue(1, { blockers: [2] }), openBlocker], [factoryPull], {
        published: factoryRecord,
      })
    );
    expect(verdict).toEqual({
      allowed: true,
      blockersReady: true,
      prerequisites: [
        {
          basis: 'verified-unmerged',
          issue: 2,
          pr: 20,
          commit: head,
          parent: tip,
          prBase: 'main',
          branch: 'factory/issue-20',
          url: factoryPull.url,
        },
      ],
    });
  }
);

it(
  'keeps a dependent blocked on an open blocker published outside the factory',
  capabilityTests,
  () => {
    expect(
      admissionVerdict(1, evidence([issue(1, { blockers: [2] }), openBlocker], [factoryPull]))
    ).toEqual({
      allowed: false,
      blockersReady: false,
      prerequisites: [],
      reason: 'Prerequisite #2 is open without a pull request published by the factory.',
    });
  }
);

it(
  'keeps a dependent blocked while the latest sync lacks the published pull request',
  capabilityTests,
  () => {
    expect(
      admissionVerdict(
        1,
        evidence([issue(1, { blockers: [2] }), openBlocker], [], { published: factoryRecord })
      )
    ).toEqual({
      allowed: false,
      blockersReady: false,
      prerequisites: [],
      reason: 'Prerequisite #2 pull request #20 is not in the latest sync.',
    });
  }
);

it(
  'waits for the next sync after the factory rebased the published pull request',
  capabilityTests,
  () => {
    const rebased = 'b'.repeat(40);
    expect(
      admissionVerdict(
        1,
        evidence([issue(1, { blockers: [2] }), openBlocker], [factoryPull], {
          published: factoryRecord,
          ci: {
            ignored: [],
            failures: [],
            managedRebases: [
              {
                pr: 20,
                url: factoryPull.url,
                head: rebased,
                branch: factoryPull.headBranch,
                previousHead: head,
                previousTarget: 'main',
                target: 'main',
                onto: tip,
                previousChecks: [],
              },
            ],
          },
        })
      )
    ).toEqual({
      allowed: false,
      blockersReady: false,
      prerequisites: [],
      reason: 'Prerequisite #2 pull request #20 was rebased by the factory after the latest sync.',
    });
  }
);

it.each([
  ['its head moved past the published commit', { head: 'b'.repeat(40) }],
  ['it conflicts', { mergeability: 'CONFLICTING' as const }],
  ['it was closed', { state: 'CLOSED' as const }],
  [
    'a required check failed',
    {
      checkRuns: factoryPull.checkRuns?.map((check, index) =>
        index ? check : { ...check, state: 'failed' as const }
      ),
    },
  ],
  [
    'its checks are still running',
    {
      checkRuns: factoryPull.checkRuns?.map((check) => ({ ...check, state: 'running' as const })),
    },
  ],
  ['its checks belong to an older head', { checkRuns: [] }],
] as const)(
  'keeps a dependent blocked on a factory-published pull request when %s',
  capabilityTests,
  (_, change) => {
    expect(
      admissionVerdict(
        1,
        evidence([issue(1, { blockers: [2] }), openBlocker], [{ ...factoryPull, ...change }], {
          published: factoryRecord,
        })
      )
    ).toMatchObject({ allowed: false, blockersReady: false });
  }
);

it('treats a blocker that is not on the WallpaperDB Project as blocking', capabilityTests, () => {
  const blocker = { ...closedBlocker, onProject: false };
  expect(
    admissionVerdict(1, evidence([issue(1, { blockers: [2] }), blocker], [landedPull]))
  ).toMatchObject({
    allowed: false,
    blockersReady: false,
    reason: 'Prerequisite #2 is not on the WallpaperDB Project in the latest sync.',
  });
  expect(admissionVerdict(1, evidence([issue(1, { blockers: [2] })], [landedPull]))).toMatchObject({
    allowed: false,
    blockersReady: false,
  });
});

const planned = evidence([issue(1, { blockers: [2] }), openBlocker], [factoryPull], {
  published: factoryRecord,
});
const fresh: FreshAdmissionFacts = {
  issue: {
    number: 1,
    open: true,
    author: 'rafaeltab',
    labels: ['ready-for-agent'],
    projectStatus: 'Planned',
    blockers: [2],
  },
  blockers: [{ number: 2, open: true }],
  pullRequests: [{ number: 20, state: 'OPEN', head, checkRuns: factoryPull.checkRuns }],
};

it(
  'reads only the candidate, its direct blockers and their proof pull requests',
  capabilityTests,
  () => {
    expect(freshAdmissionScope(1, planned)).toEqual({
      issue: 1,
      blockers: [2],
      pullRequests: [20],
    });
  }
);

it('admits when the fresh read matches the planning snapshot', capabilityTests, () => {
  expect(freshAdmissionCheck(planned, fresh)).toEqual({ kind: 'admitted' });
});

it.each([
  ['an unrelated label was added', { labels: ['ready-for-agent', 'documentation'] }],
  ['a blocker was removed', { blockers: [] }],
] as const)('keeps the admission when %s', capabilityTests, (_, change) => {
  expect(freshAdmissionCheck(planned, { ...fresh, issue: { ...fresh.issue, ...change } })).toEqual({
    kind: 'admitted',
  });
});

it.each([
  [
    'the Project status left Planned',
    { issue: { ...fresh.issue, projectStatus: 'In Progress' } },
    'Project status must be Planned for admission.',
  ],
  [
    'ready-for-agent was removed',
    { issue: { ...fresh.issue, labels: [] } },
    'Issue is not labelled ready-for-agent.',
  ],
  ['the issue was closed', { issue: { ...fresh.issue, open: false } }, 'Issue is closed.'],
  [
    'a blocker was added',
    { issue: { ...fresh.issue, blockers: [2, 3] } },
    'Blocker #3 was added since the sync.',
  ],
  [
    "a direct blocker's pull request head changed",
    {
      pullRequests: [{ ...fresh.pullRequests[0], head: 'b'.repeat(40) }],
    },
    'Pull request #20 of blocker #2 changed its head or state since the sync.',
  ],
  [
    "a direct blocker's pull request state changed",
    { pullRequests: [{ ...fresh.pullRequests[0], state: 'MERGED' as const }] },
    'Pull request #20 of blocker #2 changed its head or state since the sync.',
  ],
  [
    "a direct blocker's pull request was not read",
    { pullRequests: [] },
    'Pull request #20 of blocker #2 could not be read.',
  ],
  ['a direct blocker was not read', { blockers: [] }, 'Blocker #2 could not be read.'],
] as const)('rejects the admission when %s', capabilityTests, (_, change, reason) => {
  expect(freshAdmissionCheck(planned, { ...fresh, ...change })).toEqual({
    kind: 'rejected',
    reason,
  });
});

it('rejects the admission when a landed blocker was reopened', capabilityTests, () => {
  const snapshot = evidence([issue(1, { blockers: [2] }), closedBlocker], [landedPull]);
  expect(
    freshAdmissionCheck(snapshot, {
      ...fresh,
      pullRequests: [{ ...fresh.pullRequests[0], state: 'MERGED' }],
    })
  ).toEqual({
    kind: 'rejected',
    reason: 'Prerequisite #2 is open without a pull request published by the factory.',
  });
});

const checks = (state: 'passed' | 'running' | 'failed', name?: string) =>
  factoryPull.checkRuns?.map((check) =>
    name === undefined || check.name === name ? { ...check, state } : check
  );
const restacked = 'b'.repeat(40);
const restack = (classification?: 'simple' | 'complex') => ({
  pr: 20,
  url: factoryPull.url,
  head: restacked,
  branch: factoryPull.headBranch,
  previousHead: head,
  previousTarget: 'main',
  target: 'main',
  onto: tip,
  previousChecks: requiredChecks.map((name) => ({ name, state: 'passed' as const })),
  ...(classification ? { classification } : {}),
});
function restackedSnapshot(
  synced: 'passed' | 'running',
  classification?: 'simple' | 'complex',
  ignored: readonly string[] = []
) {
  const restackedPull = {
    ...factoryPull,
    head: restacked,
    evidenceHead: restacked,
    checkRuns: checks(synced)?.map((check) => ({ ...check, head: restacked })),
  };
  return evidence([issue(1, { blockers: [2] }), openBlocker], [restackedPull], {
    published: factoryRecord,
    ci: { ignored, failures: [], managedRebases: [restack(classification)] },
  });
}
const freshChecks = (state: 'passed' | 'running' | 'failed', name?: string) => ({
  ...fresh,
  pullRequests: [
    {
      number: 20,
      state: 'OPEN' as const,
      head: restacked,
      checkRuns: checks(state, name)?.map((check) => ({ ...check, head: restacked })),
    },
  ],
});
const ciRejection = {
  kind: 'rejected',
  reason: 'Prerequisite #2 pull request #20 has no eligible CI on its head.',
};

it.each([
  ['CI still runs with a usable carried-forward pass', 'running', 'running', 'simple', []],
  ['current CI passed', 'running', 'passed', 'simple', []],
  ['a failure is only in an ignored check', 'running', 'failed', 'simple', ['E2E Tests']],
] as const)(
  'admits on fresh CI when %s',
  capabilityTests,
  (_, synced, current, classification, ignored) => {
    const failing = current === 'failed' ? 'E2E Tests' : undefined;
    expect(
      freshAdmissionCheck(
        restackedSnapshot(synced, classification, ignored),
        freshChecks(current, failing)
      )
    ).toEqual({ kind: 'admitted' });
  }
);

it(
  'rejects when an applicable check failed on the unchanged head after the sync',
  capabilityTests,
  () => {
    expect(
      freshAdmissionCheck(
        restackedSnapshot('running', 'simple'),
        freshChecks('failed', 'E2E Tests')
      )
    ).toEqual(ciRejection);
  }
);

it(
  'rejects when a complex resolution runs CI again without a fresh pass, as at sync time',
  capabilityTests,
  () => {
    const snapshot = restackedSnapshot('passed', 'complex');
    expect(admissionVerdict(1, snapshot)).toMatchObject({ allowed: true });
    expect(freshAdmissionCheck(snapshot, freshChecks('running'))).toEqual(ciRejection);
    expect(admissionVerdict(1, restackedSnapshot('running', 'complex'))).toMatchObject({
      allowed: false,
      reason: ciRejection.reason,
    });
  }
);

it(
  'rejects when the fresh read shows no check results on a head without carried-forward CI',
  capabilityTests,
  () => {
    expect(
      freshAdmissionCheck(planned, {
        ...fresh,
        pullRequests: [{ ...fresh.pullRequests[0], checkRuns: undefined }],
      })
    ).toEqual(ciRejection);
  }
);
