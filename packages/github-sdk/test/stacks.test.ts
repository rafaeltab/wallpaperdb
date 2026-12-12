import { expect, it } from 'vitest';
import type { GitHub } from '../src/index.js';
import { coreFacts, coreHeaders } from './fixtures/blocked-by-response.js';
import { listedStack, writtenStack } from './fixtures/stack-responses.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const documentation = 'https://docs.github.com/rest/pulls/stacks#create-a-pull-request-stack';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const sent = (requests: readonly { method: string; path: string; body: string }[]) =>
  requests.map(({ method, path, body }) => ({
    method,
    path,
    body: body === '' ? null : JSON.parse(body),
  }));

it(
  'reads the stack a pull request belongs to with every field of GitHub’s list of stacks',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json([listedStack(15)], coreHeaders),
      async ({ github, requests }) => {
        const result = await github.readPullRequestStacks(12);

        expect(result).toEqual({ ok: true, value: [listedStack(15)], ...coreFacts });
        expect(sent(requests)).toEqual([
          {
            method: 'GET',
            path: '/repos/octo-org/demo/stacks?pull_request=12&per_page=100&page=1',
            body: null,
          },
        ]);
      }
    );
  }
);

it(
  'reads a pull request that is in no stack as belonging to none',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json([], coreHeaders),
      async ({ github }) => {
        expect(await github.readPullRequestStacks(12)).toEqual({
          ok: true,
          value: [],
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'reads every page of the stacks GitHub holds a pull request in, from the configured base URL',
  drivenAdapterIntegrationTests,
  async () => {
    const elsewhere =
      'https://api.github.com/repositories/1492350441/stacks?pull_request=12&per_page=1';
    const pages = [
      json([listedStack(21)], {
        ...coreHeaders,
        link: `<${elsewhere}&page=2>; rel="next", <${elsewhere}&page=2>; rel="last"`,
      }),
      json([listedStack(20)], {
        ...coreHeaders,
        link: `<${elsewhere}&page=1>; rel="prev", <${elsewhere}&page=1>; rel="first"`,
      }),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.readPullRequestStacks(12, { pageSize: 1 });

        expect(result).toEqual({
          ok: true,
          value: [listedStack(21), listedStack(20)],
          ...coreFacts,
        });
        expect(requests.map(({ path }) => path)).toEqual([
          '/repos/octo-org/demo/stacks?pull_request=12&per_page=1&page=1',
          '/repos/octo-org/demo/stacks?pull_request=12&per_page=1&page=2',
        ]);
      }
    );
  }
);

it(
  'fails the whole read when a page of the stacks cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json([listedStack(21)], { ...coreHeaders, link: '<https://api.github.com/x>; rel="next"' }),
      json({ message: 'Server Error' }, {}, 500),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github }) => {
        const result = await github.readPullRequestStacks(12, { pageSize: 1 });

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'server-error', status: 500, message: 'Server Error' },
        });
      }
    );
  }
);

it(
  'fails as malformed when a stack lacks a field of the stack object',
  drivenAdapterIntegrationTests,
  async () => {
    const { pull_requests: _pullRequests, ...memberless } = listedStack(15);

    await withGitHubStub(
      () => json([memberless], coreHeaders),
      async ({ github }) => {
        const result = await github.readPullRequestStacks(12);

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: '0.pull_requests: Required' },
        });
      }
    );
  }
);

it(
  'creates a stack from pull requests in one request and reports every field GitHub answers',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(writtenStack, coreHeaders, 201),
      async ({ github, requests }) => {
        const result = await github.createStack([11, 12]);

        expect(result).toEqual({ ok: true, value: writtenStack, ...coreFacts });
        expect(sent(requests)).toEqual([
          {
            method: 'POST',
            path: '/repos/octo-org/demo/stacks',
            body: { pull_requests: [11, 12] },
          },
        ]);
      }
    );
  }
);

it(
  'adds pull requests to a stack in one request and reports the stack GitHub answers',
  drivenAdapterIntegrationTests,
  async () => {
    const [bottom, second] = writtenStack.pull_requests;
    const extended = {
      ...writtenStack,
      pull_requests: [bottom, second, { ...second, number: 13, user: null }],
    };

    await withGitHubStub(
      () => json(extended, coreHeaders),
      async ({ github, requests }) => {
        const result = await github.addPullRequestsToStack(15, [13]);

        expect(result).toEqual({ ok: true, value: extended, ...coreFacts });
        expect(sent(requests)).toEqual([
          {
            method: 'POST',
            path: '/repos/octo-org/demo/stacks/15/add',
            body: { pull_requests: [13] },
          },
        ]);
      }
    );
  }
);

it.each([
  [
    'pull requests that are already stacked',
    422,
    { message: 'Pull requests #11, #12 are already part of a stack' },
    [],
  ],
  [
    'a pull request GitHub does not have',
    422,
    {
      message: 'Validation Failed',
      errors: [{ value: [999999], resource: 'Stack', field: 'pull_requests', code: 'missing' }],
    },
    [
      {
        resource: 'Stack',
        field: 'pull_requests',
        code: 'missing',
        message: null,
        value: [999999],
      },
    ],
  ],
  [
    'a stack another request is changing',
    409,
    { message: 'Stack is currently being modified' },
    [],
  ],
])(
  'reports a write of %s as rejected, with what GitHub says of it',
  drivenAdapterIntegrationTests,
  async (_case, status, body, errors) => {
    await withGitHubStub(
      () =>
        json(
          { ...body, documentation_url: documentation, status: String(status) },
          coreHeaders,
          status
        ),
      async ({ github }) => {
        const failure = { kind: 'validation-rejected', status, message: body.message, errors };

        expect(await github.createStack([11, 12])).toEqual({ ok: false, failure, ...coreFacts });
        expect(await github.addPullRequestsToStack(15, [13])).toEqual({
          ok: false,
          failure,
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'reports an addition to a stack GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ message: 'Not Found', status: '404' }, coreHeaders, 404),
      async ({ github }) => {
        expect(await github.addPullRequestsToStack(999, [13])).toEqual({
          ok: false,
          failure: { kind: 'not-found', status: 404, message: 'Not Found' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'fails as malformed when the stack a write answers with lacks a field',
  drivenAdapterIntegrationTests,
  async () => {
    const { number: _number, ...unnumbered } = writtenStack;

    await withGitHubStub(
      () => json(unnumbered, coreHeaders, 201),
      async ({ github }) => {
        expect(await github.createStack([11, 12])).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'number: Required' },
        });
      }
    );
  }
);

it.each<[string, (github: GitHub) => Promise<unknown>, string]>([
  [
    'the stacks of a pull request number that is not positive',
    (github) => github.readPullRequestStacks(0),
    'A pull request number is a positive integer, not 0.',
  ],
  [
    'stacks read in pages of more than a hundred',
    (github) => github.readPullRequestStacks(12, { pageSize: 101 }),
    'A page holds between 1 and 100 entries, not 101.',
  ],
  [
    'a stack of a pull request number that is not whole',
    (github) => github.createStack([11, 1.5]),
    'A pull request number is a positive integer, not 1.5.',
  ],
  [
    'an addition to a stack number that is not positive',
    (github) => github.addPullRequestsToStack(0, [13]),
    'A stack number is a positive integer, not 0.',
  ],
  [
    'an addition of a pull request number that is not positive',
    (github) => github.addPullRequestsToStack(15, [-1]),
    'A pull request number is a positive integer, not -1.',
  ],
])(
  'refuses %s without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_case, call, message) => {
    await withGitHubStub(
      () => 'drop',
      async ({ github, requests }) => {
        const rejection = await call(github).catch(describeRejection);

        expect(rejection).toBe(`RangeError: ${message}`);
        expect(requests).toEqual([]);
      }
    );
  }
);
