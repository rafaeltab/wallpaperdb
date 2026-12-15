import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import type { ObservedCiFailure } from '@wallpaperdb/factory-capabilities/plan';
import { drivenAdapterIntegrationTests, sendTo } from '@wallpaperdb/factory-test-fixtures';
import type { GitHub } from '@wallpaperdb/github-sdk';
import type { CheckCompletion, GitHubTester, NewPullRequest } from '@wallpaperdb/github-tester';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/index.js';
import { completedChecks } from './fixtures/check-runs.js';
import {
  type Interception,
  intercepted,
  type Search,
  withSimulatedGitHub,
} from './fixtures/github-reads.js';

type Configuration = Parameters<typeof githubIssues>[0];

const head = 'a'.repeat(40);
const url = 'https://github.com/rafaeltab/wallpaperdb/pull/999';
const mandatory = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
const [build] = mandatory;
const intent: Intent = {
  id: '1',
  issue: 577,
  issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
  base: head,
  context: '',
  branch: 'factory/job-1',
  createdAt: 1,
  expectedStage: 'implementation',
};

/** GitHub as the publication of issue #577 sees it, and the adapter that observes it. */
async function withPublication(
  work: (fixture: ReturnType<typeof publicationOf>) => Promise<void>,
  replaced: (github: GitHub) => Partial<GitHub> = () => ({})
) {
  await withSimulatedGitHub('2026-12-01T00:00:00Z', async (github) => {
    github.createIssue({ number: 577 });
    github.addProjectItem(577);
    github.setProjectFieldValue(577, 'Status', 'In Review');
    await work(publicationOf(github, replaced));
  });
}

function publicationOf(github: GitHubTester, replaced: (github: GitHub) => Partial<GitHub>) {
  const interception: Interception = {};
  const read = { ...github.github, ...replaced(github.github) };
  const issues = (config: Partial<Configuration> = {}) =>
    githubIssues({
      project: '/unused',
      base: head,
      send: sendTo(intercepted(read, interception)),
      ...config,
    });
  type Observe = ReturnType<typeof issues>['pullRequest'];
  return {
    github,
    interception,
    issues,
    observe: (...request: Parameters<Observe>) =>
      Effect.runPromise(issues().pullRequest(...request)),
    publish: (changes: Partial<NewPullRequest> = {}) =>
      github.createPullRequest({
        number: 999,
        headRefName: intent.branch,
        headRefOid: head,
        ...changes,
      }),
    check: (name: string, conclusion: CheckCompletion['conclusion'] | null = 'SUCCESS') => {
      github.startCheck(head, name);
      if (conclusion) github.completeCheck(head, name, { conclusion });
    },
    pass: (names: readonly string[] = mandatory) => {
      for (const name of names) {
        github.startCheck(head, name);
        github.completeCheck(head, name);
      }
    },
  };
}

type Publication = ReturnType<typeof publicationOf>;

it(
  'finds the only pull request of the branch once there is one',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ github, observe, publish, pass }) => {
      expect(await observe(intent)).toEqual({ kind: 'absent' });
      publish();
      pass();
      expect(await observe({ ...intent, actionId: 'published-implementation' })).toMatchObject({
        kind: 'found',
        number: 999,
        url,
        commit: head,
        ready: true,
        landed: false,
        mergeability: 'clean',
        ci: { failed: false },
      });

      github.closePullRequest(999);
      expect(await observe(intent, 'comparison')).toEqual({ kind: 'ambiguous' });
    });
  }
);

it.each<{ name: string; arrange: (fixture: Publication) => void; expected: object }>([
  {
    name: 'an additional check was skipped',
    arrange: ({ check }) => check('Documentation lint', 'SKIPPED'),
    expected: { ready: true, ci: { failed: false } },
  },
  {
    name: 'it conflicts with its target',
    arrange: ({ github }) => github.updatePullRequest(999, { mergeable: 'CONFLICTING' }),
    expected: { ready: false, landed: false, mergeability: 'conflicting' },
  },
  {
    name: 'it is a draft',
    arrange: ({ github }) => github.updatePullRequest(999, { isDraft: true }),
    expected: { ready: false, landed: false },
  },
  {
    name: 'a mandatory check failed',
    arrange: ({ check }) => check(build, 'FAILURE'),
    expected: { ready: false, landed: false, ci: { failed: true } },
  },
  {
    name: 'an additional status failed',
    arrange: ({ github }) => github.setCommitStatus(head, 'codecov/patch', { state: 'FAILURE' }),
    expected: { ready: false, landed: false, ci: { failed: true } },
  },
  {
    name: 'an additional check is neutral',
    arrange: ({ check }) => check('codecov/patch', 'NEUTRAL'),
    expected: { ready: false, landed: false },
  },
  {
    name: 'an additional check failed',
    arrange: ({ check }) => check('Report diagnostics', 'FAILURE'),
    expected: { ready: false, ci: { failed: true, failingNames: ['Report diagnostics'] } },
  },
])('observes a passing publication when $name', drivenAdapterIntegrationTests, async (scenario) => {
  await withPublication(async (fixture) => {
    fixture.publish();
    fixture.pass();
    scenario.arrange(fixture);
    expect(await fixture.observe(intent)).toMatchObject({ kind: 'found', ...scenario.expected });
  });
});

it.each([[[]], [mandatory.slice(1)]])(
  'is not ready while only these mandatory checks passed: %j',
  drivenAdapterIntegrationTests,
  async (passed) => {
    await withPublication(async ({ observe, publish, pass }) => {
      publish();
      pass(passed);
      expect(await observe(intent)).toMatchObject({ ready: false, ci: { failed: false } });
    });
  }
);

it.each<{ name: string; arrange: (fixture: Publication) => void; expected: object }>([
  {
    name: 'the rest passed',
    arrange: ({ pass }) => pass(),
    expected: { ready: true, ci: { failed: false } },
  },
  {
    name: 'nothing else ran',
    arrange: () => {},
    expected: { ready: false, ci: { failed: false } },
  },
  {
    name: 'a check of almost the same name failed',
    arrange({ pass, check }) {
      pass();
      check('Report Diagnostics', 'FAILURE');
    },
    expected: { ready: false, ci: { failed: true, failingNames: ['Report Diagnostics'] } },
  },
  {
    name: 'another check is running',
    arrange({ pass, check }) {
      pass();
      check('Package scan', null);
    },
    expected: { ready: false, ci: { failed: false } },
  },
  {
    name: 'another workflow failed a check of the same name as one that passed',
    arrange({ pass, interception }) {
      pass();
      interception.pullRequest = () => ({ fields: { statusCheckRollup: failedTwin } });
    },
    expected: { ready: false, ci: { failed: true, failingNames: [build] } },
  },
])(
  'leaves out a failed check by its exact name when $name',
  drivenAdapterIntegrationTests,
  async ({ arrange, expected }) => {
    await withPublication(async (fixture) => {
      fixture.publish();
      fixture.check('Report diagnostics', 'FAILURE');
      arrange(fixture);
      const adapter = fixture.issues({ ignoredCiChecks: Effect.succeed(['Report diagnostics']) });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject(expected);
    });
  }
);

const failedTwin = completedChecks([
  ...mandatory.map((name) => [name, 'SUCCESS'] as const),
  [build, 'FAILURE'],
]);

it.each<{ name: string; publications: readonly Partial<NewPullRequest>[] }>([
  { name: 'two pull requests share the branch', publications: [{}, { number: 998 }] },
  { name: 'it has another target', publications: [{ baseRefName: 'wrong' }] },
])('is ambiguous when $name', drivenAdapterIntegrationTests, async ({ publications }) => {
  await withPublication(async ({ observe, publish, pass }) => {
    for (const changes of publications) publish(changes);
    pass();
    expect(await observe(intent)).toEqual({ kind: 'ambiguous' });
  });
});

it.each([undefined, 'comparison', 'landing'] as const)(
  'checks a retargeted publication found by the unfiltered lookup (purpose: %s)',
  drivenAdapterIntegrationTests,
  async (purpose) => {
    await withPublication(async ({ interception, issues, publish, check }) => {
      publish({ baseRefName: 'other-target' });
      check('E2E Tests', 'FAILURE');
      const searches: Search[] = [];
      interception.beforeSearch = (search) => void searches.push(search);
      const revisions: number[] = [];
      const recorded: ObservedCiFailure[] = [];
      const adapter = issues({
        ciRevision: Effect.sync(() => {
          const revision = 10 + searches.length;
          revisions.push(revision);
          return revision;
        }),
        ignoredCiChecks: Effect.die('Unexpected CI settings read'),
        ciEvidence: Effect.die('Unexpected fallback CI evidence read'),
        recordCiFailure: (failure) =>
          Effect.sync(() => {
            recorded.push(failure);
            return { ignored: [], failures: [] };
          }),
      });

      expect(await Effect.runPromise(adapter.pullRequest(intent, purpose))).toEqual({
        kind: 'ambiguous',
      });

      const compared = ['baseRefName', 'headRefName', 'headRefOid', 'state', 'url'];
      const fields = purpose
        ? compared
        : [...compared, 'baseRefOid', 'isDraft', 'mergeable', 'statusCheckRollup'];
      expect(searches).toEqual([
        { head: intent.branch, base: 'main', fields },
        { head: intent.branch, base: undefined, fields },
      ]);
      expect(revisions).toEqual(purpose ? [] : [10, 11, 12]);
      expect(recorded).toEqual(
        purpose
          ? []
          : [
              {
                pr: 999,
                url,
                head,
                branch: intent.branch,
                target: 'other-target',
                checks: ['E2E Tests'],
                observedAfterRevision: 10,
                observedAtRevision: 12,
              },
            ]
      );
    });
  }
);

it(
  'finds the publication among the newest of more pull requests than it reads',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ github, interception, observe, publish, pass }) => {
      for (let index = 0; index < 31; index++) {
        github.closePullRequest(
          github.createPullRequest({ headRefName: intent.branch, headRefOid: head })
        );
      }
      publish({ baseRefName: 'factory/parent' });
      pass();
      const searches: Search[] = [];
      interception.beforeSearch = (search) => void searches.push(search);

      expect(await observe({ ...intent, prBase: 'factory/parent' })).toMatchObject({
        kind: 'found',
        url,
        ready: true,
      });
      expect(searches.map(({ base }) => base)).toEqual(['factory/parent']);

      expect(await observe(intent)).toEqual({ kind: 'ambiguous' });
      expect(
        github.requests().filter(({ operation }) => operation === 'selectPullRequests')
      ).toHaveLength(2);
    });
  }
);

it(
  'stays ready when the target branch advances, until that makes it conflict',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ github, observe, publish, pass }) => {
      publish();
      pass();
      github.pushCommit('main');
      github.updatePullRequest(999, { baseRefOid: 'c'.repeat(40) });
      expect(await observe(intent)).toMatchObject({
        kind: 'found',
        url,
        commit: head,
        ready: true,
        landed: false,
      });
      github.updatePullRequest(999, { mergeable: 'CONFLICTING' });
      expect(await observe(intent)).toMatchObject({ kind: 'found', ready: false });
    });
  }
);

async function jobNamed(github: GitHubTester, run: number, name: string) {
  const read = await github.github.readWorkflowRunJobs(run);
  const job = read.ok && read.value.jobs.find((candidate) => candidate.name === name);
  if (!job) throw new Error(`Missing job ${name}`);
  return job;
}

it(
  'reports current CI step progress and rejects unrelated run or head observations',
  drivenAdapterIntegrationTests,
  async () => {
    let patch: { head_sha?: string; run_id?: number } = {};
    await withPublication(
      async ({ github, observe, publish }) => {
        publish();
        const run = github.createWorkflowRun({
          commit: head,
          jobs: [{ name: build, steps: [{ name: 'Build', status: 'in_progress' }] }],
        });
        const beforeStep = await observe(intent);
        expect(beforeStep).toMatchObject({ ready: false, ci: { failed: false } });
        github.advanceTime(20 * 60_000);
        github.updateWorkflowStep(run, build, { name: 'Build' });
        const afterStep = await observe(intent);
        if (beforeStep.kind !== 'found' || afterStep.kind !== 'found')
          throw new Error('Expected current CI');
        expect(afterStep.ci?.progress).not.toBe(beforeStep.ci?.progress);
        for (const unrelated of [{ head_sha: 'f'.repeat(40) }, { run_id: 999 }]) {
          patch = unrelated;
          await expect(observe(intent)).rejects.toMatchObject({ _tag: 'Unavailable' });
        }
      },
      (github) => ({
        async readWorkflowRunJobs(...read) {
          const result = await github.readWorkflowRunJobs(...read);
          if (!result.ok) return result;
          const jobs = result.value.jobs.map((job) => ({ ...job, ...patch }));
          return { ...result, value: { ...result.value, jobs } };
        },
      })
    );
  }
);

it(
  'uses the saved exclusions when they change during an in-flight workflow observation',
  drivenAdapterIntegrationTests,
  async () => {
    const name = 'Report diagnostics';
    let ignored: string[] = [];
    await withPublication(
      async ({ github, issues, publish, pass }) => {
        publish();
        const run = github.createWorkflowRun({ commit: head, jobs: [{ name }, { name: build }] });
        pass();
        github.completeCheck(head, name, { conclusion: 'FAILURE' });
        const adapter = issues({ ignoredCiChecks: Effect.sync(() => ignored) });
        const result = await Effect.runPromise(adapter.pullRequest(intent));
        expect(result).toMatchObject({ ready: true, ci: { failed: false } });
        if (result.kind !== 'found') throw new Error('Expected the current PR');
        const excluded = await jobNamed(github, run, name);
        const included = await jobNamed(github, run, build);
        expect(result.ci?.progress).toContain(build);
        expect(result.ci?.progress).not.toContain(name);
        expect(result.ci?.progress).not.toContain(`\\"id\\":${excluded.id}`);
        expect(result.ci?.progress).toContain(`\\"id\\":${included.id}`);
      },
      (github) => ({
        async readWorkflowRunJobs(...request) {
          const result = await github.readWorkflowRunJobs(...request);
          ignored = [name];
          return result;
        },
      })
    );
  }
);

it.each([
  { name: 'Report diagnostics', conclusion: 'SUCCESS', exclude: false, ready: true },
  { name: 'Report diagnostics', conclusion: 'FAILURE', exclude: false, ready: false },
  { name: build, conclusion: 'FAILURE', exclude: true, ready: true },
] as const)(
  'uses the current rollup when $name job details are unavailable ($conclusion, excluded: $exclude)',
  drivenAdapterIntegrationTests,
  async ({ name, conclusion, exclude, ready }) => {
    let ignored: string[] = [];
    await withPublication(
      async ({ github, issues, publish, pass }) => {
        publish();
        pass();
        github.startCheck(head, name, {
          detailsUrl: 'https://github.com/rafaeltab/wallpaperdb/actions/runs/123/job/456',
        });
        github.completeCheck(head, name, { conclusion });
        const adapter = issues({ ignoredCiChecks: Effect.sync(() => ignored) });
        expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
          kind: 'found',
          ready,
          ci: { failed: !ready, failingNames: ready ? [] : [name] },
        });
        const operations = github.requests().map(({ operation }) => operation);
        expect(operations.includes('readWorkflowRunJobs')).toBe(exclude);
      },
      (github) => ({
        readWorkflowRunJobs(...request) {
          if (exclude) ignored = [name];
          return github.readWorkflowRunJobs(...request);
        },
      })
    );
  }
);

it(
  'keeps progress stable when optional job details disappear and return',
  drivenAdapterIntegrationTests,
  async () => {
    const diagnostics = 'Report diagnostics';
    await withPublication(async ({ github, observe, publish, pass, check }) => {
      publish();
      github.createWorkflowRun({ commit: head, jobs: [{ name: diagnostics }] });
      github.completeCheck(head, diagnostics);
      pass();
      check(build, null);
      const before = await observe(intent);
      expect(before).toMatchObject({ kind: 'found', ready: false, ci: { failed: false } });
      github.failNextRequest(
        { kind: 'http-status', status: 404 },
        { operation: 'readWorkflowRunJobs' }
      );
      expect(await observe(intent)).toEqual(before);
      expect(await observe(intent)).toEqual(before);
    });
  }
);

it(
  'verifies a newly applicable required run on the next observation',
  drivenAdapterIntegrationTests,
  async () => {
    let ignored: string[] = [build];
    await withPublication(async ({ github, issues, publish, pass }) => {
      publish();
      const run = github.createWorkflowRun({ commit: head, jobs: [{ name: build }] });
      pass();
      const adapter = issues({
        ignoredCiChecks: Effect.sync(() => {
          const current = ignored;
          ignored = [];
          return current;
        }),
      });
      const comparison = await Effect.runPromise(
        adapter.pullRequest({ ...intent, actionId: 'published-action' }, 'comparison')
      );
      expect(comparison).toMatchObject({
        kind: 'found',
        number: 999,
        commit: head,
        ready: false,
        landed: false,
      });
      await expect(Effect.runPromise(adapter.pullRequest(intent))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      const { id } = await jobNamed(github, run, build);
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        ready: true,
        ci: { failed: false, progress: expect.stringContaining(`\\"id\\":${id}`) },
      });
    });
  }
);

it(
  'observes the exact PR identity and branch for a pinned implementation base',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ github, interception, issues, publish }) => {
      publish();
      const observe = issues().observeImplementationBase;
      if (!observe) throw new Error('GitHub adapter must observe implementation base identity');
      expect(await Effect.runPromise(observe(999))).toEqual({
        open: true,
        head,
        branch: intent.branch,
      });
      github.closePullRequest(999);
      expect(await Effect.runPromise(observe(999))).toMatchObject({ open: false, head });
      interception.pullRequest = () => ({
        fields: { url: 'https://github.com/rafaeltab/wallpaperdb/pull/998' },
      });
      await expect(Effect.runPromise(observe(999))).rejects.toMatchObject({
        operation: 'observe-implementation-base',
      });
    });
  }
);

const itemStatus = (github: GitHubTester, state: 'CLOSED' | 'OPEN', status: string) => {
  github.updateIssue(577, { state });
  github.setProjectFieldValue(577, 'Status', status);
};

it(
  'verifies a landing on the default branch and shows what the issue automation did since',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ github, observe, publish, pass }) => {
      publish();
      pass();
      github.mergePullRequest(999);
      itemStatus(github, 'CLOSED', 'Done');
      expect(await observe(intent)).toMatchObject({
        ready: false,
        landed: true,
        lifecycle: 'Linked issue closed; project Done',
      });
      expect(await observe(intent, 'landing')).toMatchObject({
        landed: true,
        ready: false,
        number: 999,
        commit: head,
        comparisonTargetMatched: true,
      });
      itemStatus(github, 'CLOSED', 'Released');
      expect(await observe(intent)).toMatchObject({
        landed: true,
        lifecycle: 'Linked issue closed; project Released',
      });
      itemStatus(github, 'OPEN', 'In Review');
      expect(await observe(intent)).toMatchObject({
        landed: true,
        lifecycle: 'Landing verified; lifecycle automation pending: issue OPEN, project In Review',
      });
    });
  }
);

it(
  'shows an issue that is not on the WallpaperDB project as missing its status',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ github, interception, observe, publish }) => {
      publish();
      github.mergePullRequest(999);
      interception.issue = () => ({ fields: { projectItems: [] } });
      expect(await observe(intent)).toMatchObject({
        landed: true,
        lifecycle: 'Landing verified; lifecycle automation pending: issue OPEN, project missing',
      });
    });
  }
);

it(
  'does not judge a pull request by part of its checks',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(async ({ observe, publish, pass }) => {
      publish();
      pass([...mandatory, ...Array.from({ length: 98 }, (_, index) => `Additional ${index}`)]);
      await expect(observe(intent)).rejects.toMatchObject({ _tag: 'Unavailable' });
    });
  }
);

it('does not take a closed pull request for a landing', drivenAdapterIntegrationTests, async () => {
  await withPublication(async ({ github, observe, publish, pass }) => {
    publish();
    pass();
    github.closePullRequest(999);
    expect(await observe(intent)).toMatchObject({
      ready: false,
      landed: false,
      lifecycle: 'Closed without merge; manual recovery required',
    });
  });
});

type Merge = Extract<Awaited<ReturnType<GitHub['readPullRequestMerge']>>, { ok: true }>['value'];

it.each<{ name: string; change: (merge: Merge) => Partial<Merge> }>([
  { name: 'another head', change: () => ({ head: { sha: 'e'.repeat(40) } }) },
  { name: 'another target', change: ({ base }) => ({ base: { ...base, ref: 'feature' } }) },
  {
    name: 'another repository',
    change: ({ base }) => ({
      base: { ...base, repo: { ...base.repo, full_name: 'outside/repository' } },
    }),
  },
  { name: 'no merge', change: () => ({ merged: false }) },
  { name: 'no merge commit', change: () => ({ merge_commit_sha: null }) },
])(
  'leaves a landing unverified when GitHub reports $name for the merge',
  drivenAdapterIntegrationTests,
  async ({ change }) => {
    await withPublication(
      async ({ github, observe, publish }) => {
        publish();
        github.mergePullRequest(999);
        expect(await observe(intent)).toMatchObject({
          landed: false,
          lifecycle: 'Default-branch landing unverified',
        });
      },
      (github) => ({
        async readPullRequestMerge(...request) {
          const result = await github.readPullRequestMerge(...request);
          return result.ok
            ? { ...result, value: { ...result.value, ...change(result.value) } }
            : result;
        },
      })
    );
  }
);

it(
  'observes a landing on the default branch after a retarget, and not one on a feature branch',
  drivenAdapterIntegrationTests,
  async () => {
    const planned = { ...intent, prBase: 'feature' };
    await withPublication(async ({ github, observe, publish }) => {
      publish();
      github.mergePullRequest(999);
      expect(await observe(planned)).toMatchObject({ ready: false, landed: true });
      expect(await observe(planned, 'landing')).toMatchObject({
        landed: true,
        comparisonTargetMatched: false,
      });
    });
    await withPublication(async ({ github, observe, publish }) => {
      publish({ baseRefName: 'feature' });
      github.mergePullRequest(999);
      expect(await observe(planned)).toMatchObject({ ready: false, landed: false });
    });
  }
);

it.each([
  { name: 'the default branch', bottomBase: 'main', landBottom: true, landed: true },
  { name: 'a feature branch', bottomBase: 'feature', landBottom: true, landed: false },
  {
    name: 'the default branch but its bottom is still open',
    bottomBase: 'main',
    landBottom: false,
    landed: false,
  },
])(
  'recognizes the landing of a middle layer of a stack on $name: $landed',
  drivenAdapterIntegrationTests,
  async ({ bottomBase, landBottom, landed }) => {
    await withPublication(async ({ github, observe, publish }) => {
      const base = 'middle-parent';
      github.createPullRequest({ number: 998, headRefName: base, baseRefName: bottomBase });
      publish({ baseRefName: base });
      github.createPullRequest({
        number: 1000,
        headRefName: 'factory/top',
        baseRefName: intent.branch,
      });
      github.createStack([998, 999, 1000]);
      if (landBottom) github.mergePullRequest(998);
      github.advanceTime(2000);
      github.mergePullRequest(999);

      expect(await observe({ ...intent, prBase: base }, 'landing')).toMatchObject({
        landed,
        ...(landed && { comparisonTargetMatched: true }),
      });
    });
  }
);

const rebase = {
  pr: 999,
  url,
  head,
  branch: intent.branch,
  previousHead: head,
  previousTarget: 'main',
  target: 'main',
  onto: head,
  previousChecks: [],
};

it.each(['main', 'factory/parent'])(
  'classifies unchanged-head CI repair for target %s',
  drivenAdapterIntegrationTests,
  async (target) => {
    await withPublication(async ({ issues, publish, check }) => {
      publish({ baseRefName: target });
      check(build, 'FAILURE');
      const adapter = issues({ managedRebases: Effect.succeed([{ ...rebase, target }]) });
      const observed = await Effect.runPromise(adapter.pullRequest(intent));
      expect(observed).toMatchObject({ kind: 'found', commit: head, ci: { failed: true } });
      if (target === 'main') expect(observed).not.toHaveProperty('reviewedCommit');
      else
        expect(observed).toMatchObject({ reviewedCommit: head, previousHead: head, parent: head });
    });
  }
);

it(
  'keeps the owning publication when separate pull requests share a head branch',
  drivenAdapterIntegrationTests,
  async () => {
    const rewritten = 'c'.repeat(40);
    await withPublication(async ({ github, issues, publish }) => {
      publish({ number: 998 });
      github.closePullRequest(998);
      publish({ baseRefName: 'factory/parent' });
      github.updatePullRequest(999, { headRefOid: rewritten });
      github.startCheck(rewritten, build);
      const adapter = issues({
        managedRebases: Effect.succeed([
          { ...rebase, head: rewritten, target: 'factory/parent', onto: 'd'.repeat(40) },
        ]),
      });
      const observe = (...request: Parameters<typeof adapter.pullRequest>) =>
        Effect.runPromise(adapter.pullRequest(...request));
      expect(await observe(intent)).toMatchObject({
        kind: 'found',
        url,
        commit: rewritten,
        base: 'factory/parent',
        reviewedCommit: head,
        ready: false,
        ci: { failed: false },
      });
      expect(await observe(intent, 'comparison')).toMatchObject({
        kind: 'found',
        number: 999,
        url,
        commit: rewritten,
      });

      const other = github.createPullRequest({ headRefName: intent.branch });
      expect(await observe(intent, 'comparison')).toMatchObject({
        kind: 'found',
        number: other,
        base: 'main',
      });
      expect(await observe(intent, 'comparison', url)).toMatchObject({
        kind: 'found',
        number: 999,
        url,
        base: 'factory/parent',
      });
    });
  }
);
