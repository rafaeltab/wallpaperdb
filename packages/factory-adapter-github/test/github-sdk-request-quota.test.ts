import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import type { GitHubTester } from '@wallpaperdb/github-tester';
import { expect, it, vi } from 'vitest';
import { sent, withRequestOwner } from './fixtures/github-sdk-requests.js';

it(
  'answers a request with the SDK result after one quota discovery',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, open }) => {
      const requests = open();

      const first = await requests.send('readRepository', (read, options) => read(options));
      const second = await requests.send('listIssues', (list, options) =>
        list({ ...options, limit: 1 })
      );

      expect(first).toMatchObject({
        ok: true,
        value: { nameWithOwner: 'rafaeltab/wallpaperdb' },
        quota: { resource: 'graphql', graphqlCost: 1 },
      });
      expect(second).toMatchObject({ ok: true, value: { issues: [], totalCount: 0 } });
      expect(sent(github)).toEqual(['readRateLimit', 'readRepository', 'listIssues']);
    })
);

it.each([
  { remaining: 7200, wait: 1001 },
  { remaining: 3600, wait: 2001 },
])(
  'paces the next cycle from the quota an SDK answer reports: $remaining left',
  drivenAdapterIntegrationTests,
  ({ remaining, wait }) =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('graphql', { limit: 7200, remaining });
      const requests = open();

      await requests.send('readRepository', (read, options) => read(options));

      expect(requests.cycleReady()).toBe(false);
      const reopened = open();
      expect(reopened.cycleReady()).toBe(false);
      await reopened.waitForCycle(stop.signal);
      expect(elapsed()).toBe(wait);
    })
);

it(
  'charges a REST answer to the core quota and leaves the GraphQL cycle free',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('core', { limit: 7200 });
      github.setQuota('graphql', { limit: 7200 });
      const requests = open();

      const runs = await requests.send('listWorkflowRuns', (list, options) =>
        list({ ...options, limit: 1 })
      );

      expect(runs).toMatchObject({ ok: true, quota: { resource: 'core', graphqlCost: null } });
      await requests.waitForCycle(stop.signal);
      expect(elapsed()).toBe(1001);
    })
);

function blockedIssue(github: GitHubTester, blockers: number): number {
  const blocked = github.createIssue();
  for (let added = 0; added < blockers; added++) github.addBlockedBy(blocked, github.createIssue());
  return blocked;
}

it(
  'charges a list read in several requests for each page GitHub answered',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('core', { limit: 7200 });
      github.setQuota('graphql', { limit: 7200 });
      const blocked = blockedIssue(github, 3);
      for (const number of [1, 2, 3, 4]) github.addProjectItem(number);
      const requests = open();

      await requests.send('readIssueBlockedBy', (list, options) =>
        list(blocked, { ...options, pageSize: 1 })
      );
      await requests.waitForCycle(stop.signal);
      const afterRest = elapsed();
      await requests.send('readProjectIndex', (read, options) => read({ ...options, pageSize: 1 }));
      await requests.waitForCycle(stop.signal);

      expect(afterRest).toBe(3003);
      expect(elapsed() - afterRest).toBe(4000);
    })
);

it(
  'waits for the quota an answered page reported when the page after it fails',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, elapsed, open }) => {
      github.setQuota('core', { limit: 1, windowSeconds: 600 });
      const blocked = blockedIssue(github, 2);
      const requests = open();

      const broken = await requests.send('readIssueBlockedBy', (list, options) =>
        list(blocked, {
          ...options,
          pageSize: 1,
          onAnswer: (facts) => {
            options.onAnswer?.(facts);
            github.failNextRequest({ kind: 'unavailable' }, { operation: 'readIssueBlockedBy' });
          },
        })
      );
      await requests.send('readCommitRelation', (read, options) => read('main', 'main', options));

      expect(broken).toMatchObject({ ok: false, failure: { kind: 'unavailable' } });
      expect(elapsed()).toBe(601_000);
    })
);

it.each([
  { pages: 'several pages', singlePage: undefined, kept: 1_000_000 },
  { pages: 'a single page', singlePage: true, kept: 1000 },
])(
  'keeps the reservation for $pages when GitHub answers a list incompletely',
  drivenAdapterIntegrationTests,
  ({ singlePage, kept }) =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('core', { limit: 7200 });
      const blocked = blockedIssue(github, 2);
      const requests = open();
      await requests.send('readRepository', (read, options) => read(options));
      await requests.waitForCycle(stop.signal);
      const before = elapsed();
      const caller = new AbortController();

      const pending = requests.send(
        'readIssueBlockedBy',
        (list, options) => {
          github.failNextRequest({ kind: 'timing-out' }, { operation: 'readIssueBlockedBy' });
          return list(blocked, options);
        },
        { signal: caller.signal, singlePage }
      );
      await vi.waitFor(() => expect(sent(github)).toContain('readIssueBlockedBy'));
      caller.abort();

      expect(await pending).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });
      await requests.waitForCycle(stop.signal);
      expect(elapsed() - before).toBe(kept);
    })
);

it(
  'charges an answer it could not decode what GitHub says the query cost',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('graphql', { limit: 7200 });
      const requests = open();

      await requests.send('readProjectIndex', async (read, options) => ({
        ...(await read(options)),
        ok: false,
        failure: { kind: 'malformed-response', message: 'An unknown field type' },
      }));

      await requests.waitForCycle(stop.signal);
      expect(elapsed()).toBe(1001);
    })
);

it(
  'waits for the retry time of a secondary rate limit before the next request',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, open }) => {
      github.failNextRequest(
        { kind: 'secondary-rate-limit', retryAfterSeconds: 120 },
        { operation: 'readRepository' }
      );

      const limited = await open().send('readRepository', (read, options) => read(options));
      const retried = await open().send('readRepository', (read, options) => read(options));

      expect(limited).toMatchObject({
        ok: false,
        failure: { kind: 'secondary-rate-limit' },
        quota: { retryAfterSeconds: 120 },
      });
      expect(retried.ok).toBe(true);
      const [first, second] = github
        .requests()
        .filter(({ operation }) => operation === 'readRepository');
      expect(Date.parse(second.at) - Date.parse(first.at)).toBe(120_000);
    })
);

it(
  'backs off exponentially after secondary rate limits without a retry time',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, elapsed, open }) => {
      github.failNextRequest(
        { kind: 'secondary-rate-limit' },
        { operation: 'readRepository', times: 2 }
      );
      const requests = open();
      const read = () => requests.send('readRepository', (read, options) => read(options));

      expect(await read()).toMatchObject({ ok: false, failure: { kind: 'secondary-rate-limit' } });
      expect(await read()).toMatchObject({ ok: false, failure: { kind: 'secondary-rate-limit' } });
      expect(await read()).toMatchObject({ ok: true });

      expect(elapsed()).toBe(180_000);
    })
);

it('waits through an exhausted primary quota before sending', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, elapsed, open }) => {
    github.setQuota('graphql', { limit: 7200, remaining: 0, windowSeconds: 120 });

    const read = await open().send('readRepository', (read, options) => read(options));

    expect(read.ok).toBe(true);
    expect(elapsed()).toBe(121_000);
    expect(sent(github)).toEqual(['readRateLimit', 'readRepository']);
  })
);

it(
  'blocks until the reset when a request finds the primary quota exhausted',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, elapsed, open }) => {
      github.setQuota('graphql', { limit: 7200, remaining: 1, windowSeconds: 600 });
      const requests = open();
      const read = () => requests.send('readRepository', (read, options) => read(options));

      expect(await read()).toMatchObject({ ok: true, quota: { remaining: 0 } });
      expect(await read()).toMatchObject({ ok: true });

      expect(elapsed()).toBe(601_000);
    })
);

it(
  'does not back off after a permission failure of a startup read',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.failNextRequest({ kind: 'http-status', status: 403 }, { operation: 'readProject' });
      const requests = open();

      const denied = await requests.startupRead(
        'readProject',
        (read, options) => read(options),
        stop.signal
      );
      await requests.send('readRepository', (read, options) => read(options));

      expect(denied).toMatchObject({ ok: false, failure: { kind: 'permission' } });
      expect(elapsed()).toBe(0);
    })
);

it(
  'backs off after a permission failure of an ordinary request',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, elapsed, open }) => {
      github.failNextRequest({ kind: 'http-status', status: 403 }, { operation: 'readProject' });
      const requests = open();

      await requests.send('readProject', (read, options) => read(options));
      await requests.send('readRepository', (read, options) => read(options));

      expect(elapsed()).toBe(60_000);
    })
);

it('leaves the first cycle free after startup reads', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, stop, open }) => {
    github.setQuota('graphql', { limit: 7200 });
    const requests = open();

    const project = await requests.startupRead(
      'readProject',
      (read, options) => read(options),
      stop.signal
    );

    expect(project.ok).toBe(true);
    expect(requests.cycleReady()).toBe(true);
  })
);
