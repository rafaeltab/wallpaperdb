import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues, githubRequests } from '../src/index.js';
import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import type { ObservedCiFailure } from '@wallpaperdb/factory-capabilities/plan';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import type { GitHub } from '@wallpaperdb/github-sdk';
import { type NewWorkflowJob, sdkDriver } from '@wallpaperdb/github-tester';
import type { Host } from './fixtures/github-reads.js';
it(
  'requires a unique matching PR and mandatory current checks while applying exact-name rules',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const intent: Intent = {
      actionId: 'published-implementation',
      id: '1',
      issue: 577,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
      base: host.base,
      context: '',
      branch: 'factory/job-1',
      createdAt: 1,
      expectedStage: 'implementation',
    };
    let ignoredCiChecks: string[] = [];
    const adapter = githubIssues({
      project: host.repository,
      base: host.base,
      ignoredCiChecks: Effect.sync(() => ignoredCiChecks),
    });
    const checks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'].map((name) => ({
      name,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
    }));
    const pr = {
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
      headRefName: intent.branch,
      baseRefName: 'main',
      headRefOid: host.base,
      baseRefOid: host.base,
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      statusCheckRollup: checks,
    };
    try {
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toEqual({ kind: 'absent' });
      await host.save({ prs: [pr] });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        kind: 'found',
        number: 999,
        ready: true,
        landed: false,
        mergeability: 'clean',
      });
      await host.save({ prs: [{ ...pr, state: 'CLOSED' }] });
      expect(await Effect.runPromise(adapter.pullRequest(intent, 'comparison'))).toEqual({
        kind: 'ambiguous',
      });
      await host.save({
        prs: [
          {
            ...pr,
            statusCheckRollup: [
              ...checks,
              { name: 'Documentation lint', status: 'COMPLETED', conclusion: 'SKIPPED' },
            ],
          },
        ],
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        ready: true,
        ci: { failed: false },
      });
      await host.save({ prs: [{ ...pr, mergeable: 'CONFLICTING' }] });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        kind: 'found',
        ready: false,
        mergeability: 'conflicting',
      });
      for (const patch of [
        {
          statusCheckRollup: [
            ...checks,
            { name: 'Build, Lint, and Test', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        },
        { isDraft: true },
        { state: 'MERGED' },
        { mergeable: 'CONFLICTING' },
        { statusCheckRollup: [] },
        { statusCheckRollup: checks.slice(1) },
        { statusCheckRollup: checks.map((check) => ({ ...check, conclusion: 'FAILURE' })) },
        { statusCheckRollup: [...checks, { context: 'codecov/patch', state: 'FAILURE' }] },
        {
          statusCheckRollup: [
            ...checks,
            { name: 'codecov/patch', status: 'COMPLETED', conclusion: 'NEUTRAL' },
          ],
        },
      ]) {
        await host.save({ prs: [{ ...pr, ...patch }] });
        expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
          ready: false,
          landed: false,
        });
      }
      await host.save({
        prs: [
          {
            ...pr,
            statusCheckRollup: [
              ...checks,
              { name: 'Report diagnostics', status: 'COMPLETED', conclusion: 'FAILURE' },
            ],
          },
        ],
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        ready: false,
        ci: { failed: true },
      });
      ignoredCiChecks = ['Report diagnostics'];
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        ready: true,
        ci: { failed: false },
      });
      const diagnostic = { name: 'Report diagnostics', status: 'COMPLETED', conclusion: 'FAILURE' };
      for (const [eligible, failed] of [
        [[], false],
        [[...checks, { ...diagnostic, name: 'Report Diagnostics' }], true],
        [[...checks, { ...checks[0], conclusion: 'FAILURE' }], true],
        [[...checks, { name: 'Package scan', status: 'IN_PROGRESS', conclusion: null }], false],
      ] as const) {
        await host.save({ prs: [{ ...pr, statusCheckRollup: [...eligible, diagnostic] }] });
        expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
          ready: false,
          ci: { failed },
        });
      }
      for (const prs of [
        [pr, pr],
        [{ ...pr, baseRefName: 'wrong' }],
        [{ ...pr, headRefName: 'wrong' }],
      ]) {
        await host.save({ prs });
        expect(await Effect.runPromise(adapter.pullRequest(intent))).toEqual({ kind: 'ambiguous' });
      }
    } finally {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);
it.each([undefined, 'comparison', 'landing'] as const)(
  'checks a retargeted publication found by the unfiltered lookup (purpose: %s)',
  drivenAdapterIntegrationTests,
  async (purpose) => {
    const head = 'a'.repeat(40);
    const intent: Intent = {
      id: 'retargeted',
      issue: 577,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
      base: head,
      context: '',
      branch: 'factory/job-retargeted',
      createdAt: 1,
      expectedStage: 'implementation',
    };
    const target = {
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
      headRefName: intent.branch,
      baseRefName: 'other-target',
      headRefOid: head,
      state: 'OPEN',
    };
    const check = {
      name: 'E2E Tests',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: 'https://github.com/rafaeltab/wallpaperdb/actions/runs/50/job/60',
    };
    const fields = 'url,headRefName,baseRefName,headRefOid';
    const expectedFields = purpose
      ? `${fields},state`
      : `${fields},baseRefOid,state,mergeable,isDraft,statusCheckRollup`;
    const commands: string[][] = [];
    const revisions: number[] = [];
    const recorded: ObservedCiFailure[] = [];
    const adapter = githubIssues(
      {
        project: '/unused',
        base: head,
        ciRevision: Effect.sync(() => {
          const revision = 10 + commands.length;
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
      },
      async (args) => {
        commands.push(args);
        if (args.includes('--base')) return [];
        return [
          purpose
            ? target
            : {
                ...target,
                baseRefOid: head,
                mergeable: 'MERGEABLE',
                isDraft: false,
                statusCheckRollup: [check],
              },
        ];
      }
    );

    expect(await Effect.runPromise(adapter.pullRequest(intent, purpose))).toEqual({
      kind: 'ambiguous',
    });
    const lookups = commands.map((args) => {
      const option = (flag: string) => {
        const index = args.indexOf(flag);
        return index === -1 ? undefined : args[index + 1];
      };
      return {
        command: args.slice(0, 2),
        repo: option('--repo'),
        state: option('--state'),
        head: option('--head'),
        base: option('--base'),
        fields: new Set(option('--json')?.split(',')),
      };
    });
    const lookup = {
      command: ['pr', 'list'],
      repo: 'rafaeltab/wallpaperdb',
      state: 'all',
      head: intent.branch,
      fields: new Set(expectedFields.split(',')),
    };
    expect(lookups).toEqual([
      { ...lookup, base: 'main' },
      { ...lookup, base: undefined },
    ]);
    expect(revisions).toEqual(purpose ? [] : [10, 11, 12]);
    expect(recorded).toEqual(
      purpose
        ? []
        : [
            {
              pr: 999,
              url: target.url,
              head,
              branch: intent.branch,
              target: target.baseRefName,
              checks: [check.name],
              observedAfterRevision: 10,
              observedAtRevision: 12,
            },
          ]
    );
  }
);

/** Runs a workflow for the published commit and returns where GitHub shows its jobs. */
async function workflowRun({ github, base }: Host, jobs: readonly NewWorkflowJob[]) {
  github.setDefaultBranch({ name: 'main', tip: base });
  const run = github.createWorkflowRun({ commit: base, jobs });
  const read = await github.github.readWorkflowRunJobs(run);
  if (!read.ok) throw new Error('Missing workflow run');
  const job = (name: string) => {
    const found = read.value.jobs.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`Missing job ${name}`);
    return found;
  };
  return {
    run,
    jobId: (name: string) => job(name).id,
    detailsUrl: (name: string) => job(name).html_url,
  };
}

async function publicationScenario(readJobs?: (github: GitHub) => GitHub['readWorkflowRunJobs']) {
  const host = await protocol({ github: { driver: sdkDriver() } });
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const intent: Intent = {
    id: 'base-advance',
    issue: 577,
    issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
    base: host.base,
    context: '',
    branch: 'factory/job-base-advance',
    createdAt: 1,
    expectedStage: 'implementation',
  };
  const stop = new AbortController();
  const { github } = host.github;
  const read = githubRequests({
    project: host.repository,
    github: readJobs ? { ...github, readWorkflowRunJobs: readJobs(github) } : github,
    directory: `${host.directory}/state`,
    signal: stop.signal,
  });
  const adapter = githubIssues({
    project: host.repository,
    base: host.base,
    read,
    send: read.send,
  });
  const pr = {
    url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
    headRefName: intent.branch,
    baseRefName: 'main',
    headRefOid: host.base,
    baseRefOid: host.base,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    statusCheckRollup: ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'].map(
      (name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })
    ),
  };
  return {
    host,
    read,
    intent,
    adapter,
    pr,
    close: async () => {
      stop.abort();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    },
  };
}
it(
  'preserves current-head readiness after an independent target-branch advance',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, intent, adapter, pr, close } = await publicationScenario();
    try {
      await host.save({ prs: [pr] });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        kind: 'found',
        commit: host.base,
        ready: true,
        landed: false,
      });
      const liveBase = 'c'.repeat(40);
      await host.save({ prs: [{ ...pr, baseRefOid: liveBase }] });
      const observed = await Effect.runPromise(adapter.pullRequest(intent));
      process.stdout.write(
        'Independent base advance: ' +
          JSON.stringify({ pinnedComparison: intent.base, liveBase, observed }) +
          '\n'
      );
      expect(observed).toMatchObject({
        kind: 'found',
        url: pr.url,
        commit: host.base,
        ready: true,
        landed: false,
      });
      await host.save({ prs: [{ ...pr, baseRefOid: liveBase, mergeable: 'CONFLICTING' }] });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        kind: 'found',
        ready: false,
      });
    } finally {
      await close();
    }
  }
);
it(
  'reports current CI step progress and rejects unrelated run or head observations',
  drivenAdapterIntegrationTests,
  async () => {
    let patch: { head_sha?: string; run_id?: number } = {};
    const { host, intent, adapter, pr, close } = await publicationScenario(
      (github) =>
        async (...read) => {
          const result = await github.readWorkflowRunJobs(...read);
          if (!result.ok) return result;
          const jobs = result.value.jobs.map((job) => ({ ...job, ...patch }));
          return { ...result, value: { ...result.value, jobs } };
        }
    );
    try {
      const job = 'Build, Lint, and Test';
      const { run, detailsUrl } = await workflowRun(host, [
        { name: job, steps: [{ name: 'Build', status: 'in_progress' }] },
      ]);
      const current = {
        ...pr,
        statusCheckRollup: pr.statusCheckRollup.map((check) => ({
          ...check,
          detailsUrl: `${detailsUrl(job)}?pr=999`,
          status: 'IN_PROGRESS',
          conclusion: null,
        })),
      };
      await host.save({ prs: [current] });
      const beforeStep = await Effect.runPromise(adapter.pullRequest(intent));
      expect(beforeStep).toMatchObject({ ready: false, ci: { failed: false } });
      host.github.advanceTime(20 * 60_000);
      host.github.updateWorkflowStep(run, job, { name: 'Build' });
      const afterStep = await Effect.runPromise(adapter.pullRequest(intent));
      if (beforeStep.kind !== 'found' || afterStep.kind !== 'found')
        throw new Error('Expected current CI');
      expect(afterStep.ci?.progress).not.toBe(beforeStep.ci?.progress);
      for (const unrelated of [{ head_sha: 'f'.repeat(40) }, { run_id: 999 }]) {
        patch = unrelated;
        await expect(Effect.runPromise(adapter.pullRequest(intent))).rejects.toMatchObject({
          _tag: 'Unavailable',
        });
      }
    } finally {
      await close();
    }
  }
);

it(
  'uses the saved exclusions when they change during an in-flight workflow observation',
  drivenAdapterIntegrationTests,
  async () => {
    const required = 'Build, Lint, and Test';
    const name = 'Report diagnostics';
    let ignored: string[] = [];
    const { host, intent, read, pr, close } = await publicationScenario(
      (github) =>
        async (...request) => {
          const result = await github.readWorkflowRunJobs(...request);
          ignored = [name];
          return result;
        }
    );
    const adapter = githubIssues({
      project: host.repository,
      base: host.base,
      ignoredCiChecks: Effect.sync(() => ignored),
      read,
      send: read.send,
    });
    try {
      const { jobId, detailsUrl } = await workflowRun(host, [{ name }, { name: required }]);
      await host.save({
        prs: [
          {
            ...pr,
            statusCheckRollup: [
              ...pr.statusCheckRollup.filter((check) => check.name !== required),
              {
                name: required,
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
                detailsUrl: detailsUrl(required),
              },
              {
                name,
                status: 'COMPLETED',
                conclusion: 'FAILURE',
                detailsUrl: detailsUrl(name),
              },
            ],
          },
        ],
      });
      const result = await Effect.runPromise(adapter.pullRequest(intent));
      expect(result).toMatchObject({ ready: true, ci: { failed: false } });
      if (result.kind !== 'found') throw new Error('Expected the current PR');
      expect(result.ci?.progress).toContain(required);
      expect(result.ci?.progress).not.toContain(name);
      expect(result.ci?.progress).not.toContain(`\\"id\\":${jobId(name)}`);
      expect(result.ci?.progress).toContain(`\\"id\\":${jobId(required)}`);
    } finally {
      await close();
    }
  }
);

it.each([
  { name: 'Report diagnostics', conclusion: 'SUCCESS', exclude: false, ready: true },
  { name: 'Report diagnostics', conclusion: 'FAILURE', exclude: false, ready: false },
  { name: 'Build, Lint, and Test', conclusion: 'FAILURE', exclude: true, ready: true },
])(
  'uses the current rollup when $name job details are unavailable ($conclusion, excluded: $exclude)',
  drivenAdapterIntegrationTests,
  async ({ name, conclusion, exclude, ready }) => {
    let ignored: string[] = [];
    const { host, intent, read, pr, close } = await publicationScenario(
      (github) =>
        (...request) => {
          if (exclude) ignored = [name];
          return github.readWorkflowRunJobs(...request);
        }
    );
    const adapter = githubIssues({
      project: host.repository,
      base: host.base,
      ignoredCiChecks: Effect.sync(() => ignored),
      read,
      send: read.send,
    });
    try {
      await host.save({
        prs: [
          {
            ...pr,
            statusCheckRollup: [
              ...pr.statusCheckRollup.filter((check) => check.name !== name),
              {
                name,
                status: 'COMPLETED',
                conclusion,
                detailsUrl: 'https://github.com/rafaeltab/wallpaperdb/actions/runs/123/job/456',
              },
            ],
          },
        ],
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        kind: 'found',
        ready,
        ci: { failed: !ready, failingNames: ready ? [] : [name] },
      });
      const operations = host.github.requests().map(({ operation }) => operation);
      expect(operations.includes('readWorkflowRunJobs')).toBe(exclude);
    } finally {
      await close();
    }
  }
);

it(
  'keeps progress stable when optional job details disappear and return',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, intent, adapter, pr, close } = await publicationScenario();
    const diagnostics = 'Report diagnostics';
    try {
      const { detailsUrl } = await workflowRun(host, [{ name: diagnostics }]);
      await host.save({
        prs: [
          {
            ...pr,
            statusCheckRollup: [
              ...pr.statusCheckRollup.map((check) =>
                check.name === 'Build, Lint, and Test'
                  ? { ...check, status: 'IN_PROGRESS', conclusion: null }
                  : check
              ),
              {
                name: diagnostics,
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
                detailsUrl: detailsUrl(diagnostics),
              },
            ],
          },
        ],
      });
      const before = await Effect.runPromise(adapter.pullRequest(intent));
      expect(before).toMatchObject({ kind: 'found', ready: false, ci: { failed: false } });
      host.github.failNextRequest({ kind: 'http-status', status: 404 });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toEqual(before);
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toEqual(before);
    } finally {
      await close();
    }
  }
);

it(
  'verifies a newly applicable required run on the next observation',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, intent, read, pr, close } = await publicationScenario();
    const required = 'Build, Lint, and Test';
    let ignored: string[] = [required];
    const adapter = githubIssues({
      project: host.repository,
      base: host.base,
      read,
      send: read.send,
      ignoredCiChecks: Effect.sync(() => {
        const current = ignored;
        ignored = [];
        return current;
      }),
    });
    try {
      const jobs = Array.from({ length: 101 }, (_, index) => ({ name: `Job ${index}` }));
      const { jobId, detailsUrl } = await workflowRun(host, jobs);
      await host.save({
        prs: [
          {
            ...pr,
            statusCheckRollup: pr.statusCheckRollup.map((check) =>
              check.name === required
                ? {
                    ...check,
                    detailsUrl: detailsUrl('Job 99'),
                  }
                : check
            ),
          },
        ],
      });
      const comparison = await Effect.runPromise(
        adapter.pullRequest({ ...intent, actionId: 'published-action' }, 'comparison')
      );
      expect(comparison).toMatchObject({
        kind: 'found',
        number: 999,
        commit: host.base,
        ready: false,
        landed: false,
      });
      await expect(Effect.runPromise(adapter.pullRequest(intent))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        ready: true,
        ci: {
          failed: false,
          progress: expect.stringContaining(`\\"id\\":${jobId('Job 99')}`),
        },
      });
    } finally {
      await close();
    }
  }
);

it(
  'observes the exact PR identity and branch for a pinned implementation base',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, read, pr, close } = await publicationScenario();
    let current = pr;
    const adapter = githubIssues({
      project: host.repository,
      base: host.base,
      read: (args, signal) =>
        args[0] === 'pr' && args[1] === 'view' && args[2] === '999'
          ? Promise.resolve(current)
          : read(args, signal),
    });
    const observe = adapter.observeImplementationBase;
    if (!observe) throw new Error('GitHub adapter must observe implementation base identity');
    try {
      expect(await Effect.runPromise(observe(999))).toEqual({
        open: true,
        head: host.base,
        branch: pr.headRefName,
      });
      current = { ...pr, state: 'CLOSED' };
      expect(await Effect.runPromise(observe(999))).toMatchObject({ open: false, head: host.base });
      current = { ...pr, url: 'https://github.com/rafaeltab/wallpaperdb/pull/998' };
      await expect(Effect.runPromise(observe(999))).rejects.toMatchObject({
        operation: 'observe-implementation-base',
      });
    } finally {
      await close();
    }
  }
);

it(
  'verifies authenticated default landing and exposes missing lifecycle automation without regressing release states',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await publicationScenario();
    try {
      const merged = { ...f.pr, state: 'MERGED' };
      const landing = { pr: 999, merge: 'd'.repeat(40), head: f.pr.headRefOid };
      await f.host.save({ prs: [merged], landing });
      expect(await Effect.runPromise(f.adapter.pullRequest(f.intent))).toMatchObject({
        ready: false,
        landed: true,
        lifecycle: 'Linked issue closed; project Done',
      });
      expect(await Effect.runPromise(f.adapter.pullRequest(f.intent, 'landing'))).toMatchObject({
        landed: true,
        ready: false,
        number: 999,
        commit: f.pr.headRefOid,
        comparisonTargetMatched: true,
      });
      await f.host.save({ prs: [merged], landing: { ...landing, status: 'Released' } });
      expect(await Effect.runPromise(f.adapter.pullRequest(f.intent))).toMatchObject({
        landed: true,
        lifecycle: 'Linked issue closed; project Released',
      });
      await f.host.save({
        prs: [merged],
        landing: { ...landing, issueState: 'OPEN', status: 'In Review' },
      });
      expect(await Effect.runPromise(f.adapter.pullRequest(f.intent))).toMatchObject({
        landed: true,
        lifecycle: expect.stringContaining('automation pending'),
      });
      for (const patch of [{ head: 'e'.repeat(40) }, { base: 'feature' }]) {
        await f.host.save({ prs: [merged], landing: { ...landing, ...patch } });
        expect(await Effect.runPromise(f.adapter.pullRequest(f.intent))).toMatchObject({
          landed: false,
        });
      }
      await f.host.save({ prs: [{ ...merged, state: 'CLOSED' }], landing });
      expect(await Effect.runPromise(f.adapter.pullRequest(f.intent))).toMatchObject({
        ready: false,
        landed: false,
      });
      expect(
        (await f.host.calls()).some(
          (call) => call.args.includes('item-edit') || call.args.includes('close')
        )
      ).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it(
  'observes actual default landing after external retarget while keeping feature merges unlanded',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await publicationScenario();
    try {
      const intent = { ...f.intent, prBase: 'feature' };
      const landing = { pr: 999, merge: 'd'.repeat(40), head: f.pr.headRefOid };
      await f.host.save({ respectPRFilters: true, prs: [{ ...f.pr, state: 'MERGED' }], landing });
      expect(await Effect.runPromise(f.adapter.pullRequest(intent))).toMatchObject({
        ready: false,
        landed: true,
      });
      expect(await Effect.runPromise(f.adapter.pullRequest(intent, 'landing'))).toMatchObject({
        landed: true,
        comparisonTargetMatched: false,
      });
      await f.host.save({
        respectPRFilters: true,
        prs: [{ ...f.pr, baseRefName: 'feature', state: 'MERGED' }],
        landing: { ...landing, base: 'feature', mergedAt: '2026-12-03T12:46:08Z' },
        nativeLandingStacks: [],
      });
      expect(await Effect.runPromise(f.adapter.pullRequest(intent))).toMatchObject({
        ready: false,
        landed: false,
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'recognizes a non-bottom native stack merge even while higher layers remain open',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await publicationScenario();
    try {
      const base = 'middle-parent';
      const merged = { ...f.pr, state: 'MERGED', baseRefName: base };
      const mergedAt = '2026-12-03T12:46:08Z';
      const landing = {
        pr: 999,
        merge: 'd'.repeat(40),
        head: f.pr.headRefOid,
        base,
        mergedAt,
      };
      const bottom = {
        number: 998,
        state: 'closed',
        merged_at: '2026-12-03T12:46:06Z',
        head: { sha: 'b'.repeat(40) },
      };
      const middle = {
        number: 999,
        state: 'closed',
        merged_at: mergedAt,
        head: { sha: f.pr.headRefOid },
      };
      const top = { number: 1000, state: 'open', merged_at: null, head: { sha: 'c'.repeat(40) } };
      const stack = { number: 7, base: { ref: 'main' }, pull_requests: [bottom, middle, top] };
      const observe = async (group: typeof stack) => {
        await f.host.save({ prs: [merged], landing, nativeLandingStacks: [group] });
        return Effect.runPromise(f.adapter.pullRequest({ ...f.intent, prBase: base }, 'landing'));
      };
      expect(await observe(stack)).toMatchObject({ landed: true, comparisonTargetMatched: true });
      expect(await observe({ ...stack, base: { ref: 'feature' } })).toMatchObject({
        landed: false,
      });
      expect(
        await observe({
          ...stack,
          pull_requests: [{ ...bottom, state: 'open', merged_at: null }, middle, top],
        })
      ).toMatchObject({ landed: false });
    } finally {
      await f.close();
    }
  }
);

it.each(['main', 'factory/parent'])(
  'classifies unchanged-head CI repair for target %s',
  drivenAdapterIntegrationTests,
  async (target) => {
    const host = await protocol();
    const branch = 'factory/job-1';
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/999';
    try {
      await host.save({
        prs: [
          {
            url,
            headRefName: branch,
            baseRefName: target,
            headRefOid: host.base,
            baseRefOid: host.base,
            state: 'OPEN',
            isDraft: false,
            mergeable: 'MERGEABLE',
            statusCheckRollup: [
              { name: 'Build, Lint, and Test', status: 'COMPLETED', conclusion: 'FAILURE' },
            ],
          },
        ],
      });
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        read: host.readGitHub,
        managedRebases: Effect.succeed([
          {
            pr: 999,
            url,
            head: host.base,
            branch,
            previousHead: host.base,
            previousTarget: 'main',
            target,
            onto: host.base,
            previousChecks: [],
          },
        ]),
      });
      const intent = {
        id: 'job-1',
        issue: 577,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
        createdAt: 0,
        expectedStage: 'implementation' as const,
        base: host.base,
        branch,
        context: '',
      };
      const observed = await Effect.runPromise(issues.pullRequest(intent));
      expect(observed).toMatchObject({ kind: 'found', commit: host.base, ci: { failed: true } });
      if (target === 'main') expect(observed).not.toHaveProperty('reviewedCommit');
      else
        expect(observed).toMatchObject({
          reviewedCommit: host.base,
          previousHead: host.base,
          parent: host.base,
        });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'keeps the owning publication when separate pull requests share a head branch',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, read, intent, pr, close } = await publicationScenario();
    const rewritten = 'c'.repeat(40);
    const rebases = [
      {
        pr: 999,
        url: pr.url,
        head: rewritten,
        branch: intent.branch,
        previousHead: host.base,
        previousTarget: 'main',
        target: 'factory/parent',
        onto: 'd'.repeat(40),
        previousChecks: [],
      },
    ];
    const adapter = githubIssues({
      project: host.repository,
      base: host.base,
      read,
      managedRebases: Effect.succeed(rebases),
    });
    const other = { ...pr, url: 'https://github.com/rafaeltab/wallpaperdb/pull/998' };
    const moved = {
      ...pr,
      headRefOid: rewritten,
      baseRefName: 'factory/parent',
      statusCheckRollup: [
        { name: 'Build, Lint, and Test', status: 'IN_PROGRESS', conclusion: null },
      ],
    };
    try {
      await host.save({
        respectPRFilters: true,
        prs: [{ ...other, state: 'CLOSED' }, moved],
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent))).toMatchObject({
        kind: 'found',
        url: pr.url,
        commit: rewritten,
        base: 'factory/parent',
        reviewedCommit: host.base,
        ready: false,
        ci: { failed: false },
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent, 'comparison'))).toMatchObject({
        kind: 'found',
        number: 999,
        url: pr.url,
        commit: rewritten,
      });

      // Both open comparisons now see the same branch head. The planned target
      // identifies the unbound comparison and a recorded owner takes precedence.
      await host.save({
        respectPRFilters: true,
        prs: [{ ...other, headRefOid: rewritten }, moved],
      });
      expect(await Effect.runPromise(adapter.pullRequest(intent, 'comparison'))).toMatchObject({
        kind: 'found',
        number: 998,
        url: other.url,
        base: 'main',
      });
      expect(
        await Effect.runPromise(adapter.pullRequest(intent, 'comparison', pr.url))
      ).toMatchObject({
        kind: 'found',
        number: 999,
        url: pr.url,
        base: 'factory/parent',
      });
    } finally {
      await close();
    }
  }
);
