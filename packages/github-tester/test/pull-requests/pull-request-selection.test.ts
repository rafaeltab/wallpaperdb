import { describe, expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../../src/index.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

const manyLabels = Array.from({ length: 101 }, (_, index) => `label-${index}`);

function openPullRequests(tester: GitHubTester): void {
  tester.createPullRequest({ headRefName: 'one' });
  tester.createPullRequest({ headRefName: 'two', labels: manyLabels });
  tester.mergePullRequest(tester.createPullRequest({ headRefName: 'one' }));
  tester.createPullRequest({ headRefName: 'four', baseRefName: 'one' });
}

describe('pull request selection', drivenAdapterIntegrationTests, () => {
  it.each([
    ['every pull request', {}, [4, 3, 2, 1]],
    ['the pull requests from one head', { head: 'one' }, [3, 1]],
    ['the pull requests on one base', { base: 'one' }, [4]],
    ['the pull requests in one state', { states: ['MERGED'] }, [3]],
    ['the newest pull requests up to the limit', { limit: 3, pageSize: 2 }, [4, 3, 2]],
  ] as const)('lists the chosen fields of %s, newest first', async (_, filter, numbers) => {
    const result = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      return tester.github.selectPullRequests({ fields: ['number'], ...filter });
    });

    expect(result).toMatchObject({
      ok: true,
      value: { pullRequests: numbers.map((number) => ({ number })) },
    });
  });

  it('charges each page by the lists it chooses and reports how many pull requests match', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      const result = await tester.github.selectPullRequests({
        fields: ['reviews', 'statusCheckRollup', 'latestBaseRefEvents'],
        limit: 1,
      });
      await tester.github.selectPullRequests({
        fields: ['reviews', 'statusCheckRollup', 'latestBaseRefEvents'],
      });
      return { result, costs: tester.requests().map(({ cost }) => cost) };
    });

    expect(observed.result).toMatchObject({ ok: true, value: { totalCount: 4 } });
    expect(observed.costs).toEqual([1, 3]);
  });

  it('fails as a whole when one pull request holds an incomplete chosen list', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      const withLabels = await tester.github.selectPullRequests({ fields: ['labels'] });
      const unchosen = await tester.github.selectPullRequests({ fields: [] }).catch(String);
      return { withLabels, unchosen };
    });

    expect(observed.withLabels).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message:
          'repository.pullRequests.nodes.2.labels: GitHub holds more entries than it returned',
      },
    });
    expect(observed.unchosen).toBe('RangeError: Selecting pull requests needs at least one field.');
  });

  it('fails a page that claims more results than can be fetched', async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      tester.failNextRequest(
        { kind: 'page-claims-more-results' },
        { operation: 'selectPullRequests' }
      );
      return tester.github.selectPullRequests({ fields: ['number'] });
    });

    expect(result).toMatchObject({ ok: false, failure: { kind: 'incomplete-read' } });
  });

  it('reads where a pull request was merged', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const merged = tester.createPullRequest({ headRefName: 'one' });
      tester.mergePullRequest(merged);
      const open = tester.createPullRequest({ headRefName: 'two', baseRefName: 'one' });
      const repository = await tester.github.readRepository();
      return {
        fullName: repository.ok && repository.value.nameWithOwner,
        merged: await tester.github.readPullRequestMerge(merged),
        open: await tester.github.readPullRequestMerge(open),
        missing: await tester.github.readPullRequestMerge(99),
        requests: tester.requests().slice(1),
      };
    });

    const repo = { default_branch: 'main', full_name: observed.fullName };
    expect(observed.merged).toMatchObject({
      ok: true,
      value: {
        number: 1,
        merged: true,
        merged_at: '2026-01-01T00:00:00Z',
        merge_commit_sha: expect.stringMatching(/^[0-9a-f]{40}$/),
        base: { ref: 'main', repo },
      },
    });
    expect(observed.open).toMatchObject({
      ok: true,
      value: { number: 2, merged: false, merged_at: null, base: { ref: 'one', repo } },
    });
    expect(observed.missing).toMatchObject({
      ok: false,
      failure: { kind: 'not-found', status: 404 },
    });
    expect(observed.requests).toMatchObject([
      { operation: 'readPullRequestMerge', api: 'rest', resource: 'core', cost: 1 },
      { operation: 'readPullRequestMerge', api: 'rest', resource: 'core', cost: 1 },
      { operation: 'readPullRequestMerge', api: 'rest', resource: 'core', cost: 1 },
    ]);
  });
});
