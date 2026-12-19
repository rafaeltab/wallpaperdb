import { drivenAdapterIntegrationTests, sendTo } from '@wallpaperdb/factory-test-fixtures';
import type { Issue } from '@wallpaperdb/github-sdk';
import type { GitHubTester } from '@wallpaperdb/github-tester';
import { expect, it } from 'vitest';
import { readProjectStatus } from '../src/index.js';
import { intercepted, withSimulatedGitHub } from './fixtures/github-reads.js';
import { projectItem } from './fixtures/project-items.js';

const now = '2026-12-01T00:00:00Z';
const url = 'https://github.com/rafaeltab/wallpaperdb/issues/576';
type Item = Parameters<typeof projectItem>[1];

async function statusOf(github: GitHubTester, fields: Partial<Issue>) {
  const send = sendTo(intercepted(github.github, { issue: () => ({ fields }) }));
  return readProjectStatus(send, 576, url);
}

it.each<{ name: string; items: readonly Item[]; expected: string | null }>([
  { name: 'Planned', items: [{ status: 'Planned' }], expected: 'Planned' },
  { name: 'In Progress', items: [{ status: 'In Progress' }], expected: 'In Progress' },
  {
    name: 'the WallpaperDB item among other projects',
    items: [
      { status: 'Done', number: 3 },
      { status: 'Todo', owner: 'someone-else' },
      { status: 'Planned' },
    ],
    expected: 'Planned',
  },
  { name: 'no project item', items: [], expected: null },
  { name: 'only other projects', items: [{ status: 'Planned', number: 3 }], expected: null },
  { name: 'an unset status', items: [{ status: null }], expected: null },
  {
    name: 'duplicate WallpaperDB items',
    items: [{ status: 'Planned' }, { status: 'Planned' }],
    expected: null,
  },
])('reads $name', drivenAdapterIntegrationTests, async ({ items, expected }) => {
  await withSimulatedGitHub(now, async (github) => {
    github.createIssue({ number: 576 });
    const projectItems: Issue['projectItems'][number][] = [];
    for (const item of items) projectItems.push(await projectItem(github, item));

    expect(await statusOf(github, { projectItems })).toBe(expected);
  });
});

it.each<{ name: string; arrange: (github: GitHubTester) => void }>([
  {
    name: 'GraphQL errors',
    arrange: (github) =>
      github.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ message: 'Resource not accessible' }],
      }),
  },
  {
    name: 'a failed request',
    arrange: (github) => github.failNextRequest({ kind: 'unavailable' }),
  },
])(
  'rejects $name so admission fails closed',
  drivenAdapterIntegrationTests,
  async ({ arrange }) => {
    await withSimulatedGitHub(now, async (github) => {
      github.createIssue({ number: 576 });
      arrange(github);

      await expect(readProjectStatus(sendTo(github.github), 576, url)).rejects.toThrow();
    });
  }
);

it(
  'rejects the status of an issue that now has another address',
  drivenAdapterIntegrationTests,
  async () => {
    await withSimulatedGitHub(now, async (github) => {
      github.createIssue({ number: 576 });
      const moved = { url: 'https://github.com/other/wallpaperdb/issues/576' };

      await expect(statusOf(github, moved)).rejects.toThrow('Mismatched project issue');
    });
  }
);
