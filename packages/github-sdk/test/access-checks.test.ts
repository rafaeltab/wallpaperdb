import { expect, it } from 'vitest';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, type StubbedRequest, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const sent = (request: StubbedRequest) => JSON.parse(request.body);
const cost = { rateLimit: { cost: 1 } };
const listed = { nodes: [{ number: 12 }] };
const updatable = { items: { totalCount: 3 }, viewerCanUpdate: true };
const repository = { owner: 'octo-org', name: 'demo' };
const project = { owner: 'octo-org', number: 7 };

const checks = [
  {
    check: 'checkIssueAccess',
    data: { repository: { issues: listed } },
    value: { readable: true },
    variables: repository,
    selects: 'issues(first: 1) { nodes { number } }',
  },
  {
    check: 'checkPullRequestAccess',
    data: { repository: { pullRequests: listed } },
    value: { readable: true },
    variables: repository,
    selects: 'pullRequests(first: 1) { nodes { number } }',
  },
  {
    check: 'checkProjectAccess',
    data: { repositoryOwner: { projectV2: updatable } },
    value: { readable: true, viewerCanUpdate: true },
    variables: project,
    selects: 'projectV2(number: $number) { items { totalCount } viewerCanUpdate }',
  },
] as const;

it.each(checks)(
  '$check selects nothing beyond what the answer needs',
  drivenAdapterIntegrationTests,
  async ({ check, data, value, variables, selects }) => {
    await withGitHubStub(
      () => json({ data: { ...data, ...cost } }, graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github[check]();

        expect(result).toMatchObject({ ok: true, value, quota: { graphqlCost: 1 } });
        expect(requests).toHaveLength(1);
        const { query, variables: named } = sent(requests[0]);
        expect(named).toEqual(variables);
        expect(query.replace(/\s+/g, ' ')).toContain(selects);
      }
    );
  }
);

it.each([
  { check: 'checkIssueAccess', data: { repository: { issues: { nodes: [] } } } },
  { check: 'checkPullRequestAccess', data: { repository: { pullRequests: { nodes: [] } } } },
] as const)(
  '$check reports access to a repository that holds none',
  drivenAdapterIntegrationTests,
  async ({ check, data }) => {
    await withGitHubStub(
      () => json({ data: { ...data, ...cost } }, graphqlHeaders),
      async ({ github }) => {
        expect(await github[check]()).toMatchObject({ ok: true, value: { readable: true } });
      }
    );
  }
);

it.each(checks)(
  '$check reports a refused field as a failure',
  drivenAdapterIntegrationTests,
  async ({ check }) => {
    const error = { type: 'INSUFFICIENT_SCOPES', message: 'A scope is missing.' };
    await withGitHubStub(
      () => json({ errors: [error] }, graphqlHeaders),
      async ({ github }) => {
        expect(await github[check]()).toMatchObject({
          ok: false,
          failure: { kind: 'graphql-errors', errors: [error] },
        });
      }
    );
  }
);

it(
  'reports a Project owner GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ data: { repositoryOwner: null, ...cost } }, graphqlHeaders),
      async ({ github }) => {
        expect(await github.checkProjectAccess()).toMatchObject({
          ok: false,
          failure: { kind: 'not-found', status: 200 },
        });
      }
    );
  }
);
