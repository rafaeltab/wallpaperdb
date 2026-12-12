import { Effect } from 'effect';
import { joinFixture } from './fixtures/join.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { fileScheduleStore, sqliteObservations } from '@wallpaperdb/factory-adapter-store';
import type { ActionRecord } from '@wallpaperdb/factory-capabilities/plan';
import { requireFixture } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

const deliveryObservation = { timeout: 10000, interval: 30 };

async function fixtureThread(directory: string) {
  return JSON.parse(await readFile(join(directory, 'resource.json'), 'utf8'));
}

async function waitForPublishedPullRequest(
  host: Awaited<ReturnType<typeof protocol>>,
  branch: string
) {
  await vi.waitFor(async () => {
    const pr = JSON.parse(await readFile(join(host.directory, 'pr.json'), 'utf8'));
    expect(pr).toMatchObject({
      url: expect.any(String),
      headRefName: branch,
      headRefOid: host.base,
    });
    expect(await fixtureThread(host.directory)).toMatchObject({
      branch,
      stage: 'publication',
      status: 'completed',
      pullRequests: [{ url: pr.url }],
    });
  }, deliveryObservation);
}

it(
  'validates host configuration before serving and composes the real driving and storage adapters',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const configuration = {
      FACTORY_PROJECT: host.repository,
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    };
    try {
      await expect(startFactory({ ...configuration, FACTORY_HOST: '0.0.0.0' })).rejects.toThrow();
      await expect(
        startFactory({ ...configuration, FACTORY_HOST: '100.97.invalid.test' })
      ).rejects.toThrow();
      const previous = process.env.FACTORY_FIXTURE;
      const previousPath = process.env.PATH;
      process.env.PATH = `${host.directory}:${previousPath}`;
      process.env.FACTORY_FIXTURE = host.configFile;
      try {
        for (const field of ['FACTORY_T3_OBSERVER_ORIGIN', 'FACTORY_T3_MCP_ENDPOINT']) {
          for (const scheme of ['http', 'https']) {
            const valid = await startFactory({
              ...configuration,
              ...(field === 'FACTORY_T3_MCP_ENDPOINT'
                ? { FACTORY_T3_OBSERVER_ORIGIN: undefined }
                : {}),
              [field]: `${scheme}://127.0.0.1:9`,
            });
            try {
              expect((await valid.schedule()).jobs).toEqual([]);
            } finally {
              await valid.close();
            }
          }
        }
        for (const field of ['FACTORY_T3_OBSERVER_ORIGIN', 'FACTORY_T3_MCP_ENDPOINT']) {
          for (const value of [
            'file:///tmp/t3',
            'ftp://example.invalid',
            'ws://example.invalid',
            'wss://example.invalid',
          ]) {
            const result = await startFactory({
              ...configuration,
              ...(field === 'FACTORY_T3_MCP_ENDPOINT'
                ? { FACTORY_T3_OBSERVER_ORIGIN: undefined }
                : {}),
              [field]: value,
            }).then(
              async (running) => {
                await running.close();
                return undefined;
              },
              (cause: unknown) => cause
            );
            expect(result).toMatchObject({
              issues: expect.arrayContaining([expect.objectContaining({ path: [field] })]),
            });
          }
        }
        const running = await startFactory({
          ...configuration,
          FACTORY_HOST: '127.0.0.1',
          FACTORY_T3_CONNECT_ORIGIN: 'https://t3.example.invalid',
        });
        try {
          const second = await startFactory({ ...configuration, FACTORY_HOST: '127.0.0.1' });
          try {
            expect((await running.schedule()).jobs).toEqual([]);
            expect(running.app.server.address()).not.toEqual(second.app.server.address());
          } finally {
            await second.close();
          }
        } finally {
          await running.close();
        }
      } finally {
        process.env.PATH = previousPath;
        if (previous === undefined) delete process.env.FACTORY_FIXTURE;
        else process.env.FACTORY_FIXTURE = previous;
      }
    } finally {
      await host.cleanup();
    }
  }
);

it.each([
  'http://t3.example.invalid',
  'https://user@t3.example.invalid',
  'https://:pass@t3.example.invalid',
  'https://t3.example.invalid/session',
  'https://t3.example.invalid/?session=some-value',
  'https://t3.example.invalid/#session',
])(
  'rejects a T3 browser connection URL that is not a bare HTTPS origin (%s)',
  serviceCompositionTests,
  async (origin) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-connect-origin-'));
    try {
      const startup = startFactory({
        FACTORY_PROJECT: directory,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: 'a'.repeat(40),
        FACTORY_T3_BINARY: join(directory, 'missing-t3'),
        FACTORY_STATE: join(directory, 'state'),
        FACTORY_PORT: '0',
        FACTORY_T3_CONNECT_ORIGIN: origin,
      }).then((running) => running.close());
      await expect(startup).rejects.toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ['FACTORY_T3_CONNECT_ORIGIN'] }),
        ]),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'recovers incomplete implementation checks and then follows implement, review-loop and publish exactly once',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true, manualIssues: [577] });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    await host.save({ base: host.base });
    const nativeInterval = globalThis.setInterval;
    // Let the background observations run sooner while child I/O stays on real time.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((callback, delay, ...args) =>
        nativeInterval(callback, delay === 1000 ? 100 : delay, ...args)
      );
    const running = await startFactory({
      FACTORY_PROJECT: host.repository,
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    }).finally(() => {
      intervals.mockRestore();
    });
    try {
      const started = await running.start(577);
      if (started.kind !== 'job') throw new Error('Job did not start');
      const { id: jobId, branch } = started.intent;
      await host.save({
        base: host.base,
        holdImplementation: true,
        overrides: { status: 'completed' },
        messages: [
          {
            role: 'assistant',
            runId: 'run-1',
            text: JSON.stringify({
              version: 1,
              kind: 'state',
              jobId,
              base: host.base,
              implemented: '577',
              checked: host.base,
              checks: { format: true, lint: true, tests: false, crap: true, coverage: false },
            }),
          },
        ],
      });
      const sent = async () =>
        (await host.calls())
          .filter((c) => c.args[1] === 't3_thread_send')
          .map((c) => JSON.parse(c.args[2]).message);
      await vi.waitFor(async () => {
        expect(await sent()).toHaveLength(1);
        expect(await fixtureThread(host.directory)).toMatchObject({
          branch,
          stage: 'implementation',
          status: 'running',
        });
      }, deliveryObservation);
      const first = (await sent())[0];
      expect(first).toContain('$implement');
      expect(first).toContain('tests, coverage');
      expect(first).not.toContain('Inspect and reuse the intended linked PR');
      await vi.waitFor(
        async () =>
          expect((await running.schedule()).jobs[0]).toMatchObject({
            delivery: { stage: 'implementation', ready: false },
          }),
        deliveryObservation
      );
      await host.save({ complete: true, base: host.base, overrides: { status: 'completed' } });
      await waitForPublishedPullRequest(host, branch);
      await vi.waitFor(
        async () =>
          expect((await running.schedule()).jobs[0]).toMatchObject({
            delivery: { stage: 'ci', ready: true },
          }),
        deliveryObservation
      );
      const messages = await sent();
      expect(messages).toHaveLength(3);
      expect(messages[1]).toContain('$review-loop');
      expect(messages[2]).toContain('$publish-pr');
      expect(
        (await host.calls()).filter(
          (c) => c.binary === 't3' && c.args[1] === 'start' && !c.args.includes('--help')
        )
      ).toHaveLength(1);
    } finally {
      await running.close();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it(
  'continues admitted work through publication without an operations-page observer',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true, manualIssues: [577] });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    await host.save({ complete: true, base: host.base });
    const nativeInterval = globalThis.setInterval;
    // Let the background observations run sooner while child I/O stays on real time.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((callback, delay, ...args) =>
        nativeInterval(callback, delay === 1000 ? 100 : delay, ...args)
      );
    const running = await startFactory({
      FACTORY_PROJECT: host.repository,
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    }).finally(() => {
      intervals.mockRestore();
    });
    try {
      const ignored = 'Report diagnostics';
      const { state } = await running.schedule();
      expect(
        await running.configure({
          revision: state.revision,
          paused: state.paused,
          concurrency: state.concurrency,
          allowance: state.allowance,
          ignoredCiChecks: [ignored],
        })
      ).toBe('saved');
      const started = await running.start(577);
      if (started.kind !== 'job') throw new Error('Job did not start');
      const { branch } = started.intent;
      await host.save({
        complete: true,
        base: host.base,
        blockers: [{ number: 400, state: 'closed' }],
      });
      // Relationship refresh is independently verified below. HTTP no longer fetches it.
      expect((await running.app.inject('/api/v2/board')).statusCode).toBe(200);
      await vi.waitFor(async () => {
        expect(
          (await host.calls()).filter(
            (call) =>
              call.binary === 't3' &&
              ['send', 't3_thread_send'].includes(call.args[1]) &&
              !call.args.includes('--help')
          )
        ).toHaveLength(2);
      }, deliveryObservation);
      await waitForPublishedPullRequest(host, branch);
      await vi.waitFor(
        async () =>
          expect((await running.schedule()).jobs[0]).toMatchObject({
            delivery: { stage: 'ci', ready: true, landed: false },
          }),
        deliveryObservation
      );
      // Start decides from the Project sync, which does not report this dependent.
      expect(await running.start(578)).toEqual({
        kind: 'rejected',
        reason: 'Issue is not on the WallpaperDB Project in the latest sync.',
      });
      const pr = JSON.parse(await readFile(join(host.directory, 'pr.json'), 'utf8'));
      pr.statusCheckRollup.push(
        { name: ignored, status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'Verify package', status: 'COMPLETED', conclusion: 'SUCCESS' }
      );
      await host.save({ complete: true, base: host.base, prs: [pr] });
      await vi.waitFor(async () => {
        expect((await running.schedule()).jobs[0]).toMatchObject({
          delivery: {
            stage: 'ci',
            ready: true,
            pr: { ci: { failed: false, progress: expect.stringContaining('Verify package') } },
          },
        });
      }, deliveryObservation);
      expect(await fixtureThread(host.directory)).toMatchObject({ stage: 'publication' });
      pr.statusCheckRollup[0].conclusion = 'FAILURE';
      await host.save({
        complete: true,
        base: host.base,
        prs: [pr],
        waitingForGithub: true,
        overrides: { status: 'completed' },
      });
      await vi.waitFor(
        async () => {
          expect((await running.schedule()).jobs[0]).toMatchObject({
            delivery: { activity: 'waiting-for-github' },
          });
        },
        { timeout: 10000, interval: 30 }
      );
      const repair = (await host.calls()).find(
        (call) =>
          call.binary === 't3' && call.args.some((arg: string) => arg.includes('Use $babysit-pr'))
      );
      expect(repair?.args.join(' ')).toContain(ignored);
      expect(repair?.args.join(' ')).toContain('/api/v2/ci-policy');
      // A normal watcher wake is a new run for the same persisted delivery.
      pr.statusCheckRollup[0].conclusion = 'SUCCESS';
      const watcherRunCount = 14;
      await host.save({
        complete: true,
        base: host.base,
        prs: [pr],
        overrides: {
          status: 'completed',
          runCount: watcherRunCount,
          latestRunId: `watcher-${watcherRunCount}`,
        },
        holdReview: true,
      });
      await vi.waitFor(async () => {
        expect((await running.schedule()).jobs[0]).toMatchObject({
          delivery: { stage: 'review', ready: false },
        });
        // The API can report the review before the provider records its run.
        const review = await fixtureThread(host.directory);
        expect(review).toMatchObject({ branch, stage: 'review' });
        expect(review.runCount).toBeGreaterThan(watcherRunCount);
      }, deliveryObservation);
      await host.save({
        complete: true,
        base: host.base,
        prs: [pr],
        overrides: { status: 'completed' },
      });
      await waitForPublishedPullRequest(host, branch);
      await vi.waitFor(async () => {
        expect((await running.schedule()).jobs[0]).toMatchObject({
          delivery: { stage: 'ci', ready: true, landed: false },
        });
      }, deliveryObservation);
      expect(
        (await host.calls()).filter(
          (call) =>
            ['send', 't3_thread_send'].includes(call.args[1]) && !call.args.includes('--help')
        )
      ).toHaveLength(5);
    } finally {
      await running.close();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it(
  'continuously admits a validated semantic plan through production adapters without page traffic',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const candidate = {
      number: 581,
      title: 'Scheduler',
      body: 'Implement scheduler',
      state: 'OPEN',
      url: 'https://github.com/rafaeltab/wallpaperdb/issues/581',
      author: { login: 'rafaeltab' },
      labels: [{ name: 'ready-for-agent' }],
      comments: [],
    };
    await host.save({
      planning: { issues: [candidate] },
      planner: {
        proposal: {
          selected: [],
          additions: [
            {
              id: 'implement-581',
              kind: 'implement',
              issue: 581,
              reason: 'Thin end-to-end experiment',
              dependsOn: [],
              base: { kind: 'main' },
            },
          ],
          deferred: [],
        },
      },
    });
    try {
      const running = await startFactory({
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      try {
        await vi.waitFor(
          async () =>
            expect(
              (await host.calls()).filter(
                (c) => c.args[1] === 'start' && c.args.includes('--worktree')
              )
            ).toHaveLength(1),
          { timeout: 10000, interval: 30 }
        );
        await vi.waitFor(
          async () =>
            expect(await running.schedule()).toMatchObject({
              state: { concurrency: 1, allowance: 1, paused: false, admissions: [{ issue: 581 }] },
              jobs: [{ kind: 'job', execution: { kind: 'found', threadId: 'thread-live' } }],
            }),
          { timeout: 10000, interval: 30 }
        );
        const plannerInput = JSON.parse(
          await readFile(join(host.directory, 'planner.json'), 'utf8')
        );
        expect(plannerInput.prompt).toContain('# Candidate issues\n\n## open 581 - Scheduler');
        expect(plannerInput.prompt).not.toContain(candidate.body);
        const { plannerState } = await import('@wallpaperdb/factory-adapter-t3');
        const retained = await plannerState(`${host.directory}/state/planner`).read();
        expect(retained?.input).toContain(candidate.body);
      } finally {
        await running.close();
      }
    } finally {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it(
  'refreshes GitHub on API demand while T3 inventory runs independently every fifteen minutes',
  serviceCompositionTests,
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 7, 12, 58));
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const issue = (number: number, body: string) => ({
      number,
      url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
      title: `Observed ${number}`,
      body,
      state: 'OPEN',
      author: { login: 'rafaeltab' },
      labels: [{ name: 'ready-for-agent' }],
      comments: [],
    });
    await host.save({
      planning: { candidates: [577], issues: [issue(577, 'Blocked by: #400'), issue(400, '')] },
    });
    const { fileScheduleStore, sqliteThreads } = await import('@wallpaperdb/factory-adapter-store');
    const { Effect } = await import('effect');
    await Effect.runPromise(
      fileScheduleStore(`${host.directory}/state`).save({
        revision: 0,
        concurrency: 1,
        allowance: 1,
        paused: true,
        admissions: [],
      })
    );
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const startedAt = Date.now();
    const inventoryPeriod = 900_000;
    const inventoryDueAt = startedAt + inventoryPeriod;
    const inventoryTicks: number[] = [];
    const registerInterval = globalThis.setInterval;
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, delay, ...args) => {
        if (delay !== inventoryPeriod) return registerInterval(handler, delay, ...args);
        return registerInterval(() => {
          inventoryTicks.push(Date.now());
          handler(...args);
        }, delay);
      });
    const running = await startFactory({
      FACTORY_PROJECT: host.repository,
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    }).finally(() => {
      intervals.mockRestore();
    });
    const inventoryRequests = async () =>
      (await host.calls()).filter((call) => call.args[1] === 't3_thread_list');
    const githubCalls = async () => (await host.calls()).filter((call) => call.binary === 'gh');
    const startupCalls = await githubCalls();
    const threadStore = sqliteThreads(`${host.directory}/state`);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(
        async () => {
          expect(await inventoryRequests()).toHaveLength(1);
          expect((await Effect.runPromise(threadStore.read())).observedAt).toBeDefined();
        },
        { timeout: 10000, interval: 30 }
      );
      await vi.advanceTimersByTimeAsync(1000);
      vi.advanceTimersByTime(startedAt + 300_000 - Date.now());
      expect((await running.app.inject('/health')).statusCode).toBe(200);
      expect((await running.app.inject('/')).statusCode).toBe(200);
      expect(await githubCalls()).toEqual(startupCalls);
      expect(
        (await host.calls()).filter(
          (c) => c.binary === 't3' && c.args[0] === 'thread' && !c.args.includes('--help')
        )
      ).toHaveLength(0);
      expect(await inventoryRequests()).toHaveLength(1);
      expect((await running.app.inject('/api/v2/board')).json().meta.dataMode).toBe('live');
      await vi.waitFor(
        async () =>
          expect(
            (
              await Effect.runPromise(sqliteObservations(`${host.directory}/state`).read())
            ).facts?.issues.map((i) => i.number)
          ).toEqual([400, 577]),
        { timeout: 10000, interval: 30 }
      );
      const count = (await githubCalls()).length;
      expect(count).toBeGreaterThan(startupCalls.length);
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        (await running.app.inject('/api/v2/board')).json().entities.sources['source:github']
          .nextAttemptAt
      ).toBeNull();
      for (const url of ['/', '/api/v2/board', '/api/v2/issues/search'])
        expect((await running.app.inject(url)).statusCode).toBe(200);
      for (const url of ['/api/job', '/api/scheduler', '/api/observations', '/api/threads'])
        expect((await running.app.inject(url)).statusCode).toBe(404);
      for (const url of [
        '/api/job',
        '/api/job/resume',
        '/api/job/cancel',
        '/api/plan',
        '/api/scheduler',
      ])
        expect((await running.app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(
          404
        );
      expect((await githubCalls()).length).toBe(count);
      expect(await inventoryRequests()).toHaveLength(1);
      vi.advanceTimersByTime(inventoryDueAt - 1 - Date.now());
      expect(inventoryTicks).toEqual([]);
      expect(await inventoryRequests()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(inventoryTicks).toEqual([inventoryDueAt]);
      // Let the real CLI call arrive while the fake clock stays at the deadline.
      const pollUntil = performance.now() + 10_000;
      let inventories = await inventoryRequests();
      while (inventories.length < 2 && performance.now() < pollUntil) {
        await new Promise<void>((resolve) =>
          // biome-ignore lint/plugin/noTestSetTimeout: polls real CLI I/O without advancing fake Date/setInterval past inventoryDueAt
          setTimeout(resolve, 30)
        );
        inventories = await inventoryRequests();
      }
      expect(inventories).toHaveLength(2);
      expect((await githubCalls()).length).toBe(count);
    } finally {
      await running.close();
      vi.useRealTimers();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it(
  'serves the live v2 producer and executes durable control commands on the existing origin',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      running = await startFactory({
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      const board = (await running.app.inject('/api/v2/board')).json();
      expect(board.meta.dataMode).toBe('live');
      const action = Object.values(board.entities.actions).find(
        (a: unknown) => typeof a === 'object' && a !== null && 'kind' in a && a.kind === 'configure'
      );
      if (!action || typeof action !== 'object' || !('id' in action) || !('availability' in action))
        throw new Error('Configure missing');
      const availability = action.availability;
      if (!availability || typeof availability !== 'object' || !('precondition' in availability))
        throw new Error('Configure disabled');
      const request = {
        commandId: '00000000-0000-4000-8000-000000000007',
        actionId: action.id,
        precondition: availability.precondition,
        kind: 'configure',
        payload: {
          paused: true,
          concurrency: { kind: 'limited', maximum: 2 },
          admissionAllowance: { kind: 'limited', maximum: 4 },
        },
      };
      expect(
        (
          await running.app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: request,
            headers: { origin: 'https://untrusted.invalid' },
          })
        ).statusCode
      ).toBe(403);
      expect(
        (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
          .statusCode
      ).toBe(202);
      await vi.waitFor(
        async () =>
          expect(
            (
              await requireFixture(running, 'running').app.inject(
                `/api/v2/commands/${request.commandId}`
              )
            ).json()
          ).toMatchObject({ state: 'succeeded' }),
        { timeout: 5000, interval: 20 }
      );
      expect((await running.schedule()).state).toMatchObject({
        paused: true,
        concurrency: 2,
        allowance: 4,
      });
    } finally {
      await running?.close();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it.each(['accept', 'accept-committed', 'claim', 'claim-committed', 'finish'] as const)(
  'recovers durable control responsibility after a SQLite %s failure without repeating effects',
  serviceCompositionTests,
  async (boundary) => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    let database: DatabaseSync | undefined;
    try {
      running = await startFactory({
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      const before = (await running.schedule()).state.revision;
      const board = (await running.app.inject('/api/v2/board')).json();
      const action = Object.values(board.entities.actions).find(
        (value: unknown) =>
          typeof value === 'object' &&
          value !== null &&
          'kind' in value &&
          value.kind === 'configure'
      );
      if (!action || typeof action !== 'object' || !('id' in action) || !('availability' in action))
        throw new Error('Missing configure action');
      const availability = action.availability;
      if (!availability || typeof availability !== 'object' || !('precondition' in availability))
        throw new Error('Configure unavailable');
      database = new DatabaseSync(`${host.directory}/state/factory.sqlite`);
      const accepting = boundary === 'accept' || boundary === 'accept-committed';
      database.exec(`
        CREATE TABLE injected_command_faults (attempt INTEGER);
        CREATE TRIGGER injected_command_failure ${boundary.endsWith('-committed') ? 'AFTER' : 'BEFORE'} ${accepting ? 'INSERT' : 'UPDATE OF receipt'} ON v2_commands
        WHEN json_extract(NEW.receipt, '$.state') = '${accepting ? 'accepted' : boundary === 'finish' ? 'succeeded' : 'running'}'
        BEGIN
          INSERT INTO injected_command_faults VALUES (1);
          SELECT RAISE(FAIL, 'Controlled command storage failure');
        END;
      `);
      const request = {
        commandId: randomUUID(),
        actionId: action.id,
        precondition: availability.precondition,
        kind: 'configure',
        payload: {
          paused: true,
          concurrency: { kind: 'limited', maximum: 2 },
          admissionAllowance: { kind: 'limited', maximum: 4 },
        },
      };
      expect(
        (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
          .statusCode
      ).toBe(accepting ? 503 : 202);
      // The real SQLite trigger proves the failure happened before recovery is allowed.
      await vi.waitFor(
        () =>
          expect(
            requireFixture(database, 'database')
              .prepare('SELECT * FROM injected_command_faults')
              .all().length
          ).toBeGreaterThan(0),
        { timeout: 5000, interval: 20 }
      );
      const receipt = await running.app.inject(`/api/v2/commands/${request.commandId}`);
      if (boundary === 'accept') expect(receipt.statusCode).toBe(404);
      else if (!accepting)
        expect(receipt.json()).toMatchObject({
          state: boundary === 'claim' ? 'accepted' : 'running',
        });
      database.exec('DROP TRIGGER injected_command_failure');
      if (boundary === 'accept')
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
      await vi.waitFor(
        async () =>
          expect(
            (
              await requireFixture(running, 'running').app.inject(
                `/api/v2/commands/${request.commandId}`
              )
            ).json()
          ).toMatchObject({
            state: boundary === 'claim-committed' ? 'uncertain' : 'succeeded',
          }),
        { timeout: 10000, interval: 30 }
      );
      expect((await running.schedule()).state).toMatchObject({
        revision: before + (boundary === 'claim-committed' ? 0 : 1),
        ...(boundary === 'claim-committed' ? {} : { paused: true, concurrency: 2, allowance: 4 }),
      });
      expect(
        (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
          .statusCode
      ).toBe(200);
      expect((await running.schedule()).state.revision).toBe(
        before + (boundary === 'claim-committed' ? 0 : 1)
      );
    } finally {
      database?.close();
      await running?.close();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it.each([false, true])(
  'releases owned workers on startup rejection and normal close: invalid=%s',
  serviceCompositionTests,
  async (invalid) => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { initializeState, publisher } = await import('@wallpaperdb/factory-platform');
    const host = await protocol();
    try {
      const state = join(host.directory, 'state');
      initializeState(state);
      if (invalid) await publisher(state)('intent.json', {});
      await host.save({ planning: { candidates: [], issues: [], openPulls: [] } });
      const result = await promisify(execFile)(
        process.execPath,
        ['dist/compiled/test/fixtures/startup-lifetime.js'],
        {
          timeout: 10000,
          env: {
            ...process.env,
            PATH: `${host.directory}:${process.env.PATH}`,
            FACTORY_FIXTURE: host.configFile,
            FACTORY_PROJECT: host.repository,
            ...host.mcpEnvironment,
            ...host.githubEnvironment,
            FACTORY_T3_PROJECT_ID: 'project-id',
            FACTORY_BASE: host.base,
            FACTORY_T3_BINARY: host.binary,
            FACTORY_STATE: state,
            FACTORY_PORT: '0',
            FACTORY_EXPECT_INVALID: invalid ? '1' : '0',
          },
        }
      );
      expect(result.stdout).toContain(
        invalid ? 'Controlled retained intent rejected' : 'Controlled service closed'
      );
    } finally {
      await host.cleanup();
    }
  }
);

it.each([
  { assignment: 'before', topicNumber: 104, topicBranch: 'C', target: 'A', files: 'C.txt' },
  { assignment: 'after', topicNumber: 102, topicBranch: 'B', target: 'D', files: 'A.txt\nB.txt' },
] as const)(
  'uses the old boundary when the PR targets the branch $assignment its rewrite',
  serviceCompositionTests,
  async ({ assignment, topicNumber, topicBranch, target, files }) => {
    const f = await joinFixture();
    const state = f.host.directory;
    let service: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      const topic = { kind: 'pr' as const, pr: topicNumber, head: f.git('rev-parse', topicBranch) };
      const oldTarget = f.git('rev-parse', target);
      const history: ActionRecord[] = [];
      let changed: string;
      if (assignment === 'before') {
        changed = f.git(
          'commit-tree',
          `${f.host.base}^{tree}`,
          '-p',
          f.host.base,
          '-m',
          'External base rewrite'
        );
      } else {
        f.git('switch', '--detach', f.host.base);
        f.git('cherry-pick', oldTarget);
        changed = f.git('rev-parse', 'HEAD');
        history.push({
          state: 'published',
          action: {
            kind: 'rebase',
            id: 'old-rebase',
            reason: 'Move D before B targets it',
            dependsOn: [],
            topic: { kind: 'pr', pr: 103, head: oldTarget },
            destination: { kind: 'branch', branch: 'main' },
          },
          result: {
            kind: 'published-pr',
            pr: 103,
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/103',
            head: changed,
            rebase: {
              branch: target,
              previousHead: oldTarget,
              previousTarget: 'B',
              target: 'main',
              onto: f.host.base,
              previousChecks: [],
            },
          },
        });
      }
      f.git(
        'push',
        `--force-with-lease=refs/heads/${target}:${oldTarget}`,
        'origin',
        `${changed}:refs/heads/${target}`
      );
      f.git('update-ref', `refs/heads/${target}`, changed, oldTarget);
      f.git('push', 'origin', `${f.host.base}:refs/heads/main`);
      const fixture = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...fixture,
        join: {
          ...fixture.join,
          prs:
            assignment === 'before'
              ? fixture.join.prs
              : {
                  ...fixture.join.prs,
                  102: { branch: 'B', base: 'D' },
                  103: { branch: 'D', base: 'main' },
                },
          managedBaseChanges: {
            [topicNumber]:
              assignment === 'after'
                ? [{ __typename: 'BaseRefChangedEvent' }]
                : [
                    {
                      __typename: 'BaseRefForcePushedEvent',
                      ref: { prefix: 'refs/heads/', name: target },
                      beforeCommit: { oid: oldTarget },
                    },
                  ],
          },
        },
      });
      expect(
        await Effect.runPromise(
          fileScheduleStore(state).save({
            revision: 0,
            allowance: 1,
            concurrency: 1,
            paused: false,
            admissions: [],
            actions: [
              ...history,
              {
                state: 'queued',
                action: {
                  id: 'existing-pr',
                  kind: 'rebase',
                  reason: 'Move the existing topic to main',
                  dependsOn: [],
                  topic,
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      service = await startFactory({
        ...f.host.mcpEnvironment,
        ...f.host.githubEnvironment,
        FACTORY_PROJECT: f.host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: f.host.base,
        FACTORY_T3_BINARY: f.host.binary,
        FACTORY_STATE: state,
        FACTORY_PORT: '0',
      });
      const running = service;
      const result = await vi.waitFor(
        async () => {
          const current = (await running.schedule()).state.actions?.find(
            ({ action }) => action.id === 'existing-pr'
          );
          if (current?.state !== 'published') throw new Error(JSON.stringify(current));
          return current.result;
        },
        { timeout: 15000, interval: 30 }
      );
      expect(result).toMatchObject({
        pr: topicNumber,
        rebase: { target: 'main', onto: f.host.base },
      });
      expect(
        f.git('ls-remote', '--heads', 'origin', `refs/heads/${topicBranch}`).split(/\s/)[0]
      ).toBe(result.head);
      expect(f.git('diff', '--name-only', f.host.base, result.head)).toBe(files);
      const hosted = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      expect(hosted.prs[String(topicNumber)].base).toBe('main');
    } finally {
      await service?.close();
      await f.close();
    }
  }
);
