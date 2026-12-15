import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  drivenAdapterIntegrationTests,
  protocol,
  simulatedGitHub,
} from '@wallpaperdb/factory-test-fixtures';
import { sdkDriver, type GitHubTester } from '@wallpaperdb/github-tester';
import { githubRequests } from '../src/index.js';

const noon = Date.UTC(2026, 10, 7, 12);

interface Scenario {
  github: GitHubTester;
  stop: AbortController;
  elapsed(): number;
  open(login?: 'logged-out'): ReturnType<typeof githubRequests>;
}

async function withRequestOwner(work: (scenario: Scenario) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-sdk-requests-'));
  const github = await simulatedGitHub({ driver: sdkDriver(), now: noon });
  const stop = new AbortController();
  const owners: ReturnType<typeof githubRequests>[] = [];
  let now = noon;
  const clock = {
    now: () => now,
    wait: async (milliseconds: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      now += milliseconds;
      github.advanceTime(milliseconds);
    },
  };
  try {
    await work({
      github,
      stop,
      elapsed: () => now - noon,
      open(login) {
        const owner = githubRequests({
          project: directory,
          directory: join(directory, 'state'),
          signal: stop.signal,
          github: login ?? github.github,
          clock,
        });
        owners.push(owner);
        return owner;
      },
    });
  } finally {
    stop.abort();
    await Promise.all(owners.map((owner) => owner.drain()));
    await rm(directory, { recursive: true, force: true });
    await github.stop();
  }
}

function heldRequests() {
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  return {
    started,
    hold: (id: string) =>
      new Promise<void>((resolve) => {
        started.push(id);
        releases.set(id, resolve);
      }),
    release: (...ids: string[]) => {
      for (const id of ids) releases.get(id)?.();
    },
  };
}

const sent = (github: GitHubTester) => github.requests().map(({ operation }) => operation);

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

it(
  'runs four requests at once and at most two of them in the background',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ open }) => {
      const requests = open();
      const held = heldRequests();
      const read = (id: string, priority: 'work' | 'background') =>
        requests.send(
          'readRepository',
          async (read, options) => {
            await held.hold(id);
            return read(options);
          },
          { priority }
        );

      const pending = [
        read('background-1', 'background'),
        read('background-2', 'background'),
        read('background-3', 'background'),
        read('work-1', 'work'),
        read('work-2', 'work'),
        read('work-3', 'work'),
      ];
      await vi.waitFor(() =>
        expect([...held.started].sort()).toEqual([
          'background-1',
          'background-2',
          'work-1',
          'work-2',
        ])
      );
      held.release('background-1');
      await vi.waitFor(() => expect(held.started).toContain('work-3'));
      expect(held.started).not.toContain('background-3');
      held.release('work-1');
      await vi.waitFor(() => expect(held.started).toContain('background-3'));
      held.release('background-2', 'background-3', 'work-2', 'work-3');

      expect((await Promise.all(pending)).map((result) => result.ok)).toEqual(
        pending.map(() => true)
      );
    })
);

it('refuses a request once 128 are queued', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ open }) => {
    const requests = open();
    const held = heldRequests();
    const read = (id: string) =>
      requests.send('readRepository', async (read, options) => {
        await held.hold(id);
        return read(options);
      });
    const accepted = Array.from({ length: 4 + 128 }, (_, index) => read(String(index)));

    await expect(read('overflow')).rejects.toThrow('GitHub request queue is full');

    await vi.waitFor(() => expect(held.started).toHaveLength(4));
    for (let index = 0; index < accepted.length; index++) {
      await vi.waitFor(() => expect(held.started).toContain(String(index)));
      held.release(String(index));
    }
    expect((await Promise.all(accepted)).every((result) => result.ok)).toBe(true);
  })
);

it('keeps one write in flight while reads continue', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, open }) => {
    github.pushCommit('release');
    const first = github.createPullRequest({ headRefName: 'first-topic' });
    const second = github.createPullRequest({ headRefName: 'second-topic' });
    const requests = open();
    const held = heldRequests();
    const retarget = (pullRequest: number) =>
      requests.send('changePullRequestBase', async (change, options) => {
        await held.hold(`write-${pullRequest}`);
        return change(pullRequest, 'release', options);
      });

    const writes = [retarget(first), retarget(second)];
    await vi.waitFor(() => expect(held.started).toEqual([`write-${first}`]));
    const read = await requests.send('readRepository', (read, options) => read(options));
    expect(read.ok).toBe(true);
    expect(held.started).toEqual([`write-${first}`]);
    held.release(`write-${first}`);
    await vi.waitFor(() => expect(held.started).toEqual([`write-${first}`, `write-${second}`]));
    held.release(`write-${second}`);

    expect(await Promise.all(writes)).toMatchObject([
      { ok: true, value: { number: first, base: { ref: 'release' } } },
      { ok: true, value: { number: second, base: { ref: 'release' } } },
    ]);
    const [earlier, later] = github
      .requests()
      .filter(({ operation }) => operation === 'changePullRequestBase');
    expect(Date.parse(later.at) - Date.parse(earlier.at)).toBeGreaterThanOrEqual(1000);
  })
);

it('cancels a queued write without sending it', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, open }) => {
    github.pushCommit('release');
    const pullRequest = github.createPullRequest({ headRefName: 'topic' });
    const requests = open();
    const held = heldRequests();
    const caller = new AbortController();
    const running = requests.send('changePullRequestBase', async (change, options) => {
      await held.hold('running');
      return change(pullRequest, 'release', options);
    });
    await vi.waitFor(() => expect(held.started).toEqual(['running']));

    const queued = requests.send(
      'changePullRequestBase',
      (change, options) => change(pullRequest, 'main', options),
      { signal: caller.signal }
    );
    caller.abort();

    await expect(queued).rejects.toBe(caller.signal.reason);
    held.release('running');
    expect((await running).ok).toBe(true);
    expect(sent(github).filter((operation) => operation === 'changePullRequestBase')).toEqual([
      'changePullRequestBase',
    ]);
  })
);

it(
  'reports a request its caller cancelled in flight and keeps its estimated cost',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('graphql', { limit: 7200 });
      github.failNextRequest({ kind: 'timing-out' }, { operation: 'readRepository' });
      const requests = open();
      const caller = new AbortController();

      const pending = requests.send('readRepository', (read, options) => read(options), {
        signal: caller.signal,
      });
      await vi.waitFor(() => expect(sent(github)).toContain('readRepository'));
      caller.abort();

      expect(await pending).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });
      await requests.waitForCycle(stop.signal);
      expect(elapsed()).toBe(10_000);
    })
);

it(
  'answers with the refusal of the quota discovery without sending the request',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, open }) => {
      github.failNextRequest({ kind: 'http-status', status: 401 }, { operation: 'readRateLimit' });

      const refused = await open().send('readRepository', (read, options) => read(options));

      expect(refused).toMatchObject({ ok: false, failure: { kind: 'authentication' } });
      expect(sent(github)).toEqual(['readRateLimit']);
    })
);

it.each([
  { refusal: { kind: 'http-status', status: 401 }, status: 401, diagnostic: 'authentication' },
  { refusal: { kind: 'http-status', status: 403 }, status: 403, diagnostic: 'permissions' },
  { refusal: { kind: 'http-status', status: 404 }, status: 404, diagnostic: 'not-found' },
  {
    refusal: { kind: 'http-status', status: 502 },
    status: 502,
    diagnostic: 'unclassified-provider-error',
  },
  { refusal: { kind: 'unavailable' }, status: 200, diagnostic: 'connection' },
  {
    refusal: { kind: 'secondary-rate-limit', retryAfterSeconds: 5 },
    status: 403,
    diagnostic: 'rate-limit',
  },
] as const)(
  'rejects a gh request with a $diagnostic cause when the quota discovery is refused',
  drivenAdapterIntegrationTests,
  ({ refusal, status, diagnostic }) =>
    withRequestOwner(async ({ github, open }) => {
      github.failNextRequest(refusal, { operation: 'readRateLimit' });

      const rejection: unknown = await open()(['issue', 'view', '577', '--json', 'number']).catch(
        (error: unknown) => error
      );

      expect(rejection).toMatchObject({ message: 'GitHub request failed' });
      expect((rejection as Error).cause).toEqual({
        rateLimited: diagnostic === 'rate-limit',
        diagnostics: [diagnostic],
        responses: [expect.objectContaining({ status })],
      });
      expect(sent(github)).toEqual(['readRateLimit']);
    })
);

it('refuses every request as unauthenticated without a login', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, open }) => {
    const requests = open('logged-out');

    const refused = await requests.send('readRepository', (read, options) => read(options));

    expect(refused).toMatchObject({
      ok: false,
      failure: { kind: 'authentication', status: 401 },
      scopes: null,
    });
    await expect(requests(['issue', 'view', '577', '--json', 'number'])).rejects.toMatchObject({
      message: 'GitHub request failed',
      cause: { diagnostics: ['authentication'], rateLimited: false },
    });
    expect(sent(github)).toEqual([]);
  })
);

it('rejects a request the SDK cannot build and keeps serving', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ open }) => {
    const requests = open();

    await expect(
      requests.send('listIssues', (list, options) => list({ ...options, limit: 0 }))
    ).rejects.toThrow(RangeError);

    expect((await requests.send('readRepository', (read, options) => read(options))).ok).toBe(true);
  })
);

it(
  'holds a gh request back after a secondary rate limit of an SDK request',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ github: { driver: sdkDriver(), now: noon } });
    const stop = new AbortController();
    vi.stubEnv('PATH', `${host.directory}:${process.env.PATH}`);
    vi.stubEnv('FACTORY_FIXTURE', host.configFile);
    let now = noon;
    try {
      host.github.failNextRequest(
        { kind: 'secondary-rate-limit', retryAfterSeconds: 120 },
        { operation: 'readRepository' }
      );
      const requests = githubRequests({
        project: host.repository,
        directory: `${host.directory}/state`,
        signal: stop.signal,
        github: host.github.github,
        clock: {
          now: () => now,
          wait: async (milliseconds, signal) => {
            signal.throwIfAborted();
            now += milliseconds;
          },
        },
      });

      const limited = await requests.send('readRepository', (read, options) => read(options));
      const issue = await requests(['issue', 'view', '577', '--json', 'number']);

      expect(limited).toMatchObject({ ok: false, failure: { kind: 'secondary-rate-limit' } });
      expect(issue).toMatchObject({ number: 577 });
      expect(now - noon).toBe(120_000);
      expect(host.github.requests().map(({ operation }) => operation)).toEqual([
        'readRateLimit',
        'readRepository',
      ]);
    } finally {
      stop.abort();
      vi.unstubAllEnvs();
      await host.cleanup();
    }
  }
);
