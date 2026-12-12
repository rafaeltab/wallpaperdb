import { Effect } from 'effect';
import childProcess from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  githubIssues,
  githubObservations,
  githubRebaseHosting,
  githubRequests,
} from '../src/index.js';
import { rebaseHostingContract } from '@wallpaperdb/factory-test-fixtures';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { sdkDriver } from '@wallpaperdb/github-tester';

async function withGithub(
  work: (
    host: Awaited<ReturnType<typeof protocol>>,
    stop: AbortController,
    startedAt: number
  ) => Promise<void>,
  startedAt = Date.now()
) {
  const host = await protocol({ github: { driver: sdkDriver(), now: startedAt } }),
    stop = new AbortController();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await work(host, stop, startedAt);
  } finally {
    stop.abort();
    vi.useRealTimers();
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}

it.each([false, true])(
  'keeps queued mutations serialized and cancellable: cancel=%s',
  drivenAdapterIntegrationTests,
  async (cancel) =>
    withGithub(async (host, stop) => {
      const caller = new AbortController();
      await host.nodeCommand(
        'gh',
        `
      const fs = require('node:fs'); const directory = ${JSON.stringify(host.directory)};
      if (process.argv[2] === 'issue') {
        console.log('{}');
      } else {
        const id = process.argv[4];
        fs.writeFileSync(directory + '/started-' + id, 'ready');
        const timer = setInterval(() => {
          if (!fs.existsSync(directory + '/release-' + id)) return;
          clearInterval(timer); console.log('{}');
        }, 10);
      }
    `
      );
      for (const resource of ['core', 'graphql']) host.github.setQuota(resource, { limit: 7200 });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const first = requests(['pr', 'edit', '1', '--body', 'Controlled mutation']);
      void first.catch(() => undefined);
      let second: Promise<unknown> | undefined;
      try {
        await vi.waitFor(async () =>
          expect(await readFile(`${host.directory}/started-1`, 'utf8')).toBe('ready')
        );
        let settled = false;
        second = requests(
          ['pr', 'edit', '2', '--body', 'Controlled mutation'],
          caller.signal
        ).finally(() => {
          settled = true;
        });
        void second.catch(() => undefined);
        expect(await requests(['issue', 'view', '581', '--json', 'number'])).toEqual({});
        await expect(readFile(`${host.directory}/started-2`)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        if (cancel) {
          caller.abort();
          await vi.waitFor(() => expect(settled).toBe(true), { timeout: 300, interval: 10 });
          await expect(second).rejects.toBeDefined();
          await expect(readFile(`${host.directory}/started-2`)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        }
        await writeFile(`${host.directory}/release-1`, 'release');
        await first;
        if (!cancel) {
          await vi.waitFor(
            async () => expect(await readFile(`${host.directory}/started-2`, 'utf8')).toBe('ready'),
            { timeout: 3000, interval: 20 }
          );
          await writeFile(`${host.directory}/release-2`, 'release');
          expect(await second).toEqual({});
        }
      } finally {
        stop.abort();
        await Promise.allSettled([first, second]);
        await requests.drain();
      }
    })
);

it(
  'runs bounded parallel reads within a cycle and retains its next-cycle budget across reopen',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        let now = startedAt;
        const waits: number[] = [];
        const clock = {
          now: () => now,
          wait: async (delay: number, signal: AbortSignal) => {
            signal.throwIfAborted();
            waits.push(delay);
            now += delay;
          },
        };
        await host.save({
          githubRate: { limit: 7200, remaining: 7000, reset: startedAt / 1000 + 3600 },
        });
        host.github.setQuota('graphql', { limit: 7200, remaining: 7000 });
        const open = () =>
          githubRequests({
            project: host.repository,
            github: host.github.github,
            directory: `${host.directory}/state`,
            signal: stop.signal,
            clock,
          });
        const requests = open();
        await Promise.all([
          requests(['issue', 'view', '577', '--json', 'number']),
          requests(['issue', 'view', '578', '--json', 'number']),
        ]);
        expect(waits).toEqual([]);
        expect(requests.cycleReady()).toBe(false);
        const reopened = open();
        expect(reopened.cycleReady()).toBe(false);
        await reopened.waitForCycle(stop.signal);
        expect(now - startedAt).toBeGreaterThanOrEqual(4000);
        expect(reopened.cycleReady()).toBe(true);
      },
      Date.UTC(2026, 10, 16, 12)
    )
);

it(
  'rechecks a refunded in-flight pagination estimate before granting the next quota turn',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        let now = startedAt;
        let wake: (() => void) | undefined;
        const clock = {
          now: () => now,
          wait: (delay: number, signal: AbortSignal) =>
            new Promise<void>((resolve, reject) => {
              const abort = () => reject(signal.reason);
              signal.addEventListener('abort', abort, { once: true });
              wake = () => {
                signal.removeEventListener('abort', abort);
                now += delay;
                resolve();
              };
            }),
        };
        await host.nodeCommand(
          'gh',
          `
      const fs = require('node:fs');
      const directory = ${JSON.stringify(host.directory)};
      const reset = ${startedAt / 1000 + 3600};
      fs.writeFileSync(directory + '/pagination-started', 'ready');
      const timer = setInterval(() => {
        if (!fs.existsSync(directory + '/pagination-release')) return;
        clearInterval(timer);
        console.error('< HTTP/2.0 200');
        console.error('< X-Ratelimit-Resource: core');
        console.error('< X-Ratelimit-Limit: 5000');
        console.error('< X-Ratelimit-Remaining: 4999');
        console.error('< X-Ratelimit-Reset: ' + reset);
        console.error('');
        console.log('[]');
      }, 10);
    `
        );
        host.github.setQuota('core', { limit: 5000 });
        const requests = githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
          clock,
        });
        const pagination = requests(['api', 'repos/rafaeltab/wallpaperdb/issues', '--paginate']);
        void pagination.catch(() => undefined);
        await vi.waitFor(async () =>
          expect(await readFile(`${host.directory}/pagination-started`, 'utf8')).toBe('ready')
        );
        let completed = false;
        const turn = requests.waitForCycle(stop.signal).then(() => {
          completed = true;
        });
        void turn.catch(() => undefined);
        await vi.waitFor(() => expect(wake).toBeDefined());
        await writeFile(`${host.directory}/pagination-release`, 'release');
        await pagination;
        for (let step = 0; step < 4 && !completed; step++) {
          await vi.waitFor(() => expect(!!wake || completed).toBe(true));
          const resume = wake;
          wake = undefined;
          resume?.();
          await Promise.resolve();
        }
        expect(completed).toBe(true);
        await turn;
        expect(now - startedAt).toBeGreaterThanOrEqual(1440);
        expect(now - startedAt).toBeLessThan(5000);
      },
      Date.UTC(2026, 10, 16, 12)
    )
);

it.each([
  { firstAt: 15_000, secondAt: undefined, debtUntil: 26_000 },
  { firstAt: 5_000, secondAt: 12_500, debtUntil: 24_500 },
])(
  'preserves uncertain parallel cost after elapsed refunds: $firstAt/$secondAt',
  drivenAdapterIntegrationTests,
  async ({ firstAt, secondAt, debtUntil }) =>
    withGithub(
      async (host, stop, startedAt) => {
        let now = startedAt;
        const reset = startedAt / 1000 + 3600;
        const clock = {
          now: () => now,
          wait: async (milliseconds: number, signal: AbortSignal) => {
            signal.throwIfAborted();
            now += milliseconds;
          },
        };
        await host.nodeCommand(
          'gh',
          `
      const fs = require('node:fs');
      const directory = ${JSON.stringify(host.directory)};
      const query = process.argv.find(arg => arg.startsWith('query='));
      const tag = query.match(/Case([ABC])/)[1];
      fs.writeFileSync(directory + '/ready-' + tag, 'ready');
      const timer = setInterval(() => {
        if (!fs.existsSync(directory + '/release-' + tag)) return;
        clearInterval(timer);
        console.error('< HTTP/2.0 200');
        console.error('< X-Ratelimit-Resource: graphql');
        console.error('< X-Ratelimit-Limit: 7200');
        console.error('< X-Ratelimit-Remaining: 7200');
        console.error('< X-Ratelimit-Reset: ${reset}');
        console.error('');
        console.log(JSON.stringify({ data: { factoryRateLimit: {
          cost:1, limit:7200, remaining:7200, resetAt:new Date(${reset} * 1000).toISOString()
        }, viewer:{login:'controlled'} } }));
      }, 10);
    `
        );
        host.github.setQuota('graphql', { limit: 7200 });
        const config = {
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
          clock,
        };
        const requests = githubRequests(config);
        const pending: { tag: string; abort: AbortController; result: Promise<unknown> }[] = [];
        try {
          for (const tag of secondAt === undefined ? ['A', 'B'] : ['A', 'B', 'C']) {
            if (tag === 'B' && secondAt === undefined) now = startedAt + firstAt;
            const abort = new AbortController();
            const result = requests(
              ['api', 'graphql', '-f', `query=query Case${tag} { viewer { login } }`],
              abort.signal
            );
            void result.catch(() => undefined);
            pending.push({ tag, abort, result });
            await vi.waitFor(async () =>
              expect(await readFile(`${host.directory}/ready-${tag}`, 'utf8')).toBe('ready')
            );
          }
          now = startedAt + firstAt;
          await writeFile(`${host.directory}/release-A`, 'release');
          await pending[0]?.result;
          if (secondAt !== undefined) {
            now = startedAt + secondAt;
            await writeFile(`${host.directory}/release-B`, 'release');
            await pending[1]?.result;
          }
          const uncertain = pending.at(-1);
          if (!uncertain) throw new Error('Missing held request');
          uncertain.abort.abort();
          await expect(uncertain.result).rejects.toBeDefined();
          const reopened = githubRequests(config);
          await reopened.waitForCycle(stop.signal);
          expect(now - startedAt).toBe(debtUntil);
        } finally {
          for (const item of pending) item.abort.abort();
          await Promise.allSettled(pending.map((item) => item.result));
          await requests.drain();
        }
      },
      Date.UTC(2026, 10, 7, 12)
    )
);

it(
  'bounds parallel reads and reserves request capacity for work while background reads wait',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      await host.nodeCommand(
        'gh',
        `
      const fs = require('node:fs'); const args = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(host.directory)} + '/started-' + args[2], 'started');
      const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(host.directory)} + '/reads-release')) { clearInterval(timer); console.log('{}'); } }, 10);
    `
      );
      host.github.setQuota('graphql', { limit: 5000 });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const first = requests(['issue', 'view', '577', '--json', 'number'], undefined, 'background');
      const second = requests(
        ['issue', 'view', '578', '--json', 'number'],
        undefined,
        'background'
      );
      const queuedBackground = requests(
        ['issue', 'view', '579', '--json', 'number'],
        undefined,
        'background'
      );
      const work = [900, 901, 902].map((n) =>
        requests(['issue', 'view', String(n), '--json', 'number'])
      );
      void first.catch(() => undefined);
      void second.catch(() => undefined);
      try {
        await vi.waitFor(
          async () => {
            expect(await readFile(`${host.directory}/started-577`, 'utf8')).toBe('started');
            expect(await readFile(`${host.directory}/started-578`, 'utf8')).toBe('started');
            expect(await readFile(`${host.directory}/started-900`, 'utf8')).toBe('started');
            expect(await readFile(`${host.directory}/started-901`, 'utf8')).toBe('started');
          },
          { timeout: 2000, interval: 20 }
        );
        await expect(readFile(`${host.directory}/started-579`)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(readFile(`${host.directory}/started-902`)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        await writeFile(`${host.directory}/reads-release`, 'release');
        await Promise.all([first, second, queuedBackground, ...work]);
      }
    })
);

it(
  'cancels one caller during shared quota discovery without cancelling another caller',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      let answerDiscovery = () => {};
      const discoveryAnswered = new Promise<void>((resolve) => {
        answerDiscovery = resolve;
      });
      let discovering = false;
      const caller = new AbortController();
      const requests = githubRequests({
        project: host.repository,
        github: {
          ...host.github.github,
          readRateLimit: async (options) => {
            discovering = true;
            await discoveryAnswered;
            return host.github.github.readRateLimit(options);
          },
        },
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const first = requests(['issue', 'view', '577', '--json', 'number'], caller.signal);
      let cancelled = false;
      const observed = first.catch(() => {
        cancelled = true;
      });
      const second = requests(['issue', 'view', '578', '--json', 'number']);
      void second.catch(() => undefined);
      try {
        await vi.waitFor(() => expect(discovering).toBe(true), { timeout: 2000, interval: 20 });
        caller.abort();
        await vi.waitFor(() => expect(cancelled).toBe(true), { timeout: 1000, interval: 20 });
      } finally {
        answerDiscovery();
        await observed;
        await second;
      }
      expect(
        host.github.requests().filter(({ operation }) => operation === 'readRateLimit')
      ).toHaveLength(1);
    })
);

it.each([
  {
    args: ['issue', 'create'],
    error: 'Unsupported budgeted GitHub operation',
    discovery: [],
  },
  {
    args: ['issue', 'view', '577', '--json', 'unsupported'],
    error: 'Unaccounted GitHub CLI selection',
    discovery: [],
  },
  {
    args: ['api', 'graphql'],
    error: 'Explicit GraphQL query required',
    discovery: ['readRateLimit'],
  },
  {
    args: ['api', 'graphql', '-f', 'query=mutation { viewer { login } }'],
    error: 'Unsupported GraphQL quota selection',
    discovery: ['readRateLimit'],
  },
  {
    args: ['api', 'graphql', '-f', 'query=query { factoryRateLimit: viewer { login } }'],
    error: 'Unsupported GraphQL quota selection',
    discovery: ['readRateLimit'],
  },
])(
  'preserves provider call order when rejecting $args',
  drivenAdapterIntegrationTests,
  async ({ args, error, discovery }) =>
    withGithub(async (host, stop) => {
      await writeFile(`${host.directory}/calls.jsonl`, '');
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });

      await expect(requests(args)).rejects.toThrow(error);
      expect((await host.calls()).filter((call) => call.binary === 'gh')).toEqual([]);
      expect(host.github.requests().map(({ operation }) => operation)).toEqual(discovery);
    })
);

it.each([
  {
    stderr: '',
    errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
    diagnostic: 'rate-limit',
    status: 200,
    limited: true,
  },
  {
    stderr: '',
    errors: [
      ...Array.from({ length: 16 }, () => ({
        type: 'CONTROLLED_ERROR',
        message: 'Controlled GraphQL failure',
      })),
      { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
    ],
    diagnostic: 'rate-limit outside the diagnostic sample',
    diagnostics: ['graphql', 'rate-limit'],
    status: 200,
    limited: true,
  },
  { stderr: 'gh: authentication failed', diagnostic: 'authentication' },
  {
    stderr: 'gh: To get started with GitHub CLI, please run: gh auth login',
    diagnostic: 'authentication',
  },
  {
    stderr: 'error connecting to api.github.com: lookup api.github.com: no such host',
    diagnostic: 'dns',
  },
  {
    stderr:
      'Post "https://api.github.com/graphql": tls: failed to verify certificate: x509: certificate signed by unknown authority',
    diagnostic: 'tls',
  },
  { stderr: 'gh: connection refused', diagnostic: 'connection' },
  {
    stderr: '',
    errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
    diagnostic: 'permissions',
  },
  {
    stderr: '',
    errors: [{ message: "Field 'unavailable' doesn't exist on type 'Repository'" }],
    diagnostic: 'graphql-schema',
  },
  { stderr: 'gh: unrecognized controlled failure', diagnostic: 'unclassified-provider-error' },
])(
  'preserves a safe $diagnostic cause through the budgeted GitHub adapter',
  drivenAdapterIntegrationTests,
  async (failure) =>
    withGithub(async (host, stop) => {
      const secret = 'controlled-credential-that-must-not-be-recorded';
      await host.nodeCommand(
        'gh',
        `
      if (${JSON.stringify(failure.status ?? null)} !== null) {
        console.error('< HTTP/2.0 ${failure.status ?? 200}');
        console.error('< X-Ratelimit-Resource: graphql');
        console.error('< X-Ratelimit-Limit: 5000');
        console.error('< X-Ratelimit-Remaining: 4900');
        console.error('< X-Ratelimit-Reset: ' + (Math.ceil(Date.now()/1000)+3600));
        console.error('');
      }
      console.error('> Authorization: Bearer ${secret}');
      console.error(JSON.stringify({ debugBody: ${JSON.stringify(secret)} }));
      console.error(${JSON.stringify(`${failure.stderr} ${secret}`)});
      console.log(JSON.stringify(${JSON.stringify({ errors: failure.errors?.map((error) => ({ ...error, message: `${error.message} ${secret}` })) })}));
      process.exitCode = ${failure.errors ? 0 : 1};
    `
      );
      host.github.setQuota('graphql', { limit: 5000 });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const pending = requests(['api', 'graphql', '-f', 'query=query { viewer { login } }']);
      await expect(pending).rejects.toMatchObject({
        message: 'GitHub request failed',
        cause: {
          diagnostics: failure.diagnostics ?? [failure.diagnostic],
          rateLimited: failure.limited ?? false,
        },
      });
      const error = await pending.catch((cause) => cause);
      expect(inspect(error, { depth: null })).not.toContain(secret);
      if (failure.status === 200)
        expect(error).toMatchObject({
          cause: { responses: [{ status: 200, resource: 'graphql', remaining: 4900 }] },
        });
    })
);

it(
  'retains only valid rate headers from each response in GitHub failure evidence',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(startedAt);
        const reset = 2_000_000_000;
        const retryAfter = 'x'.repeat(128);
        const stderr = [
          '< HTTP/2.0 200',
          '< x-RateLimit-Resource: graphql  ',
          '< X-Ratelimit-Remaining: 4900',
          `< X-Ratelimit-Reset: ${reset}`,
          '< X-Ratelimit-Remaining: 1e4',
          '< X-Ratelimit-Reset: 9007199254740992',
          '',
          '< X-Ratelimit-Remaining: 0',
          '< HTTP/2.0 429',
          `< Retry-After:  ${retryAfter}y  `,
        ].join('\n');
        await host.nodeCommand(
          'gh',
          `
      process.stderr.write(${JSON.stringify(stderr)});
      process.exitCode = 1;
    `
        );
        host.github.setQuota('graphql', { limit: 5000 });
        const requests = githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
        });
        await expect(
          requests(['api', 'graphql', '-f', 'query=query { viewer { login } }'])
        ).rejects.toMatchObject({
          message: 'GitHub request failed',
          cause: {
            responses: [
              {
                status: 200,
                resource: 'graphql',
                remaining: 4900,
                reset: 2_000_000_000_000,
                retryAfter: undefined,
              },
              {
                status: 429,
                resource: undefined,
                remaining: undefined,
                reset: undefined,
                retryAfter,
              },
            ],
          },
        });
      },
      Date.UTC(2026, 0, 1)
    )
);

it(
  'retains successful GitHub output when stderr contains diagnostic-looking text',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      await host.nodeCommand(
        'gh',
        `
      console.error('gh: authentication failed in an unrelated diagnostic example');
      console.log(JSON.stringify({ data: { viewer: { login: 'controlled' } } }));
    `
      );
      host.github.setQuota('graphql', { limit: 5000 });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      expect(await requests(['api', 'graphql', '-f', 'query=query { viewer { login } }'])).toEqual({
        data: { viewer: { login: 'controlled' } },
      });
    })
);

it.each([false, true])(
  'retains issue translation with an unrelated unavailable quota=%s',
  drivenAdapterIntegrationTests,
  async (unavailableResource) =>
    withGithub(async (host, stop, startedAt) => {
      if (unavailableResource) host.github.setQuota('code_search', { limit: 0 });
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
      const issues = githubIssues({ project: host.repository, base: host.base }, requests);
      expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({
        open: true,
        title: 'Controlled issue',
        blockers: [],
        blockersReady: true,
      });
      expect(await host.calls()).toContainEqual(
        expect.objectContaining({
          binary: 'gh',
          args: expect.arrayContaining(['issue', 'view', '577']),
        })
      );
      await requests.waitForCycle(stop.signal);
      expect(now - startedAt).toBeLessThan(1000);
      expect(requests.cycleReady()).toBe(true);
    })
);

it.each([
  { coreKnown: false, mutation: true },
  { coreKnown: true, mutation: true },
  { coreKnown: true, mutation: false },
])(
  'retains reserved and observed resource cost across reopen: core=$coreKnown mutation=$mutation',
  drivenAdapterIntegrationTests,
  async ({ coreKnown, mutation }) =>
    withGithub(
      async (host, stop, startedAt) => {
        let now = startedAt;
        const reset = startedAt / 1000 + 3600;
        const clock = {
          now: () => now,
          wait: async (milliseconds: number, signal: AbortSignal) => {
            signal.throwIfAborted();
            now += milliseconds;
          },
        };
        await host.nodeCommand(
          'gh',
          `
      for (const resource of ${JSON.stringify(coreKnown ? ['graphql', 'core'] : ['graphql'])}) {
        console.error('< HTTP/2.0 200');
        console.error('< X-Ratelimit-Resource: ' + resource);
        console.error('< X-Ratelimit-Limit: ' + (resource === 'core' ? 20 : 7200));
        console.error('< X-Ratelimit-Remaining: ' + (resource === 'core' ? 20 : 7200));
        console.error('< X-Ratelimit-Reset: ${reset}');
        console.error('');
      }
      console.log('{}');
    `
        );
        host.github.setQuota('graphql', { limit: 7200 });
        host.github.setQuota('core', { limit: 20 });
        const config = {
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
          clock,
        };
        await githubRequests(config)(
          mutation
            ? ['pr', 'edit', '999', '--body', 'Controlled mutation']
            : ['pr', 'view', '999', '--json', 'number']
        );
        const reopened = githubRequests(config);
        await reopened.waitForCycle(stop.signal);
        expect(now - startedAt).toBe(coreKnown ? 360_000 : 720_000);
      },
      Date.UTC(2026, 10, 7, 12)
    )
);

it(
  'backs off exponentially for CLI GraphQL throttling reported with HTTP 200',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      const startedAt = Date.now();
      let now = startedAt;
      const clock = {
        now: () => now,
        wait: async (milliseconds: number, signal: AbortSignal) => {
          signal.throwIfAborted();
          now += milliseconds;
        },
      };
      const issues = githubIssues(
        { project: host.repository, base: host.base },
        githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
          clock,
        })
      );
      await host.save({ githubRate: { limited: true } });
      await expect(Effect.runPromise(issues.inspect(577))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await expect(Effect.runPromise(issues.inspect(577))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await host.save({ githubRate: { limited: false } });
      expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({ open: true });
      expect(clock.now() - startedAt).toBe(180_000);
    })
);

it.each([429, 503])(
  'waits for the provider %s retry deadline before another request arrives',
  drivenAdapterIntegrationTests,
  async (status) =>
    withGithub(async (host, stop) => {
      await host.save({ githubRate: { status, retryAfter: '2' } });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const issues = githubIssues({ project: host.repository, base: host.base }, requests);
      await expect(Effect.runPromise(issues.inspect(577))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await host.save({ githubRate: { status: 200 } });
      expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({
        open: true,
        blockersReady: true,
      });
      const received = await host.githubRequests();
      expect(received[1].at - received[0].at).toBeGreaterThanOrEqual(2000);
    })
);

it.each([
  { resetSeconds: 2, retrySeconds: 120 },
  { resetSeconds: 120, retrySeconds: 2 },
])(
  'retains the later exhausted-quota or retry deadline across reopen: %j',
  drivenAdapterIntegrationTests,
  async ({ resetSeconds, retrySeconds }) =>
    withGithub(async (host, stop) => {
      const startedAt = Date.UTC(2026, 10, 7, 12);
      let now = startedAt;
      const clock = {
        now: () => now,
        wait: async (delay: number, signal: AbortSignal) => {
          signal.throwIfAborted();
          now += delay;
        },
      };
      const reopen = () =>
        githubIssues(
          { project: host.repository, base: host.base },
          githubRequests({
            project: host.repository,
            github: host.github.github,
            directory: `${host.directory}/state`,
            signal: stop.signal,
            clock,
          })
        );
      await host.save({
        githubRate: {
          status: 429,
          retryAfter: String(retrySeconds),
          limit: 7200,
          remaining: 0,
          reset: startedAt / 1000 + resetSeconds,
        },
      });
      await expect(Effect.runPromise(reopen().inspect(577))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await host.save({
        githubRate: { limit: 7200, remaining: 7199, reset: startedAt / 1000 + 3600 },
      });
      expect(await Effect.runPromise(reopen().inspect(577))).toMatchObject({ open: true });
      expect(clock.now() - startedAt).toBeGreaterThanOrEqual(120_000);
    })
);

it(
  'cancels a queued GitHub read during provider backoff without dispatching it',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      const now = Date.UTC(2026, 10, 7);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      await host.save({ githubRate: { status: 429, retryAfter: '2' } });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const issues = githubIssues({ project: host.repository, base: host.base }, requests);
      await expect(Effect.runPromise(issues.inspect(577))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      const count = (await host.calls()).filter((call) => call.binary === 'gh').length;
      await host.save({ githubRate: { status: 200 } });
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(now);
      let settled = false;
      const pending = Effect.runPromise(issues.inspect(577));
      const observed = pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await vi.advanceTimersByTimeAsync(1999);
      expect(settled).toBe(false);
      expect((await host.calls()).filter((call) => call.binary === 'gh')).toHaveLength(count);
      stop.abort();
      await expect(pending).rejects.toMatchObject({ _tag: 'Unavailable' });
      await observed;
    })
);

it.each([
  // One inspection issues the issue view, native dependencies and the project status read.
  { name: 'half of the reported quota', remaining: 7199, gap: 3000, virtualTime: false },
  { name: 'additional shared-account pressure', remaining: 3600, gap: 6000, virtualTime: true },
])(
  'paces the next cycle for $name',
  drivenAdapterIntegrationTests,
  async ({ remaining, gap, virtualTime }) =>
    withGithub(
      async (host, stop, startedAt) => {
        if (virtualTime) {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(startedAt);
        }
        await host.save({
          githubRate: {
            limit: 7200,
            remaining,
            reset: Math.ceil((Date.now() + 3_600_000) / 1000),
          },
        });
        for (const resource of ['core', 'graphql'])
          host.github.setQuota(resource, { limit: 7200, remaining });
        const requests = githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
        });
        const issues = githubIssues({ project: host.repository, base: host.base }, requests);
        const issueViews = async () =>
          (await host.githubRequests()).filter(
            (call) => call.args[0] === 'issue' && call.args[1] === 'view'
          );
        await Effect.runPromise(issues.inspect(577));
        if (virtualTime) {
          // Drive only the quota wait. Both gh requests keep their real timeout.
          vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
          let releasedAt: number | undefined;
          const nextCycle = requests.waitForCycle(stop.signal).then(() => {
            releasedAt = Date.now();
          });
          void nextCycle.catch(() => undefined);
          await vi.advanceTimersByTimeAsync(gap - 1);
          expect(requests.cycleReady()).toBe(false);
          expect(releasedAt).toBeUndefined();
          expect((await issueViews()).map((call) => call.args[2])).toEqual(['577']);
          await vi.advanceTimersByTimeAsync(1);
          expect(releasedAt).toBe(startedAt + gap);
          await nextCycle;
          vi.useFakeTimers({ toFake: ['Date'] });
        } else {
          await requests.waitForCycle(stop.signal);
        }
        await Effect.runPromise(issues.inspect(578));
        const views = await issueViews();
        expect(views.map((call) => call.args[2])).toEqual(['577', '578']);
        if (!virtualTime) expect(views[1].at - views[0].at).toBeGreaterThanOrEqual(gap);
      },
      virtualTime ? Date.UTC(2026, 10, 7) : undefined
    )
);

it(
  'retains provider backoff when the GitHub request owner is reopened',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(startedAt);
        const firstStop = new AbortController();
        host.github.failNextRequest(
          { kind: 'secondary-rate-limit', retryAfterSeconds: 2 },
          { operation: 'readRateLimit' }
        );
        const first = githubIssues(
          { project: host.repository, base: host.base },
          githubRequests({
            project: host.repository,
            github: host.github.github,
            directory: `${host.directory}/state`,
            signal: firstStop.signal,
          })
        );
        try {
          await expect(Effect.runPromise(first.inspect(577))).rejects.toMatchObject({
            _tag: 'Unavailable',
          });
        } finally {
          firstStop.abort();
        }
        const requests = githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
        });
        const reopened = githubIssues({ project: host.repository, base: host.base }, requests);
        const discoveries = () =>
          host.github.requests().filter(({ operation }) => operation === 'readRateLimit');
        const spawn = vi.spyOn(childProcess, 'spawn');
        syncBuiltinESMExports();
        try {
          vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
          const pending = Effect.runPromise(reopened.inspect(577));
          void pending.catch(() => undefined);
          await vi.advanceTimersByTimeAsync(1999);
          expect(requests.cycleReady()).toBe(false);
          expect(spawn.mock.calls.map(([command]) => command)).not.toContain('gh');
          expect(discoveries()).toHaveLength(1);

          // Restore the real CLI watchdog before the resumed request can spawn its subprocess.
          vi.advanceTimersByTime(1);
          vi.useFakeTimers({ toFake: ['Date'] });
          expect(Date.now()).toBe(startedAt + 2000);
          expect(requests.cycleReady()).toBe(true);
          expect(await pending).toMatchObject({ open: true });
          expect(discoveries().map(({ failure }) => failure?.kind ?? null)).toEqual([
            'secondary-rate-limit',
            null,
          ]);
          expect((await host.githubRequests())[0].args.slice(0, 3)).toEqual([
            'issue',
            'view',
            '577',
          ]);
        } finally {
          spawn.mockRestore();
          syncBuiltinESMExports();
        }
      },
      Date.UTC(2026, 10, 7)
    )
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
      await host.save({
        githubRate: {
          limit: 7200,
          remaining: 7199,
          reset: Math.ceil((startedAt + 3_600_000) / 1000),
          cost: 3,
        },
        planning: {
          candidates: [],
          issues: [
            {
              number: 577,
              title: 'Controlled issue',
              body: '',
              state: 'OPEN',
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
              author: { login: 'rafaeltab' },
              labels: [],
              comments: [],
            },
          ],
          projectPages: [
            {
              data: {
                user: {
                  projectV2: {
                    id: 'P7',
                    items: {
                      nodes: [
                        {
                          id: 'I577',
                          updatedAt: '2026-11-13T00:00:00Z',
                          isArchived: false,
                          content: {
                            __typename: 'Issue',
                            number: 577,
                            state: 'OPEN',
                            url: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
                            updatedAt: '2026-11-13T00:00:00Z',
                          },
                        },
                      ],
                      pageInfo: { hasNextPage: true, endCursor: 'next' },
                    },
                  },
                },
              },
            },
            {
              data: {
                user: {
                  projectV2: {
                    id: 'P7',
                    items: {
                      nodes: [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            },
          ],
        },
      });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
        clock,
      });
      let previousPaginated = false;
      let waitAfterPages: number | undefined;
      const metadata = async (args: string[], signal?: AbortSignal) => {
        const before = clock.now();
        const value = await requests(args, signal);
        if (previousPaginated) waitAfterPages = clock.now() - before;
        previousPaginated = args.includes('--paginate');
        return value;
      };
      const source = githubObservations(
        host.repository,
        () => Effect.succeed([]),
        undefined,
        metadata
      );
      expect(await Effect.runPromise(source.read())).toMatchObject({
        issues: [{ number: 577 }],
        pullRequests: [],
      });
      // Reads within a collection do not wait. Both pages contribute to the
      // next cycle's budget, alongside subsequent metadata hydration.
      expect(waitAfterPages).toBe(0);
      await requests.waitForCycle(stop.signal);
      const afterMetadata = clock.now() - startedAt;
      expect(afterMetadata).toBeGreaterThanOrEqual(3000);
      const issues = githubIssues({ project: host.repository, base: host.base }, requests);
      expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({ open: true });
      await requests.waitForCycle(stop.signal);
      expect(clock.now() - startedAt - afterMetadata).toBeGreaterThanOrEqual(2000);
    })
);

it(
  'waits through primary exhaustion and obtains usable quota after the reset',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        const reset = startedAt / 1000 + 2;
        let now = startedAt;
        const clock = {
          now: () => now,
          wait: async (delay: number, signal: AbortSignal) => {
            signal.throwIfAborted();
            now += delay;
            host.github.advanceTime(delay);
            if (now >= reset * 1000)
              await host.save({
                githubRate: {
                  limit: 7200,
                  remaining: 7199,
                  reset: Math.ceil((now + 3_600_000) / 1000),
                },
              });
          },
        };
        await host.save({ githubRate: { limit: 7200, remaining: 0, reset } });
        for (const resource of ['core', 'graphql'])
          host.github.setQuota(resource, { limit: 7200, remaining: 0, windowSeconds: 2 });
        const issues = githubIssues(
          { project: host.repository, base: host.base },
          githubRequests({
            project: host.repository,
            github: host.github.github,
            directory: `${host.directory}/state`,
            signal: stop.signal,
            clock,
          })
        );
        expect(await Effect.runPromise(issues.inspect(577))).toMatchObject({ open: true });
        expect(clock.now()).toBeGreaterThanOrEqual(reset * 1000 + 1000);
      },
      Math.ceil(Date.now() / 1000) * 1000
    )
);

it.each([
  { name: 'exhausted primary quota', remaining: 0, status: 200, retryAfter: undefined },
  { name: 'low primary quota', remaining: 1, status: 200, retryAfter: undefined },
  { name: 'longer secondary backoff', remaining: 0, status: 429, retryAfter: '7200' },
])(
  'refreshes completed-response pacing after reopening with $name',
  drivenAdapterIntegrationTests,
  async (response) =>
    withGithub(
      async (host, stop, startedAt) => {
        const reset = startedAt + 3_600_000;
        let now = startedAt;
        const clock = {
          now: () => now,
          wait: async (delay: number, signal: AbortSignal) => {
            signal.throwIfAborted();
            now += delay;
          },
        };
        const reportQuota = (remaining: number) => {
          for (const resource of ['core', 'graphql'])
            host.github.setQuota(resource, { limit: 7200, remaining });
        };
        const open = () => {
          const requests = githubRequests({
            project: host.repository,
            github: host.github.github,
            directory: `${host.directory}/state`,
            signal: stop.signal,
            clock,
          });
          return {
            requests,
            issues: githubIssues({ project: host.repository, base: host.base }, requests),
          };
        };
        await host.save({
          githubRate: { limit: 7200, remaining: 7199, reset: reset / 1000 },
        });
        reportQuota(7199);
        const first = open();
        expect(await Effect.runPromise(first.issues.inspect(577))).toMatchObject({ open: true });
        await host.save({
          githubRate: {
            limit: 7200,
            remaining: response.remaining,
            reset: reset / 1000,
            status: response.status,
            retryAfter: response.retryAfter,
          },
        });
        reportQuota(response.remaining);
        const completed = Effect.runPromise(first.issues.inspect(578));
        // Exhausting the window mid-inspection defers its project status read past the reset.
        if (response.status === 200 && response.remaining > 0)
          expect(await completed).toMatchObject({ open: true });
        else await expect(completed).rejects.toMatchObject({ _tag: 'Unavailable' });
        const expectedAt = response.retryAfter ? now + 7_200_000 : reset + 1000;
        const reopened = open();
        await reopened.requests.waitForCycle(stop.signal);
        expect(clock.now()).toBeGreaterThanOrEqual(expectedAt);
        expect(clock.now()).toBeLessThanOrEqual(expectedAt + 1000);
        if (now >= reset) {
          await host.save({
            githubRate: {
              limit: 7200,
              remaining: 7199,
              reset: Math.ceil((now + 3_600_000) / 1000),
            },
          });
          host.github.advanceTime(now - startedAt);
        }
        expect(await Effect.runPromise(reopened.issues.inspect(579))).toMatchObject({ open: true });
        expect(
          host.github.requests().filter(({ operation }) => operation === 'readRateLimit')
          // The deferred project status read rediscovers quota once after the exhausted window.
        ).toHaveLength(response.status === 200 && response.remaining === 0 ? 3 : 2);
      },
      Date.UTC(2026, 10, 7, 12)
    )
);

it(
  'retains an interrupted request reservation beyond its quota reset after reopening',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        const originalProtocol = await readFile(`${host.directory}/commands/gh.mjs`, 'utf8'),
          firstStop = new AbortController();
        let now = startedAt;
        const clock = {
          now: () => now,
          wait: async (delay: number, signal: AbortSignal) => {
            signal.throwIfAborted();
            now += delay;
          },
        };
        await host.nodeCommand(
          'gh',
          `
      const { writeFileSync } = require('node:fs');
      writeFileSync(${JSON.stringify(`${host.directory}/reserved-read-ready`)}, 'ready');
      setInterval(() => {}, 1000);
      `
        );
        host.github.setQuota('graphql', { limit: 7200, remaining: 1 });
        const first = githubIssues(
          { project: host.repository, base: host.base },
          githubRequests({
            project: host.repository,
            github: host.github.github,
            directory: `${host.directory}/state`,
            signal: AbortSignal.any([firstStop.signal, stop.signal]),
            clock,
          })
        );
        const interrupted = Effect.runPromise(first.inspect(577));
        void interrupted.catch(() => undefined);
        try {
          await vi.waitFor(
            async () =>
              expect(await readFile(`${host.directory}/reserved-read-ready`, 'utf8')).toBe('ready'),
            { timeout: 5000, interval: 20 }
          );
        } finally {
          firstStop.abort();
          await expect(interrupted).rejects.toMatchObject({ _tag: 'Unavailable' });
        }
        await host.nodeCommand('gh', originalProtocol, { module: true });
        const reopenedRequests = githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
          clock,
        });
        await reopenedRequests.waitForCycle(stop.signal);
        expect(clock.now()).toBeGreaterThanOrEqual(startedAt + 14_400_000);
        await host.save({
          githubRate: {
            limit: 7200,
            remaining: 7199,
            reset: Math.ceil((now + 3_600_000) / 1000),
          },
        });
        host.github.advanceTime(now - startedAt);
        const reopened = githubIssues(
          { project: host.repository, base: host.base },
          reopenedRequests
        );
        expect(await Effect.runPromise(reopened.inspect(578))).toMatchObject({ open: true });
      },
      Date.UTC(2026, 10, 7, 12)
    )
);

it(
  'serves admitted work before queued background collections when a slot opens',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      await host.nodeCommand(
        'gh',
        `
      const fs = require('node:fs'); const directory = ${JSON.stringify(host.directory)};
      const id = process.argv[4];
      fs.writeFileSync(directory + '/started-' + id, 'ready');
      const timer = setInterval(() => {
        if (!fs.existsSync(directory + '/release-' + id)) return;
        clearInterval(timer); console.log('{}');
      }, 10);
    `
      );
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const request = (id: string, priority: 'work' | 'background') => {
        const pending = requests(['issue', 'view', id], undefined, priority);
        void pending.catch(() => undefined);
        return pending;
      };
      const started = async (id: string) =>
        vi.waitFor(
          async () =>
            expect(await readFile(`${host.directory}/started-${id}`, 'utf8')).toBe('ready'),
          { timeout: 5000, interval: 20 }
        );
      // Occupy every shared slot, including both background slots, before queuing
      // the competitors. Child-process startup order is not dispatch order.
      const active = [
        request('background-1', 'background'),
        request('background-2', 'background'),
        request('work-1', 'work'),
        request('work-2', 'work'),
      ];
      await Promise.all(['background-1', 'background-2', 'work-1', 'work-2'].map(started));
      const background = request('background-3', 'background');
      const work = request('work-3', 'work');
      await writeFile(`${host.directory}/release-background-1`, 'continue');
      await started('work-3');
      await expect(
        readFile(`${host.directory}/started-background-3`, 'utf8')
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await Promise.all(
        ['background-2', 'background-3', 'work-1', 'work-2', 'work-3'].map((id) =>
          writeFile(`${host.directory}/release-${id}`, 'continue')
        )
      );
      await Promise.all([...active, background, work]);
    })
);

it(
  'evaluates each complete metadata collection once from its own facts',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host) => {
      await host.save({
        planning: {
          candidates: [577, 578],
          issues: [577, 578].map((number) => ({
            number,
            title: `Issue ${number}`,
            body: '',
            state: 'OPEN',
            url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
            author: { login: 'rafaeltab' },
            labels: [{ name: 'ready-for-agent' }],
            comments: [],
          })),
          openPulls: [],
        },
      });
      let evaluations = 0;
      const source = githubObservations(
        host.repository,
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

function withRebaseHosting(
  exercise: (
    hosting: ReturnType<typeof githubRebaseHosting>,
    fixture: { hideEarlierHistory: () => Promise<void>; retargetDuringPacing: () => void }
  ) => Promise<void>
) {
  return withGithub(async (host, stop) => {
    const incompleteHistory = host.directory + '/incomplete-target-history';
    await host.nodeCommand(
      'gh',
      `
      const fs = require('node:fs');
      const target = ${JSON.stringify(host.directory + '/rebase-target')};
      const incomplete = ${JSON.stringify(incompleteHistory)};
      const [, , noun, operation, number, ...args] = process.argv;
      const baseRefName = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : 'release/2.0+hotfix';
      if (noun === 'api' && operation === 'repos/rafaeltab/wallpaperdb/pulls/42' &&
          number === '--method' && args.includes('PATCH')) {
        fs.writeFileSync(target, args.find(arg => arg.startsWith('base=')).slice(5));
        console.log('{}');
      } else if (noun === 'api' && operation === 'graphql' &&
          args.some(arg => arg.includes('query FactoryRebaseWrite'))) {
        const prefix = 'qualified=refs/heads/';
        const target = args.find(arg => arg.startsWith(prefix)).slice(prefix.length);
        const topic = args.includes('topic=42') ? {
          number: 42, state: 'OPEN', isCrossRepository: false,
          headRefName: 'topic+checks', headRefOid: 'a'.repeat(40), baseRefName,
        } : null;
        const missingDestination = args.includes('destination=1042');
        console.log(JSON.stringify({ data: { repository: {
          topic,
          target: ['release/2.0+hotfix', 'main'].includes(target) ? { target: { oid: 'b'.repeat(40) } } : null,
          ...(args.includes('withDestination=true') ? { destination: missingDestination ? null : {
            number: 43, state: 'OPEN', isCrossRepository: false,
            headRefName: baseRefName, headRefOid: 'b'.repeat(40),
          } } : {}),
        } }, ...(topic === null || missingDestination
          ? { errors: [{ type: 'NOT_FOUND', message: 'Could not resolve pull request' }] } : {}) }));
        if (topic === null || missingDestination) process.exitCode = 1;
      } else if (noun === 'api' && operation === 'graphql' && args.includes('number=42')) {
        const hasPreviousPage = fs.existsSync(incomplete);
        const forcePush = (digit) => ({
          __typename: 'BaseRefForcePushedEvent',
          ref: { prefix: 'refs/heads/', name: 'release/2.0+hotfix' },
          beforeCommit: { oid: digit.repeat(40) },
        });
        console.log(JSON.stringify({ data: { repository: { pullRequest: {
          number: 42, state: 'OPEN', headRefOid: 'a'.repeat(40),
          baseRefName, baseRefOid: 'b'.repeat(40),
          timelineItems: {
            pageInfo: { hasPreviousPage },
            nodes: [
              forcePush('e'),
              ...(hasPreviousPage ? [] : [{ __typename: 'BaseRefChangedEvent' }]),
              forcePush('f'),
            ],
          },
        } } } }));
      } else if (noun === 'pr' && operation === 'view' && number === '42' &&
        args[args.indexOf('--repo') + 1] === 'rafaeltab/wallpaperdb') {
          const values = {
            number: 42, url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
            state: 'OPEN', isCrossRepository: false, headRefName: 'topic+checks',
            headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40),
            baseRefName,
            statusCheckRollup: [],
          };
          const fields = args[args.indexOf('--json') + 1].split(',');
          console.log(JSON.stringify(Object.fromEntries(fields.map(field => [field, values[field]]))));
      } else if (noun === 'pr' && operation === 'view' && number === '1042') {
        process.exitCode = 1;
      } else {
        process.exitCode = 1;
      }
    `
    );
    for (const resource of ['core', 'graphql']) host.github.setQuota(resource, { limit: 7200 });
    let now = Date.now();
    let retargetDuringPacing = false;
    const requests = githubRequests({
      project: host.repository,
      github: host.github.github,
      directory: host.directory + '/state',
      signal: stop.signal,
      clock: {
        now: () => now,
        wait: async (delay) => {
          now += delay;
          if (retargetDuringPacing) await writeFile(host.directory + '/rebase-target', 'external');
        },
      },
    });
    try {
      await exercise(githubRebaseHosting(requests), {
        hideEarlierHistory: () => writeFile(incompleteHistory, ''),
        retargetDuringPacing: () => {
          retargetDuringPacing = true;
        },
      });
    } finally {
      await requests.drain();
    }
  });
}

const rebaseOriginalTarget = 'release/2.0+hotfix';

describe('GitHub rebase hosting contract', drivenAdapterIntegrationTests, () => {
  rebaseHostingContract((exercise) =>
    withRebaseHosting((host, { hideEarlierHistory }) =>
      exercise({
        host,
        pr: 42,
        head: 'a'.repeat(40),
        previousHead: 'f'.repeat(40),
        hideEarlierHistory,
        originalTarget: rebaseOriginalTarget,
      })
    )
  );
});

it(
  'checks destination PR identity through the production request budget',
  drivenAdapterIntegrationTests,
  () =>
    withRebaseHosting(async (hosting) => {
      expect(
        await Effect.runPromise(hosting.observeComparison(42, rebaseOriginalTarget, 43))
      ).toMatchObject({
        topic: { target: rebaseOriginalTarget },
        destinationHead: 'b'.repeat(40),
      });
      expect(
        await Effect.runPromise(hosting.observeComparison(42, rebaseOriginalTarget, 44))
      ).toMatchObject({ destinationHead: undefined });
    })
);

it(
  'preserves an external retarget during production mutation pacing',
  drivenAdapterIntegrationTests,
  () =>
    withRebaseHosting(async (hosting, { retargetDuringPacing }) => {
      const topic = {
        pr: 42,
        branch: 'topic+checks',
        head: 'a'.repeat(40),
        destinationHead: 'b'.repeat(40),
      };
      expect(
        await Effect.runPromise(
          hosting.retarget({ ...topic, previousTarget: rebaseOriginalTarget, target: 'main' })
        )
      ).toBe(true);
      retargetDuringPacing();
      expect(
        await Effect.runPromise(
          hosting.retarget({ ...topic, previousTarget: 'main', target: rebaseOriginalTarget })
        )
      ).toBe(false);
      expect(await Effect.runPromise(hosting.observe(42))).toMatchObject({ target: 'external' });
    })
);
