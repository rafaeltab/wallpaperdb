import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { headTip, mainTip } from './fixtures/new-pull-request.js';
import { restUser } from './fixtures/rest-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';
import { api, coreFacts, createRuns, jobsNamed, web } from './helpers/workflow-runs.js';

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
