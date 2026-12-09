import { expect, it } from 'vitest';
import { readProjectStatus } from '../src/adapters/github/index.js';
import { drivenAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures';

const url = 'https://github.com/rafaeltab/wallpaperdb/issues/576';
const item = (status: string | null, number = 7, owner = 'rafaeltab') => ({
  project: { number, owner: { login: owner } },
  fieldValueByName: status === null ? null : { name: status },
});
const response = (nodes: unknown[], overrides: Record<string, unknown> = {}) => ({
  data: {
    repository: {
      issue: { number: 576, url, projectItems: { nodes, pageInfo: { hasNextPage: false } } },
    },
  },
  ...overrides,
});
const read = (value: unknown) => async () => value;

it.each([
  { name: 'Planned', nodes: [item('Planned')], expected: 'Planned' },
  { name: 'In Progress', nodes: [item('In Progress')], expected: 'In Progress' },
  {
    name: 'the WallpaperDB item among other projects',
    nodes: [item('Done', 3), item('Todo', 7, 'someone-else'), item('Planned')],
    expected: 'Planned',
  },
  { name: 'no project item', nodes: [], expected: null },
  { name: 'only other projects', nodes: [item('Planned', 3)], expected: null },
  { name: 'an unset status', nodes: [item(null)], expected: null },
  {
    name: 'duplicate WallpaperDB items',
    nodes: [item('Planned'), item('Planned')],
    expected: null,
  },
])('reads $name', drivenAdapterUnitTests, async ({ nodes, expected }) => {
  expect(await readProjectStatus(read(response(nodes)), 576, url)).toBe(expected);
});

it.each([
  { name: 'GraphQL errors', value: response([item('Planned')], { errors: [{ message: 'x' }] }) },
  {
    name: 'truncated project items',
    value: {
      data: {
        repository: {
          issue: {
            number: 576,
            url,
            projectItems: { nodes: [item('Planned')], pageInfo: { hasNextPage: true } },
          },
        },
      },
    },
  },
  {
    name: 'a mismatched issue',
    value: {
      data: {
        repository: {
          issue: {
            number: 577,
            url,
            projectItems: { nodes: [item('Planned')], pageInfo: { hasNextPage: false } },
          },
        },
      },
    },
  },
  { name: 'a malformed response', value: { data: null } },
])('rejects $name so admission fails closed', drivenAdapterUnitTests, async ({ value }) => {
  await expect(readProjectStatus(read(value), 576, url)).rejects.toThrow();
});

it('queries the issue in the WallpaperDB repository', drivenAdapterUnitTests, async () => {
  const calls: string[][] = [];
  await readProjectStatus(
    async (args) => {
      calls.push(args);
      return response([item('Planned')]);
    },
    576,
    url
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]?.slice(0, 2)).toEqual(['api', 'graphql']);
  expect(calls[0]?.join(' ')).toContain('repository(owner:"rafaeltab",name:"wallpaperdb")');
  expect(calls[0]?.join(' ')).toContain('issue(number:576)');
});
