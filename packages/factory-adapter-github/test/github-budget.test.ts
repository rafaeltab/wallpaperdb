import { Effect } from 'effect';
import { drivenAdapterIntegrationTests, sendTo } from '@wallpaperdb/factory-test-fixtures';
import type { CallOptions } from '@wallpaperdb/github-sdk';
import { expect, it, vi } from 'vitest';
import { githubIssues, githubObservations, githubRequests } from '../src/index.js';
import { withGithub } from './fixtures/github-budget.js';
import { sent, withRequestOwner } from './fixtures/github-sdk-requests.js';

/** Requests that reach GitHub only once the test releases them or their caller cancels them. */
function heldRequests() {
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  return {
    started,
    /** Resolves when the test releases `id` or the call is cancelled. */
    hold: (id: string, options: CallOptions) =>
      new Promise<void>((resolve) => {
        started.push(id);
        releases.set(id, resolve);
        options.signal?.addEventListener('abort', () => resolve(), { once: true });
      }),
    release: (id: string) => releases.get(id)?.(),
  };
}

it(
  'cancels one caller during shared quota discovery without cancelling another caller',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, open }) => {
      let answerDiscovery = () => {};
      const discoveryAnswered = new Promise<void>((resolve) => {
        answerDiscovery = resolve;
      });
      let discovering = false;
      const requests = open({
        github: {
          ...github.github,
          readRateLimit: async (options) => {
            discovering = true;
            await discoveryAnswered;
            return github.github.readRateLimit(options);
          },
        },
      });
      const caller = new AbortController();

      const first = requests.send('readRepository', (read, options) => read(options), {
        signal: caller.signal,
      });
      const second = requests.send('readRepository', (read, options) => read(options));
      await vi.waitFor(() => expect(discovering).toBe(true));
      caller.abort(new Error('The caller left'));
      await expect(first).rejects.toThrow('The caller left');
      answerDiscovery();

      expect((await second).ok).toBe(true);
      expect(sent(github)).toEqual(['readRateLimit', 'readRepository']);
    })
);

it.each([
  { firstAt: 15_000, secondAt: undefined, debtUntil: 26_000 },
  { firstAt: 5_000, secondAt: 12_500, debtUntil: 24_500 },
])(
  'preserves uncertain parallel cost after elapsed refunds: $firstAt/$secondAt',
  drivenAdapterIntegrationTests,
  ({ firstAt, secondAt, debtUntil }) =>
    withRequestOwner(async ({ github, stop, elapsed, advance, open }) => {
      github.setQuota('graphql', { limit: 7200 });
      const requests = open();
      const held = heldRequests();
      const pending: { abort: AbortController; result: ReturnType<typeof requests.send> }[] = [];
      const moveTo = (at: number) => advance(at - elapsed());

      for (const tag of secondAt === undefined ? ['A', 'B'] : ['A', 'B', 'C']) {
        if (tag === 'B' && secondAt === undefined) moveTo(firstAt);
        const abort = new AbortController();
        const result = requests.send(
          'readRepository',
          async (read, options) => {
            await held.hold(tag, options);
            return read(options);
          },
          { signal: abort.signal }
        );
        pending.push({ abort, result });
        await vi.waitFor(() => expect(held.started).toContain(tag));
      }
      moveTo(firstAt);
      held.release('A');
      expect((await pending[0].result).ok).toBe(true);
      if (secondAt !== undefined) {
        moveTo(secondAt);
        held.release('B');
        expect((await pending[1].result).ok).toBe(true);
      }
      const uncertain = pending[pending.length - 1];
      uncertain.abort.abort();
      expect(await uncertain.result).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });

      await open().waitForCycle(stop.signal);
      expect(elapsed()).toBe(debtUntil);
    })
);

it(
  'rechecks a refunded in-flight list estimate before granting the next cycle',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, advance, waitWith, open }) => {
      github.setQuota('core', { limit: 5000 });
      const blocked = github.createIssue();
      const requests = open();
      const held = heldRequests();
      let wake: (() => void) | undefined;
      waitWith(
        (milliseconds, signal) =>
          new Promise<void>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            wake = () => {
              advance(milliseconds);
              resolve();
            };
          })
      );

      const list = requests.send('readIssueBlockedBy', async (read, options) => {
        await held.hold('list', options);
        return read(blocked, options);
      });
      await vi.waitFor(() => expect(held.started).toEqual(['list']));
      let granted = false;
      const cycle = requests.waitForCycle(stop.signal).then(() => {
        granted = true;
      });
      await vi.waitFor(() => expect(wake).toBeDefined());
      held.release('list');
      expect((await list).ok).toBe(true);
      while (!granted) {
        await vi.waitFor(() => expect(wake !== undefined || granted).toBe(true));
        const resume = wake;
        wake = undefined;
        resume?.();
        await Promise.resolve();
      }
      await cycle;

      // One page, paced over the hour by half of the 4999 points it left.
      expect(elapsed()).toBe(1441);
    })
);

it('retains the pacing of a write across reopen', drivenAdapterIntegrationTests, () =>
  withRequestOwner(async ({ github, stop, elapsed, open }) => {
    github.setQuota('core', { limit: 20 });
    github.pushCommit('release');
    const pullRequest = github.createPullRequest({ headRefName: 'topic' });

    const changed = await open().send('changePullRequestBase', (change, options) =>
      change(pullRequest, 'release', options)
    );
    await open().waitForCycle(stop.signal);

    expect(changed.ok).toBe(true);
    // One point, paced over the hour by half of the 19 points it left.
    expect(elapsed()).toBe(378_948);
  })
);

it.each([
  { resetSeconds: 2, retrySeconds: 120 },
  { resetSeconds: 120, retrySeconds: 2 },
])(
  'retains the later exhausted-quota or retry deadline across reopen: %j',
  drivenAdapterIntegrationTests,
  ({ resetSeconds, retrySeconds }) =>
    withRequestOwner(async ({ github, elapsed, open }) => {
      const limited = await open().send('readRepository', (read, options) => {
        github.setQuota('graphql', { limit: 7200, remaining: 0, windowSeconds: resetSeconds });
        github.failNextRequest(
          { kind: 'secondary-rate-limit', retryAfterSeconds: retrySeconds },
          { operation: 'readRepository' }
        );
        return read(options);
      });

      const retried = await open().send('readRepository', (read, options) => read(options));

      expect(limited).toMatchObject({
        ok: false,
        failure: { kind: 'secondary-rate-limit' },
        quota: { remaining: 0 },
      });
      expect(retried.ok).toBe(true);
      expect(elapsed()).toBeGreaterThanOrEqual(120_000);
      expect(elapsed()).toBeLessThanOrEqual(121_000);
    })
);

it(
  'cancels a queued read during provider backoff without sending it',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, waitWith, open }) => {
      github.failNextRequest(
        { kind: 'secondary-rate-limit', retryAfterSeconds: 2 },
        { operation: 'readRepository' }
      );
      const requests = open();
      const limited = await requests.send('readRepository', (read, options) => read(options));
      const waits: number[] = [];
      waitWith(
        (milliseconds, signal) =>
          new Promise<void>((_, reject) => {
            waits.push(milliseconds);
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
      );

      const pending = requests.send('readRepository', (read, options) => read(options));
      await vi.waitFor(() => expect(waits).toEqual([2000]));
      stop.abort(new Error('The owner stopped'));

      expect(limited).toMatchObject({ ok: false, failure: { kind: 'secondary-rate-limit' } });
      await expect(pending).rejects.toThrow('The owner stopped');
      expect(sent(github)).toEqual(['readRateLimit', 'readRepository']);
    })
);

it(
  'retains provider backoff when the GitHub request owner is reopened',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, elapsed, open }) => {
      github.failNextRequest(
        { kind: 'secondary-rate-limit', retryAfterSeconds: 2 },
        { operation: 'readRateLimit' }
      );
      const first = open();
      const refused = await first.send('readRepository', (read, options) => read(options));
      await first.drain();
      const reopened = open();

      expect(reopened.cycleReady()).toBe(false);
      const read = await reopened.send('readRepository', (read, options) => read(options));

      expect(refused).toMatchObject({ ok: false, failure: { kind: 'secondary-rate-limit' } });
      expect(read.ok).toBe(true);
      expect(elapsed()).toBe(2000);
      expect(
        github
          .requests()
          .map(({ operation, failure }) => [operation, failure?.kind ?? null] as const)
      ).toEqual([
        ['readRateLimit', 'secondary-rate-limit'],
        ['readRateLimit', null],
        ['readRepository', null],
      ]);
    })
);

it.each([
  { name: 'exhausted primary quota', setRemaining: 1, retryAfterSeconds: undefined },
  { name: 'low primary quota', setRemaining: 2, retryAfterSeconds: undefined },
  { name: 'longer secondary backoff', setRemaining: 7000, retryAfterSeconds: 7200 },
])(
  'refreshes completed-response pacing after reopening with $name',
  drivenAdapterIntegrationTests,
  ({ setRemaining, retryAfterSeconds }) =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      const reset = 3_600_000;
      github.setQuota('graphql', { limit: 7200, remaining: 7199 });
      const first = open();
      expect((await first.send('readRepository', (read, options) => read(options))).ok).toBe(true);
      github.setQuota('graphql', { limit: 7200, remaining: setRemaining });
      if (retryAfterSeconds)
        github.failNextRequest(
          { kind: 'secondary-rate-limit', retryAfterSeconds },
          { operation: 'readRepository' }
        );

      const completed = await first.send('readRepository', (read, options) => read(options));
      const reopened = open();
      await reopened.waitForCycle(stop.signal);
      const releasedAt = elapsed();
      const after = await reopened.send('readRepository', (read, options) => read(options));

      expect(completed.ok).toBe(retryAfterSeconds === undefined);
      const expectedAt = retryAfterSeconds ? retryAfterSeconds * 1000 : reset + 1000;
      expect(releasedAt).toBeGreaterThanOrEqual(expectedAt);
      expect(releasedAt).toBeLessThanOrEqual(expectedAt + 1000);
      expect(after.ok).toBe(true);
      expect(sent(github).filter((operation) => operation === 'readRateLimit')).toHaveLength(2);
    })
);

it(
  'retains an interrupted request reservation beyond its quota reset after reopening',
  drivenAdapterIntegrationTests,
  () =>
    withRequestOwner(async ({ github, stop, elapsed, open }) => {
      github.setQuota('graphql', { limit: 7200, remaining: 1 });
      const firstStop = new AbortController();
      const held = heldRequests();
      const interrupted = open({ signal: firstStop.signal }).send(
        'readRepository',
        async (read, options) => {
          await held.hold('interrupted', options);
          return read(options);
        }
      );
      await vi.waitFor(() => expect(held.started).toEqual(['interrupted']));
      firstStop.abort();
      expect(await interrupted).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });

      const reopened = open();
      await reopened.waitForCycle(stop.signal);

      expect(elapsed()).toBeGreaterThanOrEqual(14_400_000);
      expect((await reopened.send('readRepository', (read, options) => read(options))).ok).toBe(
        true
      );
    })
);

it.each([false, true])(
  'retains issue translation with an unrelated unavailable quota=%s',
  drivenAdapterIntegrationTests,
  async (unavailableResource) =>
    withGithub(async (host, stop, startedAt) => {
      if (unavailableResource) host.github.setQuota('code_search', { limit: 0 });
      host.github.createIssue({
        number: 577,
        title: 'Controlled issue',
        labels: ['ready-for-agent'],
      });
      let now = startedAt;
      const clock = {
        now: () => now,
        wait: async (milliseconds: number, signal: AbortSignal) => {
          signal.throwIfAborted();
          now += milliseconds;
        },
      };
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
        clock,
      });
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        send: requests.send,
      });
      expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({
        open: true,
        title: 'Controlled issue',
        blockers: [],
        blockersReady: true,
      });
      await requests.waitForCycle(stop.signal);
      expect(now - startedAt).toBeLessThan(1000);
      expect(requests.cycleReady()).toBe(true);
    })
);

it(
  'accounts for explicit GraphQL costs on every page across metadata and issue observations',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop, startedAt) => {
      let now = startedAt;
      const clock = {
        now: () => now,
        wait: async (delay: number, signal: AbortSignal) => {
          signal.throwIfAborted();
          now += delay;
        },
      };
      for (const resource of ['core', 'graphql'])
        host.github.setQuota(resource, { limit: 7200, remaining: 7199 });
      // One open issue on the second page of the Project.
      for (let closed = 0; closed < 100; closed++)
        host.github.addProjectItem(host.github.createIssue({ state: 'CLOSED' }));
      const open = host.github.createIssue();
      host.github.createIssue({ number: 577, labels: ['ready-for-agent'] });
      host.github.addProjectItem(open);
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
        clock,
      });
      const source = githubObservations(requests.send, () => Effect.succeed([]));
      expect(await Effect.runPromise(source.read())).toMatchObject({
        issues: [{ number: open }],
        pullRequests: [],
      });
      // Reads within a collection do not wait. Both pages contribute to the
      // next cycle's budget, alongside subsequent metadata hydration.
      expect(clock.now()).toBe(startedAt);
      await requests.waitForCycle(stop.signal);
      const afterMetadata = clock.now() - startedAt;
      expect(afterMetadata).toBeGreaterThanOrEqual(4000);
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        send: requests.send,
      });
      expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({ open: true });
      await requests.waitForCycle(stop.signal);
      expect(clock.now() - startedAt - afterMetadata).toBeGreaterThanOrEqual(2000);
    })
);

it(
  'evaluates each complete metadata collection once from its own facts',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host) => {
      for (const title of ['First issue', 'Second issue'])
        host.github.addProjectItem(host.github.createIssue({ title, labels: ['ready-for-agent'] }));
      let evaluations = 0;
      const source = githubObservations(
        sendTo(host.github.github),
        () => Effect.succeed([]),
        (facts) =>
          Effect.sync(() => {
            const verifiedAt = ++evaluations;
            return {
              ...facts,
              issues: facts.issues.map((issue) => ({
                ...issue,
                evaluation: { allowed: true, blockersReady: true, verifiedAt, prerequisites: [] },
              })),
            };
          })
      );
      const first = await Effect.runPromise(source.read());
      expect(first.issues.map((issue) => issue.evaluation?.verifiedAt)).toEqual([1, 1]);
      const second = await Effect.runPromise(source.read());
      expect(second.issues.map((issue) => issue.evaluation?.verifiedAt)).toEqual([2, 2]);
      expect(evaluations).toBe(2);
    })
);
