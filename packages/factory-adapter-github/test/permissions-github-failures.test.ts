import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterUnitTests, simulatedGitHub } from '@wallpaperdb/factory-test-fixtures';
import type { GitHubFailure, GitHubResult } from '@wallpaperdb/github-sdk';
import { sdkDriver } from '@wallpaperdb/github-tester';
import { githubPermissionObservations } from '../src/index.js';

type Quota = GitHubResult<never>['quota'];

const noQuotaFacts: Quota = {
  resource: null,
  limit: null,
  remaining: null,
  used: null,
  resetAt: null,
  retryAfterSeconds: null,
  graphqlCost: null,
};

const graphqlError = (type: string) => ({
  kind: 'graphql-errors' as const,
  errors: [{ type, message: 'Refused', path: null, locations: null, extensions: null }],
});

const rows: {
  name: string;
  failure: GitHubFailure | 'rejected';
  quota?: Partial<Quota>;
  state: 'missing' | 'unverified';
}[] = [
  {
    name: 'leaves a request that timed out unverified',
    failure: { kind: 'timeout' },
    state: 'unverified',
  },
  {
    name: 'leaves a cancelled request unverified',
    failure: { kind: 'cancelled' },
    state: 'unverified',
  },
  {
    name: 'leaves an unreachable GitHub unverified',
    failure: { kind: 'unavailable', message: 'Unreachable' },
    state: 'unverified',
  },
  {
    name: 'leaves a request the owner rejected unverified',
    failure: 'rejected',
    state: 'unverified',
  },
  {
    name: 'leaves a secondary rate limit unverified',
    failure: { kind: 'secondary-rate-limit', status: 403, message: 'Limited' },
    state: 'unverified',
  },
  {
    name: 'leaves an exhausted primary quota unverified',
    failure: { kind: 'primary-quota-exhausted', status: 403, message: 'Exhausted' },
    quota: { remaining: 0 },
    state: 'unverified',
  },
  {
    name: 'reports missing access for a rejected login',
    failure: { kind: 'authentication', status: 401, message: 'Rejected' },
    state: 'missing',
  },
  {
    name: 'leaves a rejected login with a retry time unverified',
    failure: { kind: 'authentication', status: 401, message: 'Rejected' },
    quota: { retryAfterSeconds: 0 },
    state: 'unverified',
  },
  {
    name: 'leaves a rejected login with exhausted quota unverified',
    failure: { kind: 'authentication', status: 401, message: 'Rejected' },
    quota: { remaining: 0 },
    state: 'unverified',
  },
  {
    name: 'reports missing access for a rejected login with quota left',
    failure: { kind: 'authentication', status: 401, message: 'Rejected' },
    quota: { remaining: 1 },
    state: 'missing',
  },
  {
    name: 'reports missing access for a permission refusal',
    failure: { kind: 'permission', status: 403, message: 'Refused' },
    state: 'missing',
  },
  {
    name: 'reports missing access for a GraphQL FORBIDDEN error',
    failure: graphqlError('FORBIDDEN'),
    state: 'missing',
  },
  {
    name: 'reports missing access for a GraphQL INSUFFICIENT_SCOPES error',
    failure: graphqlError('INSUFFICIENT_SCOPES'),
    state: 'missing',
  },
  {
    name: 'leaves a GraphQL NOT_FOUND error unverified',
    failure: graphqlError('NOT_FOUND'),
    state: 'unverified',
  },
  {
    name: 'leaves a missing target unverified',
    failure: { kind: 'not-found', status: 404, message: 'Missing' },
    state: 'unverified',
  },
  {
    name: 'leaves a server error unverified',
    failure: { kind: 'server-error', status: 502, message: 'Failed' },
    state: 'unverified',
  },
  {
    name: 'leaves a rejected request unverified',
    failure: { kind: 'validation-rejected', status: 422, message: 'Invalid', errors: [] },
    state: 'unverified',
  },
  {
    name: 'leaves an answer it cannot read unverified',
    failure: { kind: 'malformed-response', message: 'Unreadable' },
    state: 'unverified',
  },
  {
    name: 'leaves an incomplete answer unverified',
    failure: { kind: 'incomplete-read', message: 'Incomplete' },
    state: 'unverified',
  },
];

it.each(rows)('$name', drivenAdapterUnitTests, async ({ failure, quota, state }) => {
  const github = await simulatedGitHub({ driver: sdkDriver() });
  try {
    const permissions = await Effect.runPromise(
      githubPermissionObservations(async (name, call, signal) => {
        if (name !== 'listWorkflowRuns') return call(github.github[name], { signal });
        if (failure === 'rejected') throw new Error('GitHub request queue is full');
        return { ok: false, failure, quota: { ...noQuotaFacts, ...quota }, scopes: null };
      })
    );

    expect(permissions).toEqual({
      'actions-read': state,
      'issues-read': 'granted',
      'issues-write': 'granted',
      'pull-requests-read': 'granted',
      'pull-requests-write': 'granted',
      'project-read': 'granted',
      'project-write': 'granted',
    });
  } finally {
    await github.stop();
  }
});
