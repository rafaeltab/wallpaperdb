import { describe, expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const checks = [
  { check: 'checkIssueAccess', value: { readable: true } },
  { check: 'checkPullRequestAccess', value: { readable: true } },
  { check: 'checkProjectAccess', value: { readable: true, viewerCanUpdate: false } },
] as const;

describe('access checks', drivenAdapterIntegrationTests, () => {
  it.each(checks)(
    'answers $check for one point of the GraphQL quota through both drivers',
    async ({ check, value }) => {
      const { result, requests } = await runThroughEveryDriver(async (tester) => {
        tester.createIssue();
        tester.createPullRequest({ headRefName: 'topic' });
        tester.updateProject({ viewerCanUpdate: false });
        return { result: await tester.github[check](), requests: tester.requests() };
      });

      expect(result).toMatchObject({ ok: true, value, quota: { used: 1, graphqlCost: 1 } });
      expect(requests).toMatchObject([{ operation: check, resource: 'graphql', cost: 1 }]);
    }
  );

  it.each(checks)('refuses $check as scripted through both drivers', async ({ check }) => {
    const result = await runThroughEveryDriver((tester) => {
      tester.failNextRequest(
        { kind: 'graphql-errors', errors: [{ type: 'FORBIDDEN', message: 'Refused' }] },
        { operation: check }
      );
      return tester.github[check]();
    });

    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'graphql-errors', errors: [{ type: 'FORBIDDEN' }] },
    });
  });
});
