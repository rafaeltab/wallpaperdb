import { expect, it } from 'vitest';
import {
  httpDriver,
  runThroughEveryDriver,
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

    const answer = await send(tester.http?.baseUrl ?? '', 'GET', '/repos/octo-org/demo/issues?x=1');
    const stopped = tester.stop();

    const message = 'The GitHub tester does not support GET /repos/octo-org/demo/issues.';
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
        'query ReadRepository { repository(owner: "octo-org", name: "demo") { issues { totalCount } } }',
    }),
    'the GraphQL selection (Cannot query field "issues" on type "Repository".)',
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

it.each([
  ['http', httpDriver],
  ['sdk', sdkDriver],
] as const)(
  'fails a scenario that spends more quota than is left through the %s driver',
  drivenAdapterIntegrationTests,
  async (_name, driver) => {
    const tester = await startGitHubTester({ driver: driver() });
    tester.setQuota('graphql', { limit: 5000, remaining: 1 });
    const lastAllowed = await tester.github.readRepository();

    await tester.github.readRepository().catch(() => undefined);
    const stopped = tester.stop();

    expect(lastAllowed).toMatchObject({ ok: true, quota: { remaining: 0, used: 5000 } });
    await expect(stopped).rejects.toThrow(
      'The GitHub tester does not support requests beyond the graphql quota.'
    );
    expect(tester.requests()).toHaveLength(1);
  }
);

it(
  'names the unsupported use to the consumer of the SDK driver',
  drivenAdapterUnitTests,
  async () => {
    const tester = await startGitHubTester({ driver: sdkDriver() });
    tester.setQuota('graphql', { limit: 5000, remaining: 0 });

    const read = tester.github.readRepository();

    await expect(read).rejects.toThrow(UnsupportedByGitHubTester);
    await expect(read).rejects.toThrow(
      'The GitHub tester does not support requests beyond the graphql quota.'
    );
    await expect(tester.stop()).rejects.toThrow(UnsupportedByGitHubTester);
  }
);

it(
  'fails a parity scenario that uses something unsupported',
  drivenAdapterIntegrationTests,
  async () => {
    const run = runThroughEveryDriver(async (tester) => {
      tester.setQuota('graphql', { limit: 1, remaining: 0 });
      return tester.github.readRepository();
    });

    await expect(run).rejects.toThrow(
      'The GitHub tester does not support requests beyond the graphql quota.'
    );
  }
);

it(
  'lists every unsupported use when the scenario stops',
  drivenAdapterIntegrationTests,
  async () => {
    const tester = await startGitHubTester({ driver: httpDriver() });

    await send(tester.http?.baseUrl ?? '', 'DELETE', '/repos/octo-org/demo');
    await send(tester.http?.baseUrl ?? '', 'GET', '/user');

    await expect(tester.stop()).rejects.toMatchObject({
      name: 'UnsupportedByGitHubTester',
      features: ['DELETE /repos/octo-org/demo', 'GET /user'],
      message: 'The GitHub tester does not support DELETE /repos/octo-org/demo; GET /user.',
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
