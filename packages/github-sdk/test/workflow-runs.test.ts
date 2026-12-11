import { expect, it } from 'vitest';
import { coreFacts, coreHeaders } from './fixtures/blocked-by-response.js';
import {
  queuedWorkflowJob,
  queuedWorkflowRun,
  workflowJob,
  workflowJobsAnswer,
  workflowRun,
  workflowRunsAnswer,
} from './fixtures/workflow-responses.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const runs = '/repos/octo-org/demo/actions/runs';
const run = 48883068884;
const jobs = `${runs}/${run}/jobs?filter=latest`;

const nextPage = (path: string, page: number) =>
  `<https://api.github.com/repositories/1492350441${path}&page=${page}>; rel="next"`;

it(
  'lists the workflow runs of the repository with every field in one request',
  drivenAdapterIntegrationTests,
  async () => {
    const listed = [workflowRun(48883068884), queuedWorkflowRun(48883068804)];

    await withGitHubStub(
      () => json(workflowRunsAnswer(listed), coreHeaders),
      async ({ github, requests }) => {
        const result = await github.listWorkflowRuns();

        expect(result).toEqual({
          ok: true,
          value: { workflowRuns: listed, totalCount: 2 },
          ...coreFacts,
        });
        expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
          { method: 'GET', path: `${runs}?per_page=100&page=1` },
        ]);
      }
    );
  }
);

it(
  'reads a repository without workflow runs as an empty list',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(workflowRunsAnswer([]), coreHeaders),
      async ({ github }) => {
        expect(await github.listWorkflowRuns()).toEqual({
          ok: true,
          value: { workflowRuns: [], totalCount: 0 },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'follows the pages GitHub announces and returns the workflow runs of them all',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(workflowRunsAnswer([workflowRun(3)], 3), {
        ...coreHeaders,
        link: nextPage(`${runs}?per_page=1`, 2),
      }),
      json(workflowRunsAnswer([workflowRun(2)], 3), {
        ...coreHeaders,
        link: nextPage(`${runs}?per_page=1`, 3),
      }),
      json(workflowRunsAnswer([workflowRun(1)], 3), coreHeaders),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listWorkflowRuns({ pageSize: 1 });

        expect(result).toEqual({
          ok: true,
          value: { workflowRuns: [workflowRun(3), workflowRun(2), workflowRun(1)], totalCount: 3 },
          ...coreFacts,
        });
        expect(requests.map(({ path }) => path)).toEqual([
          `${runs}?per_page=1&page=1`,
          `${runs}?per_page=1&page=2`,
          `${runs}?per_page=1&page=3`,
        ]);
      }
    );
  }
);

it(
  'reads up to a limit that ends inside a page in pages of one size, so that no run is read twice',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(workflowRunsAnswer([workflowRun(5), workflowRun(4)], 5), {
        ...coreHeaders,
        link: nextPage(`${runs}?per_page=2`, 2),
      }),
      json(workflowRunsAnswer([workflowRun(3), workflowRun(2)], 5), {
        ...coreHeaders,
        link: nextPage(`${runs}?per_page=2`, 3),
      }),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listWorkflowRuns({ limit: 3, pageSize: 2 });

        expect(result).toEqual({
          ok: true,
          value: { workflowRuns: [workflowRun(5), workflowRun(4), workflowRun(3)], totalCount: 5 },
          ...coreFacts,
        });
        expect(requests.map(({ path }) => path)).toEqual([
          `${runs}?per_page=2&page=1`,
          `${runs}?per_page=2&page=2`,
        ]);
      }
    );
  }
);

it(
  'stops at the limit, asking for no more workflow runs than are left to read',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        json(workflowRunsAnswer([workflowRun(7831)], 7831), {
          ...coreHeaders,
          link: nextPage(`${runs}?per_page=1`, 2),
        }),
      async ({ github, requests }) => {
        const result = await github.listWorkflowRuns({ limit: 1 });

        expect(result).toEqual({
          ok: true,
          value: { workflowRuns: [workflowRun(7831)], totalCount: 7831 },
          ...coreFacts,
        });
        expect(requests.map(({ path }) => path)).toEqual([`${runs}?per_page=1&page=1`]);
      }
    );
  }
);

it(
  'fails as a whole, with no partial list, when a later page of workflow runs cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(workflowRunsAnswer([workflowRun(2)], 2), {
        ...coreHeaders,
        link: nextPage(`${runs}?per_page=1`, 2),
      }),
      json({ message: 'Server Error' }, {}, 502),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github }) => {
        const result = await github.listWorkflowRuns({ pageSize: 1 });

        expect(result).toMatchObject({ ok: false, failure: { kind: 'server-error', status: 502 } });
        expect(result).not.toHaveProperty('value');
      }
    );
  }
);

it(
  'fails as an incomplete read when GitHub lists fewer workflow runs than it counts',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(workflowRunsAnswer([workflowRun(2)], 2), coreHeaders),
      async ({ github }) => {
        expect(await github.listWorkflowRuns()).toEqual({
          ok: false,
          failure: { kind: 'incomplete-read', message: 'GitHub holds 2 entries and returned 1' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'fails as malformed when a workflow run lacks a field of the run object',
  drivenAdapterIntegrationTests,
  async () => {
    const { head_sha: _headSha, ...headless } = workflowRun(1);

    await withGitHubStub(
      () => json({ total_count: 1, workflow_runs: [headless] }, coreHeaders),
      async ({ github }) => {
        expect(await github.listWorkflowRuns()).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'workflow_runs.0.head_sha: Required' },
        });
      }
    );
  }
);

it(
  'reads the jobs of a run’s latest attempt with every field and their steps in one request',
  drivenAdapterIntegrationTests,
  async () => {
    const read = [workflowJob(150329473093), queuedWorkflowJob(150329473702)];

    await withGitHubStub(
      () => json(workflowJobsAnswer(read), coreHeaders),
      async ({ github, requests }) => {
        const result = await github.readWorkflowRunJobs(run);

        expect(result).toEqual({ ok: true, value: { jobs: read, totalCount: 2 }, ...coreFacts });
        expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
          { method: 'GET', path: `${jobs}&per_page=100&page=1` },
        ]);
      }
    );
  }
);

it(
  'follows the pages GitHub announces and returns the jobs of them all',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(workflowJobsAnswer([workflowJob(1)], 2), {
        ...coreHeaders,
        link: nextPage(`${jobs}&per_page=1`, 2),
      }),
      json(workflowJobsAnswer([workflowJob(2)], 2), coreHeaders),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.readWorkflowRunJobs(run, { pageSize: 1 });

        expect(result).toEqual({
          ok: true,
          value: { jobs: [workflowJob(1), workflowJob(2)], totalCount: 2 },
          ...coreFacts,
        });
        expect(requests.map(({ path }) => path)).toEqual([
          `${jobs}&per_page=1&page=1`,
          `${jobs}&per_page=1&page=2`,
        ]);
      }
    );
  }
);

it(
  'reads no more jobs than the limit and still reports how many the run has',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        json(workflowJobsAnswer([workflowJob(1), workflowJob(2)], 5), {
          ...coreHeaders,
          link: nextPage(`${jobs}&per_page=2`, 2),
        }),
      async ({ github, requests }) => {
        const result = await github.readWorkflowRunJobs(run, { limit: 2 });

        expect(result).toEqual({
          ok: true,
          value: { jobs: [workflowJob(1), workflowJob(2)], totalCount: 5 },
          ...coreFacts,
        });
        expect(requests).toHaveLength(1);
      }
    );
  }
);

it(
  'fails as an incomplete read when GitHub returns fewer jobs than the run has',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(workflowJobsAnswer([workflowJob(1)], 3), coreHeaders),
      async ({ github }) => {
        expect(await github.readWorkflowRunJobs(run, { limit: 2 })).toEqual({
          ok: false,
          failure: { kind: 'incomplete-read', message: 'GitHub holds 3 entries and returned 1' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'reports the jobs of a run GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ message: 'Not Found', status: '404' }, coreHeaders, 404),
      async ({ github }) => {
        expect(await github.readWorkflowRunJobs(run)).toEqual({
          ok: false,
          failure: { kind: 'not-found', status: 404, message: 'Not Found' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'fails as malformed when a job comes without its steps',
  drivenAdapterIntegrationTests,
  async () => {
    const { steps: _steps, ...stepless } = workflowJob(1);

    await withGitHubStub(
      () => json({ total_count: 1, jobs: [stepless] }, coreHeaders),
      async ({ github }) => {
        expect(await github.readWorkflowRunJobs(run)).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'jobs.0.steps: Required' },
        });
      }
    );
  }
);

it.each([
  ['a run id of 0', 0, {}, 'A workflow run id is a positive integer, not 0.'],
  ['a fractional run id', 1.5, {}, 'A workflow run id is a positive integer, not 1.5.'],
  [
    'a page size above 100',
    run,
    { pageSize: 101 },
    'A page holds between 1 and 100 entries, not 101.',
  ],
  ['a limit of 0', run, { limit: 0 }, 'A limit is a positive integer, not 0.'],
])(
  'rejects a read of jobs given %s without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_case, id, options, message) => {
    await withGitHubStub(
      () => json(workflowJobsAnswer([]), coreHeaders),
      async ({ github, requests }) => {
        await expect(github.readWorkflowRunJobs(id, options)).rejects.toThrow(
          new RangeError(message)
        );
        expect(requests).toHaveLength(0);
      }
    );
  }
);

it(
  'rejects a list of workflow runs given a page size of 0 without calling GitHub',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(workflowRunsAnswer([]), coreHeaders),
      async ({ github, requests }) => {
        await expect(github.listWorkflowRuns({ pageSize: 0 })).rejects.toThrow(
          new RangeError('A page holds between 1 and 100 entries, not 0.')
        );
        expect(requests).toHaveLength(0);
      }
    );
  }
);
