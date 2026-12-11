import type { GitHubResult, WorkflowJobList, WorkflowRunList } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import {
  type GitHubTester,
  httpDriver,
  type NewWorkflowJob,
  runThroughEveryDriver,
  startGitHubTester,
  UnsupportedByGitHubTester,
} from '../src/index.js';
import { headTip, mainTip } from './fixtures/new-pull-request.js';
import { restUser } from './fixtures/rest-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const api = 'https://api.github.com/repos/octocat/demo';
const web = 'https://github.com/octocat/demo';

const coreFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 4999,
    used: 1,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** What a test needs to tell the progress of runs apart, newest first. */
function progress(listed: GitHubResult<WorkflowRunList>) {
  if (!listed.ok) return listed.failure;
  return listed.value.workflowRuns.map(({ id, status, conclusion }) => ({
    id,
    status,
    conclusion,
  }));
}

function jobProgress(read: GitHubResult<WorkflowJobList>) {
  if (!read.ok) return read.failure;
  return read.value.jobs.map(({ name, status, conclusion }) => ({ name, status, conclusion }));
}

const jobsNamed = (...names: string[]): NewWorkflowJob[] => names.map((name) => ({ name }));

it(
  'lists a workflow run with every field through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const tip = tester.pushCommit('main', {
        message: 'Read workflow runs\n\nThrough the SDK.',
        author: 'hubot',
      });
      tester.advanceTime(60_000);
      tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build') });
      return { tip, listed: await tester.github.listWorkflowRuns() };
    });

    const hubot = { email: 'hubot@users.noreply.github.com', name: 'hubot' };
    expect(observed.listed).toEqual({
      ok: true,
      value: {
        workflowRuns: [
          {
            actor: restUser('hubot', 99629467),
            artifacts_url: `${api}/actions/runs/1/artifacts`,
            cancel_url: `${api}/actions/runs/1/cancel`,
            check_suite_id: 1,
            check_suite_node_id: 'CS_1',
            check_suite_url: `${api}/check-suites/1`,
            conclusion: null,
            created_at: '2026-01-01T00:01:00Z',
            display_title: 'Read workflow runs',
            event: 'push',
            head_branch: 'main',
            head_commit: {
              author: hubot,
              committer: hubot,
              id: observed.tip,
              message: 'Read workflow runs\n\nThrough the SDK.',
              timestamp: '2026-01-01T00:00:00Z',
              tree_id: expect.stringMatching(/^[0-9a-f]{40}$/),
            },
            head_sha: observed.tip,
            html_url: `${web}/actions/runs/1`,
            id: 1,
            jobs_url: `${api}/actions/runs/1/jobs`,
            logs_url: `${api}/actions/runs/1/logs`,
            name: 'CI',
            node_id: 'WFR_1',
            path: '.github/workflows/ci.yml',
            previous_attempt_url: null,
            rerun_url: `${api}/actions/runs/1/rerun`,
            run_attempt: 1,
            run_number: 1,
            run_started_at: '2026-01-01T00:01:00Z',
            status: 'in_progress',
            triggering_actor: restUser('hubot', 99629467),
            updated_at: '2026-01-01T00:01:00Z',
            url: `${api}/actions/runs/1`,
            workflow_id: 1,
            workflow_url: `${api}/actions/workflows/1`,
          },
        ],
        totalCount: 1,
      },
      ...coreFacts,
    });
  }
);

it(
  'reads the latest jobs of a workflow run with their steps and every field through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.advanceTime(60_000);
      const run = tester.createWorkflowRun({
        commit: 'main',
        name: 'Deploy Preview',
        jobs: [
          {
            name: 'build',
            steps: [
              { name: 'Set up job' },
              { name: 'Run tests', conclusion: 'failure' },
              { name: 'Upload report', conclusion: 'skipped' },
              { name: 'Publish', status: 'in_progress' },
              { name: 'Complete job', status: 'queued' },
            ],
          },
          { name: 'deploy', status: 'QUEUED' },
        ],
      });
      return tester.github.readWorkflowRunJobs(run);
    });

    const at = '2026-01-01T00:01:00Z';
    expect(observed).toEqual({
      ok: true,
      value: {
        jobs: [
          {
            check_run_url: `${api}/check-runs/1`,
            completed_at: null,
            conclusion: null,
            created_at: at,
            head_branch: 'main',
            head_sha: mainTip,
            html_url: `${web}/actions/runs/1/job/1`,
            id: 1,
            labels: ['ubuntu-latest'],
            name: 'build',
            node_id: 'CR_1',
            run_attempt: 1,
            run_id: 1,
            run_url: `${api}/actions/runs/1`,
            runner_group_id: 0,
            runner_group_name: 'GitHub Actions',
            runner_id: 1,
            runner_name: 'GitHub Actions 1',
            started_at: at,
            status: 'in_progress',
            steps: [
              {
                completed_at: at,
                conclusion: 'success',
                name: 'Set up job',
                number: 1,
                started_at: at,
                status: 'completed',
              },
              {
                completed_at: at,
                conclusion: 'failure',
                name: 'Run tests',
                number: 2,
                started_at: at,
                status: 'completed',
              },
              {
                completed_at: at,
                conclusion: 'skipped',
                name: 'Upload report',
                number: 3,
                started_at: at,
                status: 'completed',
              },
              {
                completed_at: null,
                conclusion: null,
                name: 'Publish',
                number: 4,
                started_at: at,
                status: 'in_progress',
              },
              {
                completed_at: null,
                conclusion: null,
                name: 'Complete job',
                number: 5,
                started_at: null,
                status: 'queued',
              },
            ],
            url: `${api}/actions/jobs/1`,
            workflow_name: 'Deploy Preview',
          },
          {
            check_run_url: `${api}/check-runs/2`,
            completed_at: null,
            conclusion: null,
            created_at: at,
            head_branch: 'main',
            head_sha: mainTip,
            html_url: `${web}/actions/runs/1/job/2`,
            id: 2,
            labels: ['ubuntu-latest'],
            name: 'deploy',
            node_id: 'CR_2',
            run_attempt: 1,
            run_id: 1,
            run_url: `${api}/actions/runs/1`,
            runner_group_id: null,
            runner_group_name: null,
            runner_id: null,
            runner_name: null,
            started_at: at,
            status: 'queued',
            steps: [],
            url: `${api}/actions/jobs/2`,
            workflow_name: 'Deploy Preview',
          },
        ],
        totalCount: 2,
      },
      ...coreFacts,
    });
  }
);

it(
  'shows each job of a workflow run as a check run of the commit, at the address of the job',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = tester.createPullRequest({ headRefName: 'use-the-sdk', headRefOid: headTip });
      tester.createWorkflowRun({ commit: 'use-the-sdk', jobs: jobsNamed('build') });
      const run = tester.createWorkflowRun({ commit: headTip, jobs: jobsNamed('lint') });
      const [pullRequest, jobs] = [
        await tester.github.readPullRequest(number),
        await tester.github.readWorkflowRunJobs(run),
      ];
      return {
        run,
        contexts: pullRequest.ok && pullRequest.value.statusCheckRollup?.contexts,
        jobs: jobs.ok && jobs.value.jobs.map(({ id, node_id }) => ({ id, node_id })),
      };
    });

    expect(observed.contexts).toMatchObject([
      {
        __typename: 'CheckRun',
        name: 'build',
        detailsUrl: `${web}/actions/runs/1/job/1`,
        permalink: `${web}/actions/runs/1/job/1`,
        url: `${web}/runs/1`,
      },
      {
        __typename: 'CheckRun',
        databaseId: 2,
        id: 'CR_2',
        name: 'lint',
        status: 'IN_PROGRESS',
        detailsUrl: `${web}/actions/runs/2/job/2`,
        permalink: `${web}/actions/runs/2/job/2`,
        url: `${web}/runs/2`,
      },
    ]);
    expect(observed.run).toBe(2);
    expect(observed.jobs).toEqual([{ id: 2, node_id: 'CR_2' }]);
  }
);

it(
  'completes a job and its workflow run when the check run of the job completes',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const run = tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build', 'lint') });
      tester.advanceTime(60_000);
      tester.completeCheck('main', 'build');
      const running = await tester.github.listWorkflowRuns();
      tester.advanceTime(60_000);
      tester.completeCheck('main', 'lint', { conclusion: 'FAILURE' });
      const [completed, jobs] = [
        await tester.github.listWorkflowRuns(),
        await tester.github.readWorkflowRunJobs(run),
      ];
      return {
        running: running.ok && running.value.workflowRuns,
        completed: completed.ok && completed.value.workflowRuns,
        jobs: jobs.ok && jobs.value.jobs,
      };
    });

    expect(observed.running).toMatchObject([
      { status: 'in_progress', conclusion: null, updated_at: '2026-01-01T00:01:00Z' },
    ]);
    expect(observed.completed).toMatchObject([
      { status: 'completed', conclusion: 'failure', updated_at: '2026-01-01T00:02:00Z' },
    ]);
    expect(observed.jobs).toMatchObject([
      {
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-01-01T00:00:00Z',
        completed_at: '2026-01-01T00:01:00Z',
      },
      {
        name: 'lint',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-01-01T00:00:00Z',
        completed_at: '2026-01-01T00:02:00Z',
      },
    ]);
  }
);

it.each([
  ['queued while it has no job', [], [], 'queued', null],
  ['queued while every job is queued', ['QUEUED', 'QUEUED'], [], 'queued', null],
  ['in progress once a job runs', ['QUEUED', 'IN_PROGRESS'], [], 'in_progress', null],
  [
    'in progress while a job is still queued',
    ['QUEUED', 'IN_PROGRESS'],
    ['SUCCESS'],
    'in_progress',
    null,
  ],
  [
    'a success when every job succeeded',
    ['IN_PROGRESS', 'IN_PROGRESS'],
    ['SUCCESS', 'SUCCESS'],
    'completed',
    'success',
  ],
  [
    'a success when the other jobs were skipped or neutral',
    ['IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS'],
    ['SUCCESS', 'SKIPPED', 'NEUTRAL'],
    'completed',
    'success',
  ],
  [
    'a failure when a job failed',
    ['IN_PROGRESS', 'IN_PROGRESS'],
    ['SUCCESS', 'FAILURE'],
    'completed',
    'failure',
  ],
  ['a failure when a job timed out', ['IN_PROGRESS'], ['TIMED_OUT'], 'completed', 'failure'],
  [
    'a failure when one job failed and another was cancelled',
    ['IN_PROGRESS', 'IN_PROGRESS'],
    ['CANCELLED', 'FAILURE'],
    'completed',
    'failure',
  ],
  [
    'cancelled when a job was cancelled and none failed',
    ['IN_PROGRESS', 'IN_PROGRESS'],
    ['CANCELLED', 'SUCCESS'],
    'completed',
    'cancelled',
  ],
] as const)(
  'reports a workflow run as %s',
  drivenAdapterIntegrationTests,
  async (_case, statuses, conclusions, status, conclusion) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const names = statuses.map((_status, index) => `job ${index + 1}`);
      tester.createWorkflowRun({
        commit: 'main',
        jobs: names.map((name, index) => ({ name, status: statuses[index] })),
      });
      // The last jobs complete, so that a job still queued is the first.
      conclusions.forEach((concluded, index) => {
        tester.completeCheck('main', names[names.length - 1 - index], { conclusion: concluded });
      });
      return progress(await tester.github.listWorkflowRuns());
    });

    expect(observed).toEqual([{ id: 1, status, conclusion }]);
  }
);

it(
  'keeps a job that is started again as the job of its workflow run, under a new id',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const run = tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build') });
      tester.completeCheck('main', 'build', { conclusion: 'FAILURE' });
      const restarted = tester.startCheck('main', 'build');
      const jobs = await tester.github.readWorkflowRunJobs(run);
      return {
        restarted,
        runs: progress(await tester.github.listWorkflowRuns()),
        jobs:
          jobs.ok &&
          jobs.value.jobs.map(({ id, node_id, html_url }) => ({ id, node_id, html_url })),
        progress: jobProgress(jobs),
      };
    });

    expect(observed).toEqual({
      restarted: 'CR_2',
      runs: [{ id: 1, status: 'in_progress', conclusion: null }],
      jobs: [{ id: 2, node_id: 'CR_2', html_url: `${web}/actions/runs/1/job/2` }],
      progress: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
  }
);

it(
  'lists workflow runs newest first, each numbered among the runs of its workflow',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.createPullRequest({ headRefName: 'use-the-sdk', headRefOid: headTip });
      const created = [
        tester.createWorkflowRun({ commit: 'main' }),
        tester.createWorkflowRun({ commit: 'use-the-sdk', name: 'Release', event: 'pull_request' }),
        tester.createWorkflowRun({ commit: headTip }),
      ];
      const listed = await tester.github.listWorkflowRuns();
      return {
        created,
        runs:
          listed.ok &&
          listed.value.workflowRuns.map((run) => ({
            id: run.id,
            name: run.name,
            path: run.path,
            event: run.event,
            run_number: run.run_number,
            workflow_id: run.workflow_id,
            head_branch: run.head_branch,
            head_sha: run.head_sha,
          })),
      };
    });

    expect(observed.created).toEqual([1, 2, 3]);
    expect(observed.runs).toEqual([
      {
        id: 3,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        event: 'push',
        run_number: 2,
        workflow_id: 1,
        head_branch: null,
        head_sha: headTip,
      },
      {
        id: 2,
        name: 'Release',
        path: '.github/workflows/release.yml',
        event: 'pull_request',
        run_number: 1,
        workflow_id: 2,
        head_branch: 'use-the-sdk',
        head_sha: headTip,
      },
      {
        id: 1,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        event: 'push',
        run_number: 1,
        workflow_id: 1,
        head_branch: 'main',
        head_sha: mainTip,
      },
    ]);
  }
);

it(
  'lists no workflow run in a repository where none ran, with one request',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const listed = await tester.github.listWorkflowRuns();
      return { listed, requests: tester.requests() };
    });

    expect(observed.listed).toEqual({
      ok: true,
      value: { workflowRuns: [], totalCount: 0 },
      ...coreFacts,
    });
    expect(observed.requests).toEqual([
      {
        operation: 'listWorkflowRuns',
        api: 'rest',
        resource: 'core',
        cost: 1,
        at: '2026-01-01T00:00:00.000Z',
        failure: null,
      },
    ]);
  }
);

function createRuns(tester: GitHubTester, count: number): void {
  for (let created = 0; created < count; created += 1) tester.createWorkflowRun({ commit: 'main' });
}

it.each([
  ['with a request for each page', { pageSize: 2 }, [5, 4, 3, 2, 1], 3],
  ['of exactly one page with one request', { pageSize: 5 }, [5, 4, 3, 2, 1], 1],
  ['a hundred a request unless told otherwise', {}, [5, 4, 3, 2, 1], 1],
  ['up to a limit that ends inside a page', { limit: 3, pageSize: 2 }, [5, 4, 3], 2],
  ['up to a limit of one with one request', { limit: 1 }, [5], 1],
])(
  'lists workflow runs %s',
  drivenAdapterIntegrationTests,
  async (_case, options, ids, requests) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      createRuns(tester, 5);
      const listed = await tester.github.listWorkflowRuns(options);
      return { listed, requests: tester.requests().map(({ operation }) => operation) };
    });

    expect(observed.listed).toMatchObject({
      ok: true,
      value: { totalCount: 5 },
      quota: { resource: 'core', used: requests, remaining: 5000 - requests, graphqlCost: null },
    });
    expect(observed.listed.ok && observed.listed.value.workflowRuns.map(({ id }) => id)).toEqual(
      ids
    );
    expect(observed.requests).toEqual(Array.from({ length: requests }, () => 'listWorkflowRuns'));
  }
);

it(
  'lists more than a hundred workflow runs across requests',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      createRuns(tester, 101);
      const listed = await tester.github.listWorkflowRuns();
      return {
        runs: listed.ok && listed.value.workflowRuns.length,
        requests: tester.requests().length,
      };
    });

    expect(observed).toEqual({ runs: 101, requests: 2 });
  }
);

it.each([
  ['with a request for each page', { pageSize: 2 }, ['job 1', 'job 2', 'job 3'], 2],
  ['a hundred a request unless told otherwise', {}, ['job 1', 'job 2', 'job 3'], 1],
  ['up to a limit, asking for no more than it', { limit: 2 }, ['job 1', 'job 2'], 1],
])(
  'reads the jobs of a workflow run %s',
  drivenAdapterIntegrationTests,
  async (_case, options, names, requests) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const run = tester.createWorkflowRun({
        commit: 'main',
        jobs: jobsNamed('job 1', 'job 2', 'job 3'),
      });
      const read = await tester.github.readWorkflowRunJobs(run, options);
      return {
        read,
        requests: tester.requests().map(({ operation, cost }) => ({ operation, cost })),
      };
    });

    expect(observed.read).toMatchObject({
      ok: true,
      value: { totalCount: 3 },
      quota: { resource: 'core', used: requests, remaining: 5000 - requests, graphqlCost: null },
    });
    expect(observed.read.ok && observed.read.value.jobs.map(({ name }) => name)).toEqual(names);
    expect(observed.requests).toEqual(
      Array.from({ length: requests }, () => ({ operation: 'readWorkflowRunJobs', cost: 1 }))
    );
  }
);

it(
  'reports the jobs of a workflow run the repository does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build') });
      return tester.github.readWorkflowRunJobs(2);
    });

    expect(observed).toEqual({
      ok: false,
      failure: { kind: 'not-found', status: 404, message: 'Not Found' },
      ...coreFacts,
    });
  }
);

it(
  'answers a scripted failure of a workflow read as the SDK reports it',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const run = tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build') });
      tester.failNextRequest(
        { kind: 'http-status', status: 503 },
        { operation: 'listWorkflowRuns' }
      );
      tester.failNextRequest({ kind: 'unavailable' }, { operation: 'readWorkflowRunJobs' });
      const [runs, jobs] = [
        await tester.github.listWorkflowRuns(),
        await tester.github.readWorkflowRunJobs(run),
      ];
      return { runs: runs.ok || runs.failure.kind, jobs: jobs.ok || jobs.failure.kind };
    });

    expect(observed).toEqual({ runs: 'server-error', jobs: 'unavailable' });
  }
);

it.each([
  [
    'a run id of zero',
    (tester: GitHubTester) => tester.github.readWorkflowRunJobs(0),
    'RangeError: A workflow run id is a positive integer, not 0.',
  ],
  [
    'a run id that is not whole',
    (tester: GitHubTester) => tester.github.readWorkflowRunJobs(1.5),
    'RangeError: A workflow run id is a positive integer, not 1.5.',
  ],
  [
    'a page of jobs larger than a hundred',
    (tester: GitHubTester) => tester.github.readWorkflowRunJobs(1, { pageSize: 101 }),
    'RangeError: A page holds between 1 and 100 entries, not 101.',
  ],
  [
    'a limit of no job',
    (tester: GitHubTester) => tester.github.readWorkflowRunJobs(1, { limit: 0 }),
    'RangeError: A limit is a positive integer, not 0.',
  ],
  [
    'a page of no run',
    (tester: GitHubTester) => tester.github.listWorkflowRuns({ pageSize: 0 }),
    'RangeError: A page holds between 1 and 100 entries, not 0.',
  ],
  [
    'a limit of half a run',
    (tester: GitHubTester) => tester.github.listWorkflowRuns({ limit: 0.5 }),
    'RangeError: A limit is a positive integer, not 0.5.',
  ],
])(
  'rejects %s without a request, the same through both drivers',
  drivenAdapterIntegrationTests,
  async (_case, call, rejection) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await call(tester).then(() => 'resolved', describeRejection),
      requests: tester.requests().length,
    }));

    expect(observed).toEqual({ rejection, requests: 0 });
  }
);

it(
  'refuses a workflow run for a commit the repository does not have',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const refusal = (() => {
        try {
          return tester.createWorkflowRun({ commit: 'no-such-branch', jobs: jobsNamed('build') });
        } catch (error) {
          return describeRejection(error);
        }
      })();
      return { refusal, runs: progress(await tester.github.listWorkflowRuns()) };
    });

    expect(observed).toEqual({
      refusal: 'RangeError: The simulated repository has no branch or commit no-such-branch.',
      runs: [],
    });
  }
);

async function withHttpTester(run: (tester: GitHubTester, baseUrl: string) => Promise<void>) {
  const tester = await startGitHubTester({ driver: httpDriver() });
  try {
    await run(tester, tester.http?.baseUrl ?? '');
  } finally {
    await tester.stop();
  }
}

async function get(address: string) {
  const response = await fetch(address, {
    headers: { authorization: 'Bearer github-tester-token' },
  });
  return {
    status: response.status,
    link: response.headers.get('link'),
    resource: response.headers.get('x-ratelimit-resource'),
    body: (await response.json()) as Record<string, unknown>,
  };
}

const idsOf = (entries: unknown) => (entries as { id: number }[]).map(({ id }) => id);

it(
  'sends the workflow reads to the REST endpoints of GitHub Actions',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester) => {
      const run = tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build') });

      await tester.github.listWorkflowRuns({ limit: 1 });
      await tester.github.readWorkflowRunJobs(run, { limit: 100 });

      const requests = tester.http?.requests() ?? [];
      expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
        { method: 'GET', path: '/repos/octocat/demo/actions/runs?per_page=1&page=1' },
        {
          method: 'GET',
          path: '/repos/octocat/demo/actions/runs/1/jobs?filter=latest&per_page=100&page=1',
        },
      ]);
      expect(requests[0]).toMatchObject({
        headers: {
          authorization: 'Bearer github-tester-token',
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        body: '',
      });
    });
  }
);

it(
  'announces the pages of the workflow run list the way GitHub does, and serves each page it announces',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      createRuns(tester, 3);
      const list = `${baseUrl}/repos/octocat/demo/actions/runs`;
      const announced = (page: number, relation: string) =>
        `<${baseUrl}/repositories/1/actions/runs?per_page=1&page=${page}>; rel="${relation}"`;

      const first = await get(`${list}?per_page=1&page=1`);
      const middle = await get(`${baseUrl}/repositories/1/actions/runs?per_page=1&page=2`);
      const whole = await get(list);

      expect([first, middle, whole].map(({ body }) => idsOf(body.workflow_runs))).toEqual([
        [3],
        [2],
        [3, 2, 1],
      ]);
      expect([first, middle, whole].map(({ body }) => body.total_count)).toEqual([3, 3, 3]);
      expect(first.link).toBe(`${announced(2, 'next')}, ${announced(3, 'last')}`);
      expect(middle.link).toBe(
        `${announced(1, 'prev')}, ${announced(3, 'next')}, ${announced(3, 'last')}, ${announced(1, 'first')}`
      );
      expect(whole.link).toBeNull();
      expect(whole).toMatchObject({ status: 200, resource: 'core' });
    });
  }
);

it(
  'announces the pages of the jobs of a workflow run with the filter the request carried',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const run = tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build', 'lint') });
      const jobs = `${baseUrl}/repos/octocat/demo/actions/runs/${run}/jobs`;
      const announced = (page: number, relation: string) =>
        `<${baseUrl}/repositories/1/actions/runs/1/jobs?per_page=1&filter=latest&page=${page}>; rel="${relation}"`;

      const first = await get(`${jobs}?filter=latest&per_page=1&page=1`);
      const second = await get(
        `${baseUrl}/repositories/1/actions/runs/1/jobs?per_page=1&filter=latest&page=2`
      );
      const unfiltered = await get(`${jobs}?per_page=1`);

      expect([first, second, unfiltered].map(({ body }) => idsOf(body.jobs))).toEqual([
        [1],
        [2],
        [1],
      ]);
      expect(first.link).toBe(`${announced(2, 'next')}, ${announced(2, 'last')}`);
      expect(second.link).toBe(`${announced(1, 'prev')}, ${announced(1, 'first')}`);
      expect(unfiltered).toMatchObject({
        status: 200,
        link: `<${baseUrl}/repositories/1/actions/runs/1/jobs?per_page=1&page=2>; rel="next", <${baseUrl}/repositories/1/actions/runs/1/jobs?per_page=1&page=2>; rel="last"`,
        body: { total_count: 2 },
      });
    });
  }
);

it(
  'answers a workflow run with the objects GitHub adds to it, which the SDK leaves out',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      tester.createWorkflowRun({ commit: 'main' });

      const { body } = await get(`${baseUrl}/repos/octocat/demo/actions/runs`);

      expect(body.workflow_runs).toMatchObject([
        {
          id: 1,
          head_repository: { full_name: 'octocat/demo' },
          pull_requests: [],
          referenced_workflows: [],
          repository: { full_name: 'octocat/demo' },
        },
      ]);
    });
  }
);

it(
  'answers a workflow read of a missing run or of another repository with a 404',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      tester.createWorkflowRun({ commit: 'main' });
      const documented = (section: string) => ({
        status: 404,
        body: {
          message: 'Not Found',
          documentation_url: `https://docs.github.com/rest/actions/${section}`,
          status: '404',
        },
      });

      const answers = [
        await get(`${baseUrl}/repos/octocat/demo/actions/runs/2/jobs`),
        await get(`${baseUrl}/repos/octocat/other/actions/runs/1/jobs`),
        await get(`${baseUrl}/repositories/2/actions/runs/1/jobs`),
        await get(`${baseUrl}/repos/octocat/other/actions/runs`),
        await get(`${baseUrl}/repositories/2/actions/runs`),
      ];

      const jobs = documented('workflow-jobs#list-jobs-for-a-workflow-run');
      const runs = documented('workflow-runs#list-workflow-runs-for-a-repository');
      expect(answers).toMatchObject([jobs, jobs, jobs, runs, runs]);
    });
  }
);

it(
  'fails a scenario that asks for the jobs of every attempt of a workflow run',
  drivenAdapterIntegrationTests,
  async () => {
    const tester = await startGitHubTester({ driver: httpDriver() });
    const run = tester.createWorkflowRun({ commit: 'main' });

    const answer = await get(
      `${tester.http?.baseUrl}/repos/octocat/demo/actions/runs/${run}/jobs?filter=all`
    );
    const stopped = tester.stop();

    const message =
      'The GitHub tester does not support the jobs of a workflow run filtered by all.';
    expect(answer).toMatchObject({ status: 501, body: { message } });
    await expect(stopped).rejects.toThrow(UnsupportedByGitHubTester);
    await expect(stopped).rejects.toThrow(message);
  }
);
