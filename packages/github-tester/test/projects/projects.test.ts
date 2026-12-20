import { createGitHub } from '@wallpaperdb/github-sdk';
import { describe, expect, it } from 'vitest';
import {
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  sdkDriver,
  startGitHubTester,
  UnsupportedByGitHubTester,
} from '../../src/index.js';
import { newProject } from '../fixtures/new-project.js';
import { graphqlFacts, numbersOf } from '../helpers/projects.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const day = 24 * 60 * 60 * 1000;

/** Five items: issues #1 to #3 and pull requests #4 and #5, each added a day after the one before. */
function fillProject(tester: GitHubTester): void {
  const numbers = [
    tester.createIssue(),
    tester.createIssue(),
    tester.createIssue(),
    tester.createPullRequest({ headRefName: 'four' }),
    tester.createPullRequest({ headRefName: 'five' }),
  ];
  for (const number of numbers) {
    tester.addProjectItem(number);
    tester.advanceTime(day);
  }
}

describe('projects', drivenAdapterIntegrationTests, () => {
  it('reads every field of a new Project through both drivers', async () => {
    const result = await runThroughEveryDriver((tester) => tester.github.readProject());

    expect(result).toEqual({ ok: true, value: newProject, ...graphqlFacts(1) });
  });

  it('shows what the DSL changed about the Project, such as whether the viewer can update it', async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.advanceTime(60_000);
      tester.updateProject({
        title: 'Roadmap',
        shortDescription: 'What ships next',
        closed: true,
        viewerCanUpdate: false,
      });
      return tester.github.readProject();
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        ...newProject,
        title: 'Roadmap',
        shortDescription: 'What ships next',
        closed: true,
        closedAt: '2026-01-01T00:01:00Z',
        updatedAt: '2026-01-01T00:01:00Z',
        viewerCanUpdate: false,
      },
    });
  });

  it('shows a reopened Project as one that is not closed', async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.updateProject({ closed: true });
      tester.updateProject({ closed: false });
      return tester.github.readProject();
    });

    expect(result).toMatchObject({ ok: true, value: { closed: false, closedAt: null } });
  });

  it('counts the items of the Project that are not archived', async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.archiveProjectItem(2);
      return tester.github.readProject();
    });

    expect(result).toMatchObject({ ok: true, value: { items: { totalCount: 4 } } });
  });

  it('leaves archived items out of the list unless they are asked for', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.archiveProjectItem(2);
      const { github } = tester;
      const archived = await github.listProjectItems({ archivedStates: ['ARCHIVED'] });
      const observed = {
        byDefault: numbersOf(await github.listProjectItems()),
        archived: archived.ok && archived.value,
        both: numbersOf(
          await github.listProjectItems({ archivedStates: ['ARCHIVED', 'NOT_ARCHIVED'] })
        ),
      };
      tester.restoreProjectItem(2);
      return { ...observed, restored: numbersOf(await github.listProjectItems()) };
    });

    expect(observed.byDefault).toEqual([1, 3, 4, 5]);
    expect(observed.archived).toMatchObject({
      items: [{ content: { number: 2 }, isArchived: true, updatedAt: '2026-01-06T00:00:00Z' }],
      totalCount: 1,
    });
    expect(observed.both).toEqual([1, 2, 3, 4, 5]);
    expect(observed.restored).toEqual([1, 2, 3, 4, 5]);
  });

  it.each([
    ['', [1, 2, 3, 4, 5]],
    ['is:issue', [1, 2, 3]],
    ['is:pr', [4, 5]],
    ['updated:>=2026-01-03', [3, 4, 5]],
    ['updated:>2026-01-03', [4, 5]],
    ['updated:<=2026-01-03', [1, 2, 3]],
    ['updated:<2026-01-03', [1, 2]],
    ['is:issue updated:>=2026-01-02', [2, 3]],
    ['  updated:>=2026-01-04   is:pr ', [4, 5]],
    ['is:issue is:pr', []],
  ])('lists the items that match the filter query "%s"', async (query, numbers) => {
    const result = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      return tester.github.listProjectItems({ query });
    });

    expect(numbersOf(result)).toEqual(numbers);
    expect(result).toMatchObject({ ok: true, value: { totalCount: numbers.length } });
  });

  it('matches an updated filter against the day the item changed, not the day its content did', async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.updateIssue(1, { title: 'Changed after it was added' });
      tester.setProjectFieldValue(2, 'Status', 'Done');
      return tester.github.listProjectItems({ query: 'updated:>=2026-01-06' });
    });

    expect(numbersOf(result)).toEqual([2]);
  });

  it.each([
    ['a qualifier outside the grammar', 'status:Todo'],
    ['free text', 'roadmap'],
    ['a time of day', 'updated:>=2026-01-03T00:00:00Z'],
    ['a negated term', '-is:issue'],
  ])('fails a scenario that filters items with %s', async (_case, query) => {
    const message = `The GitHub tester does not support the Project filter query "${query}".`;
    for (const driver of [httpDriver(), sdkDriver()]) {
      const tester = await startGitHubTester({ driver });

      const listed = await tester.github.listProjectItems({ query }).then(
        (result) => result.ok,
        () => false
      );
      const stopped = tester.stop();

      expect(listed).toBe(false);
      await expect(stopped).rejects.toThrow(UnsupportedByGitHubTester);
      await expect(stopped).rejects.toThrow(message);
    }
  });

  it('lists the items of every page in order, with a request for each page', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      const result = await tester.github.listProjectItems({ pageSize: 2 });
      return {
        result,
        requests: tester.requests().map(({ operation, cost }) => [operation, cost]),
      };
    });

    expect(numbersOf(observed.result)).toEqual([1, 2, 3, 4, 5]);
    expect(observed.result).toMatchObject({
      value: { projectId: newProject.id, totalCount: 5 },
      quota: { used: 3, remaining: 4997, graphqlCost: 3 },
    });
    expect(observed.requests).toEqual([
      ['listProjectItems', 1],
      ['listProjectItems', 1],
      ['listProjectItems', 1],
    ]);
  });

  it('stops listing at the limit and still reports how many items match', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      const result = await tester.github.listProjectItems({ limit: 3, pageSize: 2 });
      return { result, requests: tester.requests().length };
    });

    expect(numbersOf(observed.result)).toEqual([1, 2, 3]);
    expect(observed.result).toMatchObject({ ok: true, value: { totalCount: 5 } });
    expect(observed.requests).toBe(2);
  });

  it('fails the list as a whole, with no partial list, when the quota runs out before the last page', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.setQuota('graphql', { limit: 5000, remaining: 1 });
      const result = await tester.github.listProjectItems({ pageSize: 2 });
      return {
        result,
        requests: tester.requests().map(({ cost, failure }) => ({ cost, failure })),
      };
    });

    expect(observed.result).toMatchObject({
      ok: false,
      failure: { kind: 'primary-quota-exhausted' },
      quota: { remaining: 0, graphqlCost: 1 },
    });
    expect(observed.result).not.toHaveProperty('value');
    expect(observed.requests).toEqual([
      { cost: 1, failure: null },
      { cost: 0, failure: { kind: 'primary-quota-exhausted' } },
    ]);
  });

  it.each([
    [{ pageSize: 0 }, 'RangeError: A page holds between 1 and 100 entries, not 0.'],
    [{ limit: 1.5 }, 'RangeError: A limit is a positive integer, not 1.5.'],
  ])(
    'rejects a list asked with %s the same way through both drivers',
    async (options, rejection) => {
      const observed = await runThroughEveryDriver(async (tester) => ({
        rejection: await tester.github
          .listProjectItems(options)
          .then(() => null, describeRejection),
        requests: tester.requests(),
      }));

      expect(observed).toEqual({ rejection, requests: [] });
    }
  );

  it.each<[string, (tester: GitHubTester) => void, string]>([
    [
      'adds a number the repository does not have',
      (tester) => tester.addProjectItem(9),
      'RangeError: The simulated repository has no #9.',
    ],
    [
      'sets a field of something that is not an item',
      (tester) => tester.setProjectFieldValue(tester.createIssue(), 'Status', 'Todo'),
      'RangeError: The simulated Project has no item for #1.',
    ],
    [
      'archives something that is not an item',
      (tester) => tester.archiveProjectItem(tester.createIssue()),
      'RangeError: The simulated Project has no item for #1.',
    ],
    [
      'chooses an option of a field that is not a single select',
      (tester) => {
        tester.addProjectItem(tester.createIssue());
        tester.setProjectFieldValue(1, 'Title', 'Todo');
      },
      'RangeError: The Project field Title is not a single-select field.',
    ],
    [
      'names more fields than GitHub allows a Project',
      (tester) => {
        tester.addProjectItem(tester.createIssue());
        for (let field = 0; field <= 37; field += 1) {
          tester.setProjectFieldValue(1, `Field ${field}`, 'Chosen');
        }
      },
      'RangeError: GitHub allows a Project 50 fields.',
    ],
  ])('refuses a scenario that %s', async (_case, scenario, rejection) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      try {
        scenario(tester);
        return null;
      } catch (error) {
        return describeRejection(error);
      }
    });

    expect(observed).toBe(rejection);
  });

  async function send(baseUrl: string, variables: Record<string, unknown>) {
    const query = `query ReadProject($owner: String!, $number: Int!) {
    repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) { id } } }
  }`;
    const response = await fetch(`${baseUrl}/graphql`, {
      method: 'POST',
      headers: { authorization: 'Bearer github-tester-token' },
      body: JSON.stringify({ query, variables }),
    });
    return response.json();
  }

  it('answers a Project or an owner it does not simulate as GitHub answers one it does not have', async () => {
    const tester = await startGitHubTester({
      driver: httpDriver(),
      project: { owner: 'octo-org', number: 7 },
    });
    const baseUrl = tester.http?.baseUrl ?? '';

    const answers = [
      await send(baseUrl, { owner: 'octo-org', number: 8 }),
      await send(baseUrl, { owner: 'octocat', number: 7 }),
      await send(baseUrl, { owner: 'nobody', number: 7 }),
    ];
    await tester.stop();

    const missing = (number: number) => ({
      data: { repositoryOwner: { projectV2: null } },
      errors: [
        {
          type: 'NOT_FOUND',
          message: `Could not resolve to a ProjectV2 with the number ${number}.`,
          locations: [{ line: 2, column: 62 }],
          path: ['repositoryOwner', 'projectV2'],
        },
      ],
    });
    expect(answers).toEqual([missing(8), missing(7), { data: { repositoryOwner: null } }]);
  });

  it('lets the SDK report a Project it does not simulate as not found', async () => {
    const tester = await startGitHubTester({
      driver: httpDriver(),
      owner: 'octo-org',
      repository: 'demo',
      project: { owner: 'octo-org', number: 7 },
    });
    const github = createGitHub({
      baseUrl: tester.http?.baseUrl ?? '',
      token: tester.http?.token ?? '',
      owner: 'octo-org',
      repository: 'demo',
      project: { owner: 'octo-org', number: 8 },
    });

    const reads = [
      await github.readProject(),
      await github.listProjectItems(),
      await github.readProjectIndex(),
      await github.checkProjectAccess(),
    ];
    await tester.stop();

    const failure = { kind: 'not-found', status: 200, message: 'octo-org has no Project 8.' };
    expect(reads.map((read) => (read.ok ? read.value : read.failure))).toEqual([
      failure,
      failure,
      failure,
      failure,
    ]);
  });

  it('reads the Project when the only error GitHub was scripted to report calls it missing', async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const missing = {
        kind: 'graphql-errors' as const,
        errors: [
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to a ProjectV2 with the number 1.',
            path: ['repositoryOwner', 'projectV2'],
          },
        ],
      };
      const reads = [];
      tester.failNextRequest(missing);
      reads.push(await tester.github.readProject());
      tester.failNextRequest(missing);
      reads.push(await tester.github.listProjectItems());
      tester.failNextRequest(missing);
      reads.push(await tester.github.readProjectIndex());
      tester.failNextRequest(missing);
      reads.push(await tester.github.checkProjectAccess());
      return reads.map((read) => read.ok);
    });

    expect(result).toEqual([true, true, true, true]);
  });
});
