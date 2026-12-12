import { expect, it } from 'vitest';
import {
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  sdkDriver,
  startGitHubTester,
  UnsupportedByGitHubTester,
} from '../src/index.js';
import {
  newIssueItem,
  newProject,
  repositoryValue,
  statusValue,
  titleValue,
} from './fixtures/new-project.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const graphqlFacts = (used: number, graphqlCost = 1) => ({
  quota: {
    resource: 'graphql',
    limit: 5000,
    remaining: 5000 - used,
    used,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost,
  },
  scopes: ['repo', 'project'],
});

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

type ItemList = Awaited<ReturnType<GitHubTester['github']['listProjectItems']>>;

const numbersOf = (result: ItemList) =>
  result.ok
    ? result.value.items.map(({ content }) => content && 'number' in content && content.number)
    : result.failure;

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

it(
  'reads every field of a new Project through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver((tester) => tester.github.readProject());

    expect(result).toEqual({ ok: true, value: newProject, ...graphqlFacts(1) });
  }
);

it(
  'shows what the DSL changed about the Project, such as whether the viewer can update it',
  drivenAdapterIntegrationTests,
  async () => {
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
  }
);

it(
  'shows a reopened Project as one that is not closed',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.updateProject({ closed: true });
      tester.updateProject({ closed: false });
      return tester.github.readProject();
    });

    expect(result).toMatchObject({ ok: true, value: { closed: false, closedAt: null } });
  }
);

it(
  'counts the items of the Project that are not archived',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.archiveProjectItem(2);
      return tester.github.readProject();
    });

    expect(result).toMatchObject({ ok: true, value: { items: { totalCount: 4 } } });
  }
);

it(
  'lists an added issue and pull request with their content and every item field',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ title: 'Use the SDK' });
      const pullRequest = tester.createPullRequest({ headRefName: 'sdk', title: 'Add the SDK' });
      const items = [tester.addProjectItem(issue), tester.addProjectItem(pullRequest)];
      tester.mergePullRequest(pullRequest);
      return { items, listed: await tester.github.listProjectItems() };
    });

    expect(observed.items).toEqual(['PVTI_1', 'PVTI_2']);
    expect(observed.listed).toEqual({
      ok: true,
      value: {
        projectId: newProject.id,
        items: [
          newIssueItem,
          {
            ...newIssueItem,
            content: {
              __typename: 'PullRequest',
              id: 'PR_2',
              number: 2,
              repository: { id: 'R_octocat_demo', nameWithOwner: 'octocat/demo' },
              state: 'MERGED',
              title: 'Add the SDK',
              updatedAt: '2026-01-01T00:00:00Z',
              url: 'https://github.com/octocat/demo/pull/2',
            },
            fieldValues: [repositoryValue, titleValue(2, 'Add the SDK')],
            fullDatabaseId: '2',
            id: 'PVTI_2',
            type: 'PULL_REQUEST',
          },
        ],
        totalCount: 2,
      },
      ...graphqlFacts(1),
    });
  }
);

it(
  'keeps the item an issue already has when it is added again',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      const items = [tester.addProjectItem(issue), tester.addProjectItem(issue)];
      return { items, listed: numbersOf(await tester.github.listProjectItems()) };
    });

    expect(observed).toEqual({ items: ['PVTI_1', 'PVTI_1'], listed: [1] });
  }
);

it(
  'shows the option the DSL chose for each single-select field of an item',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.addProjectItem(tester.createIssue({ title: 'Use the SDK' }));
      tester.setProjectFieldValue(1, 'Status', 'In Progress');
      tester.setProjectFieldValue(1, 'Priority', 'P1');
      tester.setProjectFieldValue(1, 'Size', 'M');
      tester.setProjectFieldValue(1, 'Size', null);
      return tester.github.listProjectItems();
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        items: [
          {
            fieldValues: [
              repositoryValue,
              titleValue(1, 'Use the SDK'),
              statusValue(2, 'In Progress'),
              {
                __typename: 'ProjectV2ItemFieldSingleSelectValue',
                color: 'GRAY',
                createdAt: '2026-01-01T00:00:00Z',
                databaseId: 3,
                description: '',
                descriptionHTML: '',
                field: {
                  __typename: 'ProjectV2SingleSelectField',
                  dataType: 'SINGLE_SELECT',
                  id: 'PVTSSF_14',
                  name: 'Priority',
                },
                id: 'PVTFSV_3',
                name: 'P1',
                nameHTML: 'P1',
                optionId: '90a2489d',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        ],
      },
    });
    expect(result.ok && result.value.items[0].fieldValues).toHaveLength(4);
  }
);

it(
  'keeps a field value and moves its time when the DSL chooses another option',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.addProjectItem(tester.createIssue({ title: 'Use the SDK' }));
      tester.setProjectFieldValue(1, 'Status', 'Todo');
      tester.advanceTime(60_000);
      tester.setProjectFieldValue(1, 'Status', 'Done');
      return tester.github.listProjectItems();
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        items: [
          {
            fieldValues: [
              repositoryValue,
              titleValue(1, 'Use the SDK'),
              { ...statusValue(2, 'Done'), updatedAt: '2026-01-01T00:01:00Z' },
            ],
            updatedAt: '2026-01-01T00:01:00Z',
          },
        ],
      },
    });
  }
);

it(
  'adds the fields and options the DSL named to the fields of the Project',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.addProjectItem(tester.createIssue());
      tester.setProjectFieldValue(1, 'Status', 'In Review');
      tester.setProjectFieldValue(1, 'Priority', 'P1');
      return tester.github.readProject();
    });

    const fields = result.ok ? result.value.fields : [];
    expect(fields).toHaveLength(14);
    expect(fields[2]).toMatchObject({
      name: 'Status',
      options: [
        { name: 'Todo' },
        { name: 'In Progress' },
        { name: 'Done' },
        {
          color: 'GRAY',
          description: '',
          descriptionHTML: '',
          id: '4b5495d5',
          name: 'In Review',
          nameHTML: 'In Review',
        },
      ],
    });
    expect(fields[13]).toEqual({
      __typename: 'ProjectV2SingleSelectField',
      createdAt: '2026-01-01T00:00:00Z',
      dataType: 'SINGLE_SELECT',
      databaseId: 14,
      id: 'PVTSSF_14',
      isIssueField: false,
      name: 'Priority',
      options: [
        {
          color: 'GRAY',
          description: '',
          descriptionHTML: '',
          id: '90a2489d',
          name: 'P1',
          nameHTML: 'P1',
        },
      ],
      updatedAt: '2026-01-01T00:00:00Z',
    });
  }
);

it(
  'lists a value for the assignees, labels and linked pull requests an item has',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ labels: ['bug'], assignees: ['octocat'] });
      tester.createPullRequest({ headRefName: 'fix', closingIssues: [issue], labels: ['bug'] });
      tester.addProjectItem(1);
      tester.addProjectItem(2);
      return tester.github.listProjectItems();
    });

    const kinds = result.ok
      ? result.value.items.map(({ fieldValues }) =>
          fieldValues.map(({ __typename, field }) => `${__typename}: ${field?.name}`)
        )
      : [];
    expect(kinds).toEqual([
      [
        'ProjectV2ItemFieldUserValue: Assignees',
        'ProjectV2ItemFieldRepositoryValue: Repository',
        'ProjectV2ItemFieldLabelValue: Labels',
        'ProjectV2ItemFieldPullRequestValue: Linked pull requests',
        'ProjectV2ItemFieldTextValue: Title',
      ],
      [
        'ProjectV2ItemFieldRepositoryValue: Repository',
        'ProjectV2ItemFieldLabelValue: Labels',
        'ProjectV2ItemFieldTextValue: Title',
      ],
    ]);
  }
);

it(
  'leaves archived items out of the list unless they are asked for',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.archiveProjectItem(2);
      const { github } = tester;
      const archived = await github.listProjectItems({ archivedStates: ['ARCHIVED'] });
      return {
        byDefault: numbersOf(await github.listProjectItems()),
        archived: archived.ok && archived.value,
        both: numbersOf(
          await github.listProjectItems({ archivedStates: ['ARCHIVED', 'NOT_ARCHIVED'] })
        ),
      };
    });

    expect(observed.byDefault).toEqual([1, 3, 4, 5]);
    expect(observed.archived).toMatchObject({
      items: [{ content: { number: 2 }, isArchived: true, updatedAt: '2026-01-06T00:00:00Z' }],
      totalCount: 1,
    });
    expect(observed.both).toEqual([1, 2, 3, 4, 5]);
  }
);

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
])(
  'lists the items that match the filter query "%s"',
  drivenAdapterIntegrationTests,
  async (query, numbers) => {
    const result = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      return tester.github.listProjectItems({ query });
    });

    expect(numbersOf(result)).toEqual(numbers);
    expect(result).toMatchObject({ ok: true, value: { totalCount: numbers.length } });
  }
);

it(
  'matches an updated filter against the day the item changed, not the day its content did',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      tester.updateIssue(1, { title: 'Changed after it was added' });
      tester.setProjectFieldValue(2, 'Status', 'Done');
      return tester.github.listProjectItems({ query: 'updated:>=2026-01-06' });
    });

    expect(numbersOf(result)).toEqual([2]);
  }
);

it.each([
  ['a qualifier outside the grammar', 'status:Todo'],
  ['free text', 'roadmap'],
  ['a time of day', 'updated:>=2026-01-03T00:00:00Z'],
  ['a negated term', '-is:issue'],
])(
  'fails a scenario that filters items with %s',
  drivenAdapterIntegrationTests,
  async (_case, query) => {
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
  }
);

it(
  'lists the items of every page in order, with a request for each page',
  drivenAdapterIntegrationTests,
  async () => {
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
  }
);

it(
  'stops listing at the limit and still reports how many items match',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      fillProject(tester);
      const result = await tester.github.listProjectItems({ limit: 3, pageSize: 2 });
      return { result, requests: tester.requests().length };
    });

    expect(numbersOf(observed.result)).toEqual([1, 2, 3]);
    expect(observed.result).toMatchObject({ ok: true, value: { totalCount: 5 } });
    expect(observed.requests).toBe(2);
  }
);

it(
  'fails the list as a whole, with no partial list, when the quota runs out before the last page',
  drivenAdapterIntegrationTests,
  async () => {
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
  }
);

it.each([
  [{ pageSize: 0 }, 'RangeError: A page holds between 1 and 100 entries, not 0.'],
  [{ limit: 1.5 }, 'RangeError: A limit is a positive integer, not 1.5.'],
])(
  'rejects a list asked with %s the same way through both drivers',
  drivenAdapterIntegrationTests,
  async (options, rejection) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await tester.github.listProjectItems(options).then(() => null, describeRejection),
      requests: tester.requests(),
    }));

    expect(observed).toEqual({ rejection, requests: [] });
  }
);

it(
  "shows an issue's Project item with the values of the Project fields the read names",
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ title: 'Use the SDK' });
      tester.addProjectItem(issue);
      tester.setProjectFieldValue(issue, 'Status', 'In Progress');
      tester.archiveProjectItem(issue);
      return tester.github.readIssue(issue, {
        projectFields: ['Status', 'Title', 'Repository', 'Priority'],
      });
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        projectItems: [
          {
            createdAt: '2026-01-01T00:00:00Z',
            fieldValues: {
              Status: statusValue(2, 'In Progress'),
              Title: titleValue(1, 'Use the SDK'),
              Repository: repositoryValue,
              Priority: null,
            },
            fullDatabaseId: '1',
            id: 'PVTI_1',
            isArchived: true,
            project: {
              closed: false,
              id: newProject.id,
              number: 1,
              owner: newProject.owner,
              title: 'Project 1',
              url: newProject.url,
            },
            type: 'ISSUE',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
    });
  }
);

it(
  "shows an issue's Project item to every read of issues, with only the fields a read names",
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      tester.createIssue();
      tester.addProjectItem(issue);
      tester.setProjectFieldValue(issue, 'Status', 'Todo');
      const { github } = tester;
      const named = { projectFields: ['Status'] };
      const [one, many, listed, mixed, unnamed] = await Promise.all([
        github.readIssue(issue, named),
        github.readIssues([issue, 2], named),
        github.listIssues(named),
        github.readIssuesAndPullRequests({ issues: [issue] }, named),
        github.readIssue(issue),
      ]);
      return {
        one: one.ok && one.value.projectItems,
        many: many.ok && many.value.map((found) => found.issue?.projectItems),
        listed: listed.ok && listed.value.issues.map(({ projectItems }) => projectItems),
        mixed: mixed.ok && mixed.value.issues.map((found) => found.issue?.projectItems),
        unnamed: unnamed.ok && unnamed.value.projectItems,
      };
    });

    const item = expect.objectContaining({
      id: 'PVTI_1',
      fieldValues: { Status: statusValue(2, 'Todo') },
    });
    expect(observed).toEqual({
      one: [item],
      many: [[item], []],
      listed: [[item], []],
      mixed: [[item]],
      unnamed: [expect.objectContaining({ id: 'PVTI_1', fieldValues: {} })],
    });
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
])(
  'refuses a scenario that %s',
  drivenAdapterIntegrationTests,
  async (_case, scenario, rejection) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      try {
        scenario(tester);
        return null;
      } catch (error) {
        return describeRejection(error);
      }
    });

    expect(observed).toBe(rejection);
  }
);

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

it(
  'answers a Project or an owner it does not simulate as GitHub answers one it does not have',
  drivenAdapterIntegrationTests,
  async () => {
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
  }
);
