import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { expect, it, vi } from 'vitest';
import { sent, withRequestOwner } from './fixtures/github-sdk-requests.js';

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

it('holds one slot for a guarded write and its guard', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, stop, open }) => {
    github.pushCommit('release');
    const pullRequest = github.createPullRequest({ headRefName: 'topic' });
    const requests = open();
    const held = heldRequests();
    const read = (id: string) =>
      requests.send('readRepository', async (read, options) => {
        await held.hold(id);
        return read(options);
      });

    const reads = ['read-1', 'read-2', 'read-3'].map(read);
    const write = requests.guardedMutation(
      'changePullRequestBase',
      async (change, options) => {
        await held.hold('write');
        return change(pullRequest, 'release', options);
      },
      stop.signal,
      {
        operation: 'readBranchRef',
        call: async (read, options) => {
          await held.hold('guard');
          return read('release', options);
        },
        accepts: ({ value }) => value.name === 'release',
      }
    );
    const waiting = read('waiting');

    await vi.waitFor(() => expect(held.started).toContain('guard'));
    expect(held.started).not.toContain('waiting');
    held.release('guard');
    await vi.waitFor(() => expect(held.started).toContain('write'));
    expect(held.started).not.toContain('waiting');
    held.release('write');
    await vi.waitFor(() => expect(held.started).toContain('waiting'));
    held.release('waiting', 'read-1', 'read-2', 'read-3');

    expect(await write).toMatchObject({ ok: true, value: { number: pullRequest } });
    expect((await Promise.all([...reads, waiting])).every((result) => result.ok)).toBe(true);
  })
);

it.each([
  { name: 'its guard refuses the observed state', accepts: false, limited: false },
  { name: 'the budget closes while the guard is read', accepts: true, limited: true },
])('skips a write when $name', drivenAdapterIntegrationTests, ({ accepts, limited }) =>
  withRequestOwner(async ({ github, stop, open }) => {
    const pullRequest = github.createPullRequest({ headRefName: 'topic' });
    const requests = open();

    const written = await requests.guardedMutation(
      'changePullRequestBase',
      (change, options) => change(pullRequest, 'release', options),
      stop.signal,
      {
        operation: 'readBranchRef',
        call: async (read, options) => {
          const guard = await read('main', options);
          if (limited) {
            github.failNextRequest({ kind: 'secondary-rate-limit', retryAfterSeconds: 60 });
            await requests.send('readRepository', (read, options) => read(options));
          }
          return guard;
        },
        accepts: () => accepts,
      }
    );

    expect(written).toBeUndefined();
    expect(sent(github)).not.toContain('changePullRequestBase');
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

it('refuses every request as unauthenticated without a login', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, open }) => {
    const requests = open({ github: 'logged-out' });

    const refused = await requests.send('readRepository', (read, options) => read(options));

    expect(refused).toMatchObject({
      ok: false,
      failure: { kind: 'authentication', status: 401 },
      scopes: null,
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
  'gives a call that reads every page of a list longer to answer than a single request',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ open }) => {
      const requests = open();
      const timeouts: Record<string, number | undefined> = {};

      await requests.send('readRepository', (read, options) => {
        timeouts.single = options.timeoutMs;
        return read(options);
      });
      await requests.send('listIssues', (list, options) => {
        timeouts.paged = options.timeoutMs;
        return list(options);
      });

      expect(timeouts).toEqual({ single: 30_000, paged: 300_000 });
    })
);
