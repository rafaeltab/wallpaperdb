import { expect, it } from 'vitest';
import {
  blockedByAnswer,
  blockingIssue,
  coreFacts,
  coreHeaders,
} from './fixtures/blocked-by-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const list = 'https://api.github.com/repositories/1492350441/issues/42/dependencies/blocked_by';
const link = (page: number, relation: string) =>
  `<${list}?per_page=100&page=${page}>; rel="${relation}"`;

it(
  'reads the issues that block an issue through the REST dependencies endpoint',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        json([blockedByAnswer(blockingIssue(40)), blockedByAnswer(blockingIssue(41))], coreHeaders),
      async ({ github, requests }) => {
        const result = await github.readIssueBlockedBy(42);

        expect(result).toEqual({
          ok: true,
          value: [blockingIssue(40), blockingIssue(41)],
          ...coreFacts,
        });
        expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
          {
            method: 'GET',
            path: '/repos/octo-org/demo/issues/42/dependencies/blocked_by?per_page=100&page=1',
          },
        ]);
      }
    );
  }
);

it(
  'reads an issue that nothing blocks as an empty list',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json([], coreHeaders),
      async ({ github }) => {
        expect(await github.readIssueBlockedBy(42)).toEqual({ ok: true, value: [], ...coreFacts });
      }
    );
  }
);

it(
  'follows the pages GitHub announces and returns the blockers of them all',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json([blockedByAnswer(blockingIssue(40))], {
        ...coreHeaders,
        link: `${link(2, 'next')}, ${link(3, 'last')}`,
      }),
      json([blockedByAnswer(blockingIssue(41))], {
        ...coreHeaders,
        link: `${link(1, 'prev')}, ${link(3, 'next')}, ${link(3, 'last')}, ${link(1, 'first')}`,
      }),
      json([blockedByAnswer(blockingIssue(43))], {
        ...coreHeaders,
        link: `${link(2, 'prev')}, ${link(1, 'first')}`,
      }),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.readIssueBlockedBy(42, { pageSize: 1 });

        expect(result).toEqual({
          ok: true,
          value: [blockingIssue(40), blockingIssue(41), blockingIssue(43)],
          ...coreFacts,
        });
        expect(requests.map(({ path }) => path)).toEqual([
          '/repos/octo-org/demo/issues/42/dependencies/blocked_by?per_page=1&page=1',
          '/repos/octo-org/demo/issues/42/dependencies/blocked_by?per_page=1&page=2',
          '/repos/octo-org/demo/issues/42/dependencies/blocked_by?per_page=1&page=3',
        ]);
      }
    );
  }
);

it(
  'asks its own GitHub for the next page, whatever address the announcement names',
  drivenAdapterIntegrationTests,
  async () => {
    const elsewhere = '<https://elsewhere.example/blocked_by?per_page=100&page=2>; rel="next"';
    const pages = [
      json([blockedByAnswer(blockingIssue(40))], { ...coreHeaders, link: elsewhere }),
      json([blockedByAnswer(blockingIssue(41))], coreHeaders),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.readIssueBlockedBy(42);

        expect(result).toMatchObject({ ok: true, value: [{ number: 40 }, { number: 41 }] });
        expect(requests).toHaveLength(2);
      }
    );
  }
);

it(
  'fails as a whole, with no partial list, when a later page of blockers cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json([blockedByAnswer(blockingIssue(40))], { ...coreHeaders, link: link(2, 'next') }),
      json({ message: 'Not Found', status: '404' }, coreHeaders, 404),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github }) => {
        const result = await github.readIssueBlockedBy(42);

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'not-found', status: 404, message: 'Not Found' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'fails as an incomplete read when GitHub announces a page after one that holds nothing',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json([], { ...coreHeaders, link: link(2, 'next') }),
      async ({ github, requests }) => {
        const result = await github.readIssueBlockedBy(42);

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: 'GitHub announced a further page after one that holds nothing',
          },
          ...coreFacts,
        });
        expect(requests).toHaveLength(1);
      }
    );
  }
);

it.each([
  ['an issue GitHub does not have', 404, { kind: 'not-found', status: 404, message: 'Not Found' }],
  [
    'a GitHub that no longer serves dependencies',
    410,
    { kind: 'validation-rejected', status: 410, message: 'Gone', errors: [] },
  ],
  [
    'an issue whose dependencies cannot be listed',
    422,
    { kind: 'validation-rejected', status: 422, message: 'Validation Failed', errors: [] },
  ],
])(
  'reports %s as a classified failure',
  drivenAdapterIntegrationTests,
  async (_case, status, failure) => {
    await withGitHubStub(
      () => json({ message: failure.message, status: String(status) }, coreHeaders, status),
      async ({ github }) => {
        const result = await github.readIssueBlockedBy(42);

        expect(result).toEqual({ ok: false, failure, ...coreFacts });
      }
    );
  }
);

it(
  'fails as malformed when a blocker lacks a field of the issue object',
  drivenAdapterIntegrationTests,
  async () => {
    const { number: _number, ...unnumbered } = blockedByAnswer(blockingIssue(40));

    await withGitHubStub(
      () => json([unnumbered], coreHeaders),
      async ({ github }) => {
        const result = await github.readIssueBlockedBy(42);

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: '0.number: Required' },
        });
      }
    );
  }
);

it.each([
  ['an issue number of 0', 0, {}, 'An issue number is a positive integer, not 0.'],
  [
    'a page size above 100',
    42,
    { pageSize: 500 },
    'A page holds between 1 and 100 entries, not 500.',
  ],
])(
  'rejects %s without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_case, number, options, message) => {
    await withGitHubStub(
      () => json([], coreHeaders),
      async ({ github, requests }) => {
        await expect(github.readIssueBlockedBy(number, options)).rejects.toThrow(
          new RangeError(message)
        );
        expect(requests).toHaveLength(0);
      }
    );
  }
);
