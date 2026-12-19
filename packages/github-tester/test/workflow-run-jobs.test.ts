import type { GitHubResult, WorkflowJobList } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { headTip, mainTip } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';
import { api, coreFacts, jobsNamed, progress, web } from './helpers/workflow-runs.js';

function jobProgress(read: GitHubResult<WorkflowJobList>) {
  if (!read.ok) return read.failure;
  return read.value.jobs.map(({ name, status, conclusion }) => ({ name, status, conclusion }));
}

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
