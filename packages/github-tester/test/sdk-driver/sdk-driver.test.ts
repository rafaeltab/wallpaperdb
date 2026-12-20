import { describe, expect, it } from 'vitest';
import { sdkDriver, startGitHubTester } from '../../src/index.js';
import { drivenAdapterUnitTests } from '../helpers/tags.js';

describe('sdk driver', drivenAdapterUnitTests, () => {
  it('answers a scenario from memory without an HTTP endpoint', async () => {
    const tester = await startGitHubTester({ driver: sdkDriver(), owner: 'octocat' });
    tester.updateRepository({ visibility: 'PRIVATE', viewerPermission: 'READ' });

    const result = await tester.github.readRepository();
    await tester.stop();

    expect(tester.driver).toBe('sdk');
    expect(tester.http).toBeNull();
    expect(result).toMatchObject({
      ok: true,
      value: {
        nameWithOwner: 'octocat/demo',
        visibility: 'PRIVATE',
        isPrivate: true,
        viewerPermission: 'READ',
        viewerCanAdminister: false,
      },
      quota: { resource: 'graphql', limit: 5000, remaining: 4999, used: 1, graphqlCost: 1 },
      scopes: ['repo', 'project'],
    });
  });

  it('keeps the model safe from changes to a value it returned', async () => {
    const tester = await startGitHubTester({ driver: sdkDriver() });
    const first = await tester.github.readRepository();
    if (!first.ok) throw new Error('The first read failed');
    (first.value as { name: string }).name = 'changed-by-consumer';
    (first.scopes as string[]).push('admin:org');

    const second = await tester.github.readRepository();
    await tester.stop();

    expect(second).toMatchObject({
      ok: true,
      value: { name: 'demo' },
      scopes: ['repo', 'project'],
    });
  });
});
