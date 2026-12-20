import { describe, expect, it } from 'vitest';
import { graphqlHeaders } from '../fixtures/repository-response.js';
import { json, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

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

function answer(nodes: Readonly<Record<string, unknown>>, errors?: readonly unknown[]) {
  return { data: { ...nodes, rateLimit: { cost: 1 } }, ...(errors ? { errors } : {}) };
}

const missingNode = (alias: string, id: string) => ({
  type: 'NOT_FOUND',
  path: [alias],
  locations: [{ line: 2, column: 3 }],
  message: `Could not resolve to a node with the global id of '${id}'`,
});

const missingPullRequest = (alias: string, number: number) => ({
  type: 'NOT_FOUND',
  path: [alias, 'isRequired'],
  locations: [{ line: 5, column: 7 }],
  message: `Could not resolve to a pull request with the number of '${number}'`,
});

describe('check requirements', drivenAdapterIntegrationTests, () => {
  it('reads whether each check run and status context is required of its pull request in one request', async () => {
    await withGitHubStub(
      () =>
        json(
          answer({
            check0: { __typename: 'CheckRun', isRequired: true },
            check1: { __typename: 'StatusContext', isRequired: false },
            check2: { __typename: 'CheckRun', isRequired: false },
          }),
          graphqlHeaders
        ),
      async ({ github, requests }) => {
        const result = await github.readCheckRequirements([
          { id: 'CR_kwDOA1', pullRequest: 45 },
          { id: 'SC_kwDOA1', pullRequest: 45 },
          { id: 'CR_kwDOA1', pullRequest: 46 },
        ]);

        expect(result).toEqual({
          ok: true,
          value: [
            { id: 'CR_kwDOA1', pullRequest: 45, isRequired: true },
            { id: 'SC_kwDOA1', pullRequest: 45, isRequired: false },
            { id: 'CR_kwDOA1', pullRequest: 46, isRequired: false },
          ],
          ...graphqlFacts,
        });
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ method: 'POST', path: '/graphql' });
        expect(JSON.parse(requests[0].body)).toEqual({
          query: expect.stringMatching(/^query ReadCheckRequirements\(/),
          variables: {
            check0: 'CR_kwDOA1',
            number0: 45,
            check1: 'SC_kwDOA1',
            number1: 45,
            check2: 'CR_kwDOA1',
            number2: 46,
          },
        });
      }
    );
  });

  it('reports no requirement for a check or a pull request GitHub does not have, without hiding the others', async () => {
    await withGitHubStub(
      () =>
        json(
          answer(
            {
              check0: null,
              check1: { __typename: 'StatusContext', isRequired: true },
              check2: null,
              check3: { __typename: 'PullRequest' },
            },
            [missingNode('check0', 'CR_gone'), missingPullRequest('check2', 999)]
          ),
          graphqlHeaders
        ),
      async ({ github }) => {
        const result = await github.readCheckRequirements([
          { id: 'CR_gone', pullRequest: 45 },
          { id: 'SC_kwDOA1', pullRequest: 45 },
          { id: 'SC_kwDOA1', pullRequest: 999 },
          { id: 'PR_kwDOA9', pullRequest: 45 },
        ]);

        expect(result).toEqual({
          ok: true,
          value: [
            { id: 'CR_gone', pullRequest: 45, isRequired: null },
            { id: 'SC_kwDOA1', pullRequest: 45, isRequired: true },
            { id: 'SC_kwDOA1', pullRequest: 999, isRequired: null },
            { id: 'PR_kwDOA9', pullRequest: 45, isRequired: null },
          ],
          ...graphqlFacts,
        });
      }
    );
  });

  it.each([
    [
      'GitHub reports an error other than a missing check or pull request',
      answer({ check0: null }, [
        { type: 'FORBIDDEN', path: ['check0'], message: 'Not accessible' },
      ]),
      'graphql-errors',
    ],
    [
      'GitHub reports something missing that is not a check of the read',
      answer({ check0: null }, [{ type: 'NOT_FOUND', path: ['viewer'], message: 'Gone' }]),
      'graphql-errors',
    ],
    ['GitHub leaves an asked check out', answer({}), 'malformed-response'],
    [
      'a requirement is not a boolean',
      answer({ check0: { __typename: 'CheckRun', isRequired: 'yes' } }),
      'malformed-response',
    ],
  ])('fails a read of check requirements as a whole when %s', async (_reason, answered, kind) => {
    await withGitHubStub(
      () => json(answered, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readCheckRequirements([{ id: 'CR_kwDOA1', pullRequest: 45 }]);

        expect(result).toMatchObject({ ok: false, failure: { kind } });
        expect(result).not.toHaveProperty('value');
      }
    );
  });

  it.each([
    ['no check', [], 'Reading check requirements needs at least one check.'],
    ['a check without an id', [{ id: '', pullRequest: 45 }], 'A check id is not empty.'],
    [
      'an invalid pull request number',
      [{ id: 'CR_kwDOA1', pullRequest: 0 }],
      'A pull request number is a positive integer, not 0.',
    ],
  ])(
    'rejects a read of check requirements given %s, without calling GitHub',
    async (_given, checks, message) => {
      await withGitHubStub(
        () => json(answer({}), graphqlHeaders),
        async ({ github, requests }) => {
          const rejection = await github.readCheckRequirements(checks).catch(describeRejection);

          expect(rejection).toBe(`RangeError: ${message}`);
          expect(requests).toHaveLength(0);
        }
      );
    }
  );
});
