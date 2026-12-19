import { expect, it } from 'vitest';
import {
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  startGitHubTester,
  UnsupportedByGitHubTester,
} from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';
import { createRuns, jobsNamed, progress } from './helpers/workflow-runs.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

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

it('moves a step of a running job on', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    const run = tester.createWorkflowRun({
      commit: 'main',
      jobs: [{ name: 'build', steps: [{ name: 'Test', status: 'queued' }, { name: 'Report' }] }],
    });
    const step = async () => {
      const read = await tester.github.readWorkflowRunJobs(run);
      return read.ok ? read.value.jobs[0].steps : read.failure;
    };
    const seen = [await step()];
    for (const status of ['in_progress', 'completed'] as const) {
      tester.advanceTime(60_000);
      tester.updateWorkflowStep(run, 'build', { name: 'Test', status });
      seen.push(await step());
    }
    return seen;
  });

  const test = { name: 'Test', number: 1 };
  const report = expect.objectContaining({ name: 'Report', number: 2, conclusion: 'success' });
  const started_at = '2026-01-01T00:01:00Z';
  expect(observed).toEqual([
    [{ ...test, status: 'queued', conclusion: null, started_at: null, completed_at: null }, report],
    [{ ...test, status: 'in_progress', conclusion: null, started_at, completed_at: null }, report],
    [
      {
        ...test,
        status: 'completed',
        conclusion: 'success',
        started_at,
        completed_at: '2026-01-01T00:02:00Z',
      },
      report,
    ],
  ]);
});

it('rejects a change to a step no job has', drivenAdapterIntegrationTests, async () => {
  const rejection = await runThroughEveryDriver(async (tester) => {
    const run = tester.createWorkflowRun({ commit: 'main', jobs: jobsNamed('build') });
    try {
      tester.updateWorkflowStep(run, 'build', { name: 'Test' });
      return null;
    } catch (error) {
      return String(error);
    }
  });

  expect(rejection).toBe('RangeError: The job build of workflow run 1 has no step Test.');
});
