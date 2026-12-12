import { expect, it } from 'vitest';
import {
  httpDriver,
  type OperationName,
  runThroughEveryDriver,
  type ScriptedFailure,
  sdkDriver,
  startGitHubTester,
  UnsupportedByGitHubTester,
} from '../src/index.js';
import { drivenAdapterIntegrationTests, drivenAdapterUnitTests } from './helpers/tags.js';

async function send(baseUrl: string, method: string, path: string, body?: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: 'Bearer github-tester-token' },
    body,
  });
  return { status: response.status, body: await response.json() };
}

it(
  'fails a scenario that calls an endpoint the tester does not serve',
  drivenAdapterIntegrationTests,
  async () => {
    const tester = await startGitHubTester({ driver: httpDriver() });

    const answer = await send(tester.http?.baseUrl ?? '', 'GET', '/repos/octocat/demo/issues?x=1');
    const stopped = tester.stop();

    const message = 'The GitHub tester does not support GET /repos/octocat/demo/issues.';
    expect(answer).toEqual({ status: 501, body: { message } });
    await expect(stopped).rejects.toThrow(UnsupportedByGitHubTester);
    await expect(stopped).rejects.toThrow(message);
    expect(tester.requests()).toEqual([]);
  }
);

it.each([
  [
    'a query the SDK does not send',
    JSON.stringify({ query: 'query Viewer { viewer { login } }' }),
    'the GraphQL request (query Viewer)',
  ],
  [
    'a mutation',
    JSON.stringify({
      query: 'mutation ReadRepository { addStar(input: {}) { clientMutationId } }',
    }),
    'the GraphQL request (mutation ReadRepository)',
  ],
  [
    'several operations in one document',
    JSON.stringify({ query: 'query ReadRepository { rateLimit { cost } } query { __typename }' }),
    'the GraphQL request (query ReadRepository, query <anonymous>)',
  ],
  [
    'a field outside the simulated schema',
    JSON.stringify({
      query:
        'query ReadRepository { repository(owner: "octocat", name: "demo") { watchers { totalCount } } }',
    }),
    'the GraphQL selection (Cannot query field "watchers" on type "Repository".)',
  ],
  ['a document that is not GraphQL', JSON.stringify({ query: 'query {' }), undefined],
  ['a body without a query', JSON.stringify({ variables: {} }), undefined],
  ['a body that is not an object', 'null', undefined],
  ['a body that is not JSON', 'query { viewer }', undefined],
])(
  'fails a scenario that sends GraphQL %s',
  drivenAdapterIntegrationTests,
  async (_case, body, feature = 'a GraphQL request without a valid document') => {
    const tester = await startGitHubTester({ driver: httpDriver() });

    const answer = await send(tester.http?.baseUrl ?? '', 'POST', '/graphql', body);
    const stopped = tester.stop();

    const message = `The GitHub tester does not support ${feature}.`;
    expect(answer).toEqual({ status: 501, body: { message } });
    await expect(stopped).rejects.toThrow(message);
    expect(tester.requests()).toEqual([]);
  }
);

it.each<[string, ScriptedFailure, OperationName | undefined, string]>([
  [
    'an HTTP status GitHub is not scripted to send',
    { kind: 'http-status', status: 418 },
    undefined,
    'answering with HTTP 418',
  ],
  [
    'a status that is not a number GitHub sends',
    { kind: 'http-status', status: 500.5 },
    undefined,
    'answering with HTTP 500.5',
  ],
  [
    'a rate limit as a GraphQL error of that type',
    { kind: 'graphql-errors', errors: [{ type: 'RATE_LIMITED', message: 'Slow down.' }] },
    undefined,
    'a rate limit scripted as GraphQL errors',
  ],
  [
    'a secondary rate limit as a GraphQL error message',
    {
      kind: 'graphql-errors',
      errors: [{ message: 'Timed out.' }, { message: 'You have exceeded a secondary rate limit.' }],
    },
    undefined,
    'a rate limit scripted as GraphQL errors',
  ],
  [
    'abuse detection as a GraphQL error message',
    {
      kind: 'graphql-errors',
      errors: [{ message: 'You have triggered an abuse detection mechanism.' }],
    },
    undefined,
    'a rate limit scripted as GraphQL errors',
  ],
  [
    'GraphQL errors from a REST operation',
    { kind: 'graphql-errors', errors: [{ message: 'Timed out.' }] },
    'readRateLimit',
    'GraphQL errors from the REST operation readRateLimit',
  ],
  [
    'a page that claims more results from an operation that reads no list of pages',
    { kind: 'page-claims-more-results' },
    'readRepository',
    'a page that claims more results from readRepository',
  ],
  [
    'the state changing under an operation that writes nothing',
    { kind: 'state-changed' },
    'readPullRequestStacks',
    'the state changing under readPullRequestStacks, which writes nothing',
  ],
])(
  'fails a scenario that scripts %s, through both drivers',
  drivenAdapterIntegrationTests,
  async (_case, failure, operation, feature) => {
    let scripting: unknown;
    const run = runThroughEveryDriver(async (tester) => {
      try {
        tester.failNextRequest(failure, { operation });
      } catch (error) {
        scripting = error;
      }
      return (await tester.github.readRateLimit()).ok;
    });

    const message = `The GitHub tester does not support ${feature}.`;
    await expect(run).rejects.toThrow(new UnsupportedByGitHubTester([feature]));
    expect(scripting).toEqual(new UnsupportedByGitHubTester([feature]));
    expect(scripting).toHaveProperty('message', message);
  }
);

it(
  'lists every unsupported use when the scenario stops',
  drivenAdapterIntegrationTests,
  async () => {
    const tester = await startGitHubTester({ driver: httpDriver() });

    await send(tester.http?.baseUrl ?? '', 'DELETE', '/repos/octocat/demo');
    await send(tester.http?.baseUrl ?? '', 'GET', '/user');

    await expect(tester.stop()).rejects.toMatchObject({
      name: 'UnsupportedByGitHubTester',
      features: ['DELETE /repos/octocat/demo', 'GET /user'],
      message: 'The GitHub tester does not support DELETE /repos/octocat/demo; GET /user.',
    });
  }
);

it.each([
  [{ limit: 10, remaining: 11 }, 'The graphql quota cannot have 11 of 10 left.'],
  [{ limit: 10, remaining: -1 }, 'The graphql quota cannot have -1 of 10 left.'],
])('refuses an impossible quota: %j', drivenAdapterUnitTests, async (quota, message) => {
  const tester = await startGitHubTester({ driver: sdkDriver() });

  expect(() => tester.setQuota('graphql', quota)).toThrow(new RangeError(message));
  await tester.stop();
});

it('refuses to move time backwards', drivenAdapterUnitTests, async () => {
  const tester = await startGitHubTester({ driver: sdkDriver() });

  expect(() => tester.advanceTime(-1)).toThrow(
    new RangeError('The tester clock only moves forward.')
  );
  await tester.stop();
});

it('refuses a start time that is not a date', drivenAdapterUnitTests, async () => {
  const start = startGitHubTester({ driver: sdkDriver(), now: 'tomorrow' });

  await expect(start).rejects.toThrow(
    new TypeError('The tester start time is not a date: tomorrow')
  );
});
