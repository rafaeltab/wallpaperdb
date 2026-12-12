import { expect, it } from 'vitest';
import { coreFacts, coreHeaders } from './fixtures/blocked-by-response.js';
import { pullRequestAnswer, retargetedPullRequest } from './fixtures/rest-pull-request-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const documentation = 'https://docs.github.com/rest/pulls/pulls#update-a-pull-request';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

it(
  'changes the base of a pull request in one request and reports every field GitHub answers',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestAnswer(retargetedPullRequest), coreHeaders),
      async ({ github, requests }) => {
        const result = await github.changePullRequestBase(14, 'release');

        expect(result).toEqual({ ok: true, value: retargetedPullRequest, ...coreFacts });
        expect(
          requests.map(({ method, path, headers, body }) => ({
            method,
            path,
            contentType: headers['content-type'],
            body: JSON.parse(body),
          }))
        ).toEqual([
          {
            method: 'PATCH',
            path: '/repos/octo-org/demo/pulls/14',
            contentType: 'application/json',
            body: { base: 'release' },
          },
        ]);
      }
    );
  }
);

it(
  'reports a pull request without an author, a body or a head owner as GitHub answers it',
  drivenAdapterIntegrationTests,
  async () => {
    const orphaned = {
      ...retargetedPullRequest,
      body: null,
      head: { ...retargetedPullRequest.head, user: null },
      user: null,
    };

    await withGitHubStub(
      () => json(pullRequestAnswer(orphaned), coreHeaders),
      async ({ github }) => {
        const result = await github.changePullRequestBase(14, 'release');

        expect(result).toEqual({ ok: true, value: orphaned, ...coreFacts });
      }
    );
  }
);

it(
  'reports a base GitHub rejects with the errors GitHub lists',
  drivenAdapterIntegrationTests,
  async () => {
    const rejection = {
      message: 'Validation Failed',
      errors: [
        {
          message: "Proposed base branch 'gone' was not found",
          resource: 'PullRequest',
          field: 'base',
          code: 'invalid',
        },
      ],
      documentation_url: documentation,
      status: '422',
    };

    await withGitHubStub(
      () => json(rejection, coreHeaders, 422),
      async ({ github }) => {
        const result = await github.changePullRequestBase(14, 'gone');

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'validation-rejected',
            status: 422,
            message: 'Validation Failed',
            errors: [
              {
                resource: 'PullRequest',
                field: 'base',
                code: 'invalid',
                message: "Proposed base branch 'gone' was not found",
                value: null,
              },
            ],
          },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'reports a pull request GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        json(
          { message: 'Not Found', documentation_url: documentation, status: '404' },
          coreHeaders,
          404
        ),
      async ({ github }) => {
        expect(await github.changePullRequestBase(999, 'release')).toEqual({
          ok: false,
          failure: { kind: 'not-found', status: 404, message: 'Not Found' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'fails as malformed when the answer lacks a field of the pull request object',
  drivenAdapterIntegrationTests,
  async () => {
    const { base: _base, ...baseless } = pullRequestAnswer(retargetedPullRequest);

    await withGitHubStub(
      () => json(baseless, coreHeaders),
      async ({ github }) => {
        const result = await github.changePullRequestBase(14, 'release');

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'base: Required' },
        });
      }
    );
  }
);

it.each([
  [
    'a pull request number that is not positive',
    0,
    'release',
    'A pull request number is a positive integer, not 0.',
  ],
  [
    'a pull request number that is not whole',
    1.5,
    'release',
    'A pull request number is a positive integer, not 1.5.',
  ],
  ['an empty base', 14, '', 'A base is not empty.'],
])(
  'refuses %s without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_case, number, base, message) => {
    await withGitHubStub(
      () => 'drop',
      async ({ github, requests }) => {
        const rejection = await github.changePullRequestBase(number, base).catch(describeRejection);

        expect(rejection).toBe(`RangeError: ${message}`);
        expect(requests).toEqual([]);
      }
    );
  }
);
