import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubPermissionObservations } from '../src/adapters/github/index.js';
import { drivenAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures';

const successfulResponses = {
  issues: [],
  pulls: [],
  repository: { private: false, permissions: { push: true } },
  project: { data: { user: { projectV2: { viewerCanUpdate: true, items: { totalCount: 0 } } } } },
};

it.each([
  {
    name: 'leaves a failed process unverified despite a denial',
    cause: { failure: 'exit', responses: [{ status: 401 }] },
    state: 'unverified',
  },
  {
    name: 'leaves a rate-limited request with no response unverified despite an auth diagnostic',
    cause: { rateLimited: true, diagnostics: ['authentication'] },
    state: 'unverified',
  },
  {
    name: 'reports missing access for an auth diagnostic without an HTTP response',
    cause: { diagnostics: ['authentication'] },
    state: 'missing',
  },
  {
    name: 'leaves HTTP 429 unverified despite a permission diagnostic',
    cause: { responses: [{ status: 429 }], diagnostics: ['permissions'] },
    state: 'unverified',
  },
  {
    name: 'leaves an auth response with Retry-After unverified',
    cause: { responses: [{ status: 401, retryAfter: '0' }] },
    state: 'unverified',
  },
  {
    name: 'leaves an auth response with exhausted quota unverified',
    cause: { responses: [{ status: 401, remaining: 0 }] },
    state: 'unverified',
  },
  {
    name: 'reports missing access for a final auth response with no quota evidence',
    cause: { responses: [{ status: 429 }, { status: 401, retryAfter: '', remaining: 1 }] },
    state: 'missing',
  },
  {
    name: 'leaves a final 404 unverified despite an earlier auth response',
    cause: { responses: [{ status: 401 }, { status: 404 }] },
    state: 'unverified',
  },
  {
    name: 'reports missing access when a 404 carries a permission diagnostic',
    cause: { responses: [{ status: 404 }], diagnostics: ['permissions'] },
    state: 'missing',
  },
  {
    name: 'leaves a bare HTTP 403 unverified without a permission diagnostic',
    cause: { responses: [{ status: 403 }] },
    state: 'unverified',
  },
  {
    name: 'leaves a malformed provider failure unverified despite an auth response',
    cause: { responses: [{ status: 401 }], diagnostics: 'authentication' },
    state: 'unverified',
  },
])('$name', drivenAdapterUnitTests, async ({ cause, state }) => {
  const permissions = await Effect.runPromise(
    githubPermissionObservations(async (probe) => {
      if (probe === 'actions') {
        throw new Error('GitHub startup probe failed', {
          cause: { rateLimited: false, diagnostics: [], responses: [], ...cause },
        });
      }
      return { value: successfulResponses[probe] };
    })
  );
  expect(permissions['actions-read']).toBe(state);
});
