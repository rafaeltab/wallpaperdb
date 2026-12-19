import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import {
  newIssueItem,
  newProject,
  repositoryValue,
  statusValue,
  titleValue,
} from './fixtures/new-project.js';
import { graphqlFacts, numbersOf } from './helpers/projects.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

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
