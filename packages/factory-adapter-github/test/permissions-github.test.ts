import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests, simulatedGitHub } from '@wallpaperdb/factory-test-fixtures';
import { sdkDriver, type GitHubTester } from '@wallpaperdb/github-tester';
import { githubPermissionObservations, githubRequests } from '../src/index.js';

async function observePermissions(
  arrange: (github: GitHubTester) => void,
  login?: 'logged-out' | 'unavailable'
) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-permissions-'));
  const github = await simulatedGitHub({ driver: sdkDriver() });
  const lifetime = new AbortController();
  const requests = githubRequests({
    project: directory,
    directory,
    signal: lifetime.signal,
    github: login ?? github.github,
  });
  try {
    arrange(github);
    const permissions = await Effect.runPromise(githubPermissionObservations(requests.startupRead));
    return { permissions, requests: github.requests() };
  } finally {
    lifetime.abort();
    await requests.drain();
    await rm(directory, { recursive: true, force: true });
    await github.stop();
  }
}

const everyPermission = (state: 'granted' | 'missing' | 'unverified') => ({
  'actions-read': state,
  'issues-read': state,
  'issues-write': state,
  'pull-requests-read': state,
  'pull-requests-write': state,
  'project-read': state,
  'project-write': state,
});

it(
  'grants every permission from one quota discovery and five single-point reads',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions, requests } = await observePermissions(() => undefined);

    expect(permissions).toEqual(everyPermission('granted'));
    expect(requests[0]).toMatchObject({ operation: 'readRateLimit', cost: 0 });
    expect(
      requests
        .slice(1)
        .map(({ operation, resource, cost, failure }) => ({ operation, resource, cost, failure }))
        .sort((left, right) => left.operation.localeCompare(right.operation))
    ).toEqual([
      { operation: 'checkIssueAccess', resource: 'graphql', cost: 1, failure: null },
      { operation: 'checkProjectAccess', resource: 'graphql', cost: 1, failure: null },
      { operation: 'checkPullRequestAccess', resource: 'graphql', cost: 1, failure: null },
      { operation: 'listWorkflowRuns', resource: 'core', cost: 1, failure: null },
      { operation: 'readRepository', resource: 'graphql', cost: 1, failure: null },
    ]);
  }
);

it(
  'reports denied reads, a scoped token and a read-only Project as missing permissions',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions } = await observePermissions((github) => {
      github.failNextRequest(
        { kind: 'http-status', status: 403 },
        { operation: 'checkPullRequestAccess' }
      );
      github.failNextRequest(
        { kind: 'http-status', status: 403 },
        { operation: 'listWorkflowRuns' }
      );
      github.setTokenScopes(['public_repo', 'read:project']);
      github.updateProject({ viewerCanUpdate: false });
    });

    expect(permissions).toEqual({
      'actions-read': 'missing',
      'issues-read': 'granted',
      'issues-write': 'granted',
      'pull-requests-read': 'missing',
      'pull-requests-write': 'missing',
      'project-read': 'granted',
      'project-write': 'missing',
    });
  }
);

it(
  'leaves every permission unverified when GitHub gives no evidence either way',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions } = await observePermissions((github) => {
      github.failNextRequest(
        { kind: 'secondary-rate-limit', retryAfterSeconds: 0 },
        { operation: 'checkPullRequestAccess' }
      );
      github.failNextRequest(
        { kind: 'http-status', status: 404 },
        { operation: 'checkIssueAccess' }
      );
      github.failNextRequest({ kind: 'unavailable' }, { operation: 'listWorkflowRuns' });
      github.failNextRequest(
        {
          kind: 'graphql-errors',
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a ProjectV2.' }],
        },
        { operation: 'checkProjectAccess' }
      );
      github.setTokenScopes(null);
    });

    expect(permissions).toEqual(everyPermission('unverified'));
  }
);

it.each([
  {
    name: 'a read-only role cannot write to the repository',
    arrange: (github: GitHubTester) => github.updateRepository({ viewerPermission: 'READ' }),
    repositoryWrite: 'missing',
    projectWrite: 'granted',
  },
  {
    name: 'a triage role cannot write to the repository',
    arrange: (github: GitHubTester) => github.updateRepository({ viewerPermission: 'TRIAGE' }),
    repositoryWrite: 'missing',
    projectWrite: 'granted',
  },
  {
    name: 'a write role writes to the repository',
    arrange: (github: GitHubTester) => github.updateRepository({ viewerPermission: 'WRITE' }),
    repositoryWrite: 'granted',
    projectWrite: 'granted',
  },
  {
    name: 'the public repository scope does not reach a private repository',
    arrange: (github: GitHubTester) => {
      github.updateRepository({ visibility: 'PRIVATE' });
      github.setTokenScopes(['public_repo', 'project']);
    },
    repositoryWrite: 'missing',
    projectWrite: 'granted',
  },
  {
    name: 'the repository scope reaches a private repository',
    arrange: (github: GitHubTester) => {
      github.updateRepository({ visibility: 'PRIVATE' });
      github.setTokenScopes(['repo']);
    },
    repositoryWrite: 'granted',
    projectWrite: 'missing',
  },
  {
    name: 'a token that reports no scopes leaves repository writes unverified',
    arrange: (github: GitHubTester) => github.setTokenScopes(null),
    repositoryWrite: 'unverified',
    projectWrite: 'granted',
  },
  {
    name: 'a token that reports an empty scope list leaves repository writes unverified',
    arrange: (github: GitHubTester) => github.setTokenScopes([]),
    repositoryWrite: 'unverified',
    projectWrite: 'granted',
  },
])('$name', drivenAdapterIntegrationTests, async ({ arrange, repositoryWrite, projectWrite }) => {
  const { permissions } = await observePermissions(arrange);

  expect(permissions).toEqual({
    ...everyPermission('granted'),
    'issues-write': repositoryWrite,
    'pull-requests-write': repositoryWrite,
    'project-write': projectWrite,
  });
});

it(
  'reports every permission missing without a login and asks GitHub nothing',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions, requests } = await observePermissions(() => undefined, 'logged-out');

    expect(permissions).toEqual(everyPermission('missing'));
    expect(requests).toEqual([]);
  }
);

it(
  'leaves every permission unverified when the login could not be read and asks GitHub nothing',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions, requests } = await observePermissions(() => undefined, 'unavailable');

    expect(permissions).toEqual(everyPermission('unverified'));
    expect(requests).toEqual([]);
  }
);

it(
  'keeps repository permissions granted for a login without Project scope',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions } = await observePermissions((github) => {
      github.setTokenScopes(['gist', 'read:org', 'repo']);
      github.failNextRequest(
        {
          kind: 'graphql-errors',
          errors: [{ type: 'INSUFFICIENT_SCOPES', message: 'The read:project scope is missing.' }],
        },
        { operation: 'checkProjectAccess' }
      );
    });

    expect(permissions).toEqual({
      ...everyPermission('granted'),
      'project-read': 'missing',
      'project-write': 'missing',
    });
  }
);

it(
  'reports every permission missing when GitHub rejects the login at quota discovery',
  drivenAdapterIntegrationTests,
  async () => {
    const { permissions, requests } = await observePermissions((github) =>
      github.failNextRequest(
        { kind: 'http-status', status: 401 },
        { operation: 'readRateLimit', times: Infinity }
      )
    );

    expect(permissions).toEqual(everyPermission('missing'));
    expect(new Set(requests.map(({ operation }) => operation))).toEqual(new Set(['readRateLimit']));
  }
);
