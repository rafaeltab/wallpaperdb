import { expect, it } from 'vitest';
import { coreFacts, coreHeaders } from './fixtures/blocked-by-response.js';
import {
  branchRefAnswer,
  changedFiles,
  divergedComparison,
  featureBranch,
} from './fixtures/commit-responses.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const graphqlFacts = {
  quota: {
    resource: 'graphql',
    limit: 5000,
    remaining: 4962,
    used: 38,
    resetAt: '2026-01-01T00:30:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: 1,
  },
  scopes: ['gist', 'project', 'read:org', 'repo', 'workflow'],
};

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const refResponse = (ref: unknown) => ({ data: { repository: { ref }, rateLimit: { cost: 1 } } });

it(
  'compares two commits with every field of GitHub’s comparison in one request',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(divergedComparison, coreHeaders),
      async ({ github, requests }) => {
        const result = await github.compareCommits('main', 'feature/sdk');

        expect(result).toEqual({ ok: true, value: divergedComparison, ...coreFacts });
        expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
          { method: 'GET', path: '/repos/octo-org/demo/compare/main...feature%2Fsdk' },
        ]);
      }
    );
  }
);

it(
  'reports a comparison with a commit GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ message: 'Not Found', status: '404' }, coreHeaders, 404),
      async ({ github }) => {
        expect(await github.compareCommits('main', 'gone')).toEqual({
          ok: false,
          failure: { kind: 'not-found', status: 404, message: 'Not Found' },
          ...coreFacts,
        });
      }
    );
  }
);

it(
  'fails a comparison as incomplete when GitHub leaves out commits or may leave out files',
  drivenAdapterIntegrationTests,
  async () => {
    const answers = [
      json({ ...divergedComparison, total_commits: 251 }, coreHeaders),
      json({ ...divergedComparison, files: changedFiles(300) }, coreHeaders),
      json({ ...divergedComparison, files: changedFiles(299) }, coreHeaders),
    ];

    await withGitHubStub(
      () => answers.shift() ?? 'drop',
      async ({ github }) => {
        const results = [
          await github.compareCommits('main', 'feature/sdk'),
          await github.compareCommits('main', 'feature/sdk'),
          await github.compareCommits('main', 'feature/sdk'),
        ];

        expect(results.map((result) => (result.ok ? 'complete' : result.failure))).toEqual([
          {
            kind: 'incomplete-read',
            message: 'commits: GitHub holds more commits than it returned',
          },
          {
            kind: 'incomplete-read',
            message: 'files: GitHub may hold more changed files than it returned',
          },
          'complete',
        ]);
      }
    );
  }
);

it(
  'reports a comparison with an unknown status as malformed',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ ...divergedComparison, status: 'sideways' }, coreHeaders),
      async ({ github }) => {
        const result = await github.compareCommits('main', 'feature/sdk');

        expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
      }
    );
  }
);

it(
  'reads a branch ref with every field of the commit it points at',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(refResponse(branchRefAnswer()), graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.readBranchRef('feature/sdk');

        expect(result).toEqual({ ok: true, value: featureBranch, ...graphqlFacts });
        expect(JSON.parse(requests[0].body)).toMatchObject({
          variables: { owner: 'octo-org', name: 'demo', qualifiedName: 'refs/heads/feature/sdk' },
        });
      }
    );
  }
);

it(
  'reports a branch the repository does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(refResponse(null), graphqlHeaders),
      async ({ github }) => {
        expect(await github.readBranchRef('gone')).toEqual({
          ok: false,
          failure: {
            kind: 'not-found',
            status: 200,
            message: 'The repository has no branch gone.',
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'fails a branch ref read as incomplete when its commit has more parents than GitHub returned',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(refResponse(branchRefAnswer(true)), graphqlHeaders),
      async ({ github }) => {
        expect(await github.readBranchRef('feature/sdk')).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: 'repository.ref.target.parents: GitHub holds more entries than it returned',
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'rejects an empty branch name or commit before calling GitHub',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => 'drop',
      async ({ github, requests }) => {
        const rejections = await Promise.all(
          [
            () => github.compareCommits('', 'feature/sdk'),
            () => github.compareCommits('main', ''),
            () => github.readBranchRef(''),
          ].map((call) => call().then(String, describeRejection))
        );

        expect(rejections).toEqual([
          'RangeError: A base is not empty.',
          'RangeError: A head is not empty.',
          'RangeError: A branch name is not empty.',
        ]);
        expect(requests).toEqual([]);
      }
    );
  }
);
