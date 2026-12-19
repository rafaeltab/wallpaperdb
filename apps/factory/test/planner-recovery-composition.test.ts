import { Effect } from 'effect';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { t3Planner } from '@wallpaperdb/factory-adapter-t3';
import { fileScheduleStore, sqliteObservations } from '@wallpaperdb/factory-adapter-store';
import { startFactory } from '../src/composition/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it.each(['expired-model', 'slow-settlement', 'blocked-discovery'])(
  'recovers %s independently of planning requests and discovery',
  serviceCompositionTests,
  async (scenario) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 7, 12));
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const controller = new AbortController();
    const settlementRelease = `${host.directory}/release-planner-settle`;
    let pending: Promise<unknown> | undefined;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    let heldPid: number | undefined;
    const configuration = {
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    };
    try {
      await Effect.runPromise(
        fileScheduleStore(configuration.FACTORY_STATE).save({
          revision: 0,
          concurrency: 1,
          allowance: 2,
          paused: true,
          admissions: [],
        })
      );
      // Startup owns initialization of the root database before its planner namespace.
      running = await startFactory(configuration);
      await running.close();
      running = undefined;
      await host.save({ planner: { status: 'running', proposal: { selected: [], deferred: [] } } });
      const planner = t3Planner({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        stateDirectory: `${configuration.FACTORY_STATE}/planner`,
      });
      pending = Effect.runPromise(
        planner.propose(
          { issues: [], job: { kind: 'empty' }, capacity: { concurrency: 1, admission: 2 } },
          { automatic: true }
        ),
        { signal: controller.signal }
      ).catch(() => undefined);
      await vi.waitFor(
        async () => expect((await host.calls()).some((call) => call.args[1] === 'show')).toBe(true),
        { timeout: 5000, interval: 20 }
      );
      controller.abort();
      await pending;
      const ownership = await Effect.runPromise(planner.ownership(false));
      if (ownership?.deadline === undefined) throw new Error('Expected durable model deadline');
      if (scenario !== 'slow-settlement') {
        vi.setSystemTime(ownership.deadline + 1);
      } else {
        await host.save({
          holds: ['planner-settle'],
          planner: { proposal: { selected: [], deferred: [] } },
        });
      }
      if (scenario === 'blocked-discovery') {
        await Effect.runPromise(
          fileScheduleStore(configuration.FACTORY_STATE).save({
            revision: 1,
            concurrency: 1,
            allowance: 2,
            paused: false,
            admissions: [],
          })
        );
        await host.save({
          holds: ['planning-read'],
          planning: { issues: [] },
          planner: { status: 'running', proposal: { selected: [], deferred: [] } },
        });
      }
      running = await startFactory(configuration);
      if (scenario === 'blocked-discovery') {
        await vi.waitFor(
          async () =>
            expect(await readFile(`${host.directory}/held-planning-read`, 'utf8')).toBe(
              'planning-read'
            ),
          { timeout: 5000, interval: 20 }
        );
        heldPid = Number(await readFile(`${host.directory}/held-planning-read.pid`, 'utf8'));
        expect(heldPid).toBeGreaterThan(0);
      }
      if (scenario !== 'slow-settlement') {
        await vi.waitFor(
          async () => {
            const interrupts = (await host.calls()).filter(
              (call) => call.args[1] === 't3_thread_interrupt'
            );
            expect(interrupts.length).toBeGreaterThan(0);
            expect(JSON.parse(interrupts[0].args[2])).toMatchObject({
              threadId: 'planner-thread',
              runId: 'planner-run',
            });
          },
          { timeout: 5000, interval: 20 }
        );
        expect((await Effect.runPromise(planner.ownership(false)))?.retired).not.toBe(true);
        expect((await running.app.inject('/api/v2/board')).json().meta.activity).toMatchObject({
          coordinating: true,
        });
        await host.save({
          planner: { status: 'interrupted', proposal: { selected: [], deferred: [] } },
        });
      } else {
        await vi.waitFor(
          async () =>
            expect(await readFile(`${host.directory}/held-planner-settle`, 'utf8')).toBe(
              'planner-settle'
            ),
          { timeout: 5000, interval: 20 }
        );
        expect((await running.schedule()).state).toMatchObject({
          paused: true,
          admissions: [],
        });
        await writeFile(settlementRelease, 'Recovery reached settlement while paused');
      }
      await vi.waitFor(
        async () =>
          expect(await Effect.runPromise(planner.ownership(false))).toMatchObject({
            retired: scenario !== 'slow-settlement',
            settled: true,
            deadline: ownership.deadline,
          }),
        { timeout: 6000, interval: 20 }
      );
      expect((await running.schedule()).state).toMatchObject({
        paused: scenario !== 'blocked-discovery',
        allowance: 2,
        admissions: [],
      });
      expect(
        (await host.calls()).filter(
          (call) => call.args[1] === 'start' && !call.args.includes('--help')
        )
      ).toHaveLength(1);
      await running.close();
      running = undefined;
      if (heldPid) {
        const pid = heldPid;
        expect(() => process.kill(pid, 0)).toThrow();
      }
    } finally {
      controller.abort();
      await pending;
      if (scenario === 'slow-settlement') await writeFile(settlementRelease, 'cleanup');
      await running?.close();
      vi.useRealTimers();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it(
  'allows supported terminal cleanup latency when submitting a preview after process loss',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const controller = new AbortController();
    const settlementRelease = `${host.directory}/release-planner-settle`;
    let pending: Promise<unknown> | undefined;
    let pendingPreview: Promise<unknown> | undefined;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    const configuration = {
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    };
    try {
      await Effect.runPromise(
        fileScheduleStore(configuration.FACTORY_STATE).save({
          revision: 0,
          concurrency: 1,
          allowance: 2,
          paused: true,
          admissions: [],
        })
      );
      running = await startFactory(configuration);
      await running.close();
      running = undefined;
      await host.save({ planner: { status: 'running', proposal: { selected: [], deferred: [] } } });
      const planner = t3Planner({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        stateDirectory: `${configuration.FACTORY_STATE}/planner`,
      });
      pending = Effect.runPromise(
        planner.propose({
          issues: [],
          job: { kind: 'empty' },
          capacity: { concurrency: 1, admission: 2 },
        }),
        { signal: controller.signal }
      ).catch(() => undefined);
      await vi.waitFor(
        async () => expect((await host.calls()).some((call) => call.args[1] === 'show')).toBe(true),
        { timeout: 5000, interval: 20 }
      );
      controller.abort();
      await pending;
      const ownership = await Effect.runPromise(planner.ownership(false));
      if (!ownership?.run || ownership.deadline === undefined)
        throw new Error('Expected durable planner run and model deadline');
      const previousOwner = {
        requestId: ownership.requestId,
        run: ownership.run,
        deadline: ownership.deadline,
      };
      await host.save({
        holds: ['planner-settle'],
        planner: { proposal: { selected: [], deferred: [] } },
      });
      // Let the foreground request reach settlement before the next background reconciliation.
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      running = await startFactory(configuration);
      const preview = running.submitPreview();
      const previewFinished = vi.fn();
      pendingPreview = preview.then(previewFinished, previewFinished);
      const waitWhilePending = async (ready: () => Promise<boolean>, failure: string) => {
        const timeout = performance.now() + 5000;
        while (!(await ready())) {
          expect(previewFinished).not.toHaveBeenCalled();
          if (performance.now() >= timeout) throw new Error(failure);
          // biome-ignore lint/plugin/noTestSetTimeout: polls real child-process I/O while fake timers keep Date and setInterval frozen
          await delay(20);
        }
      };
      const marker = `${host.directory}/held-planner-settle`;
      await waitWhilePending(async () => {
        const held = await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        return held === 'planner-settle';
      }, 'Planner did not reach settlement');
      const unsettled = await Effect.runPromise(planner.ownership(false, ownership.requestId));
      expect(unsettled).toMatchObject({ ...previousOwner, phase: 'succeeded', retired: false });
      expect(unsettled).not.toMatchObject({ settled: true });
      // Let the same observation turn run during the slow cleanup, including its provider I/O.
      const observations = sqliteObservations(configuration.FACTORY_STATE);
      expect((await running.app.inject('/api/v2/board')).statusCode).toBe(200);
      await vi.advanceTimersByTimeAsync(500);
      await waitWhilePending(
        async () => (await Effect.runPromise(observations.read())).observedAt !== undefined,
        'GitHub observation did not finish during planner cleanup'
      );
      await vi.advanceTimersByTimeAsync(1000);
      await waitWhilePending(
        async () => (await Effect.runPromise(observations.read())).jobsObservedAt !== undefined,
        'Scheduler observation did not finish during planner cleanup'
      );
      expect(previewFinished).not.toHaveBeenCalled();
      await writeFile(settlementRelease, 'Preview waited for the original planner cleanup');
      const accepted = await preview;
      if (accepted.kind !== 'accepted') throw new Error('Preview did not start');
      expect(accepted.id).not.toBe(ownership.requestId);
      expect(await Effect.runPromise(planner.ownership(false, ownership.requestId))).toMatchObject({
        ...previousOwner,
        retired: true,
        settled: true,
      });
      expect((await running.schedule()).state.admissions).toEqual([]);
    } finally {
      controller.abort();
      await pending;
      if (pendingPreview) {
        await writeFile(settlementRelease, 'cleanup');
        await pendingPreview;
      }
      await running?.close();
      vi.useRealTimers();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it.each(['foreground-first', 'cleanup-first', 'changed-input'])(
  'preserves automatic result consumption after process loss, %s',
  serviceCompositionTests,
  async (ordering) => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const controller = new AbortController();
    let pending: Promise<unknown> | undefined;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    const configuration = {
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    };
    const issue = {
      number: 581,
      url: 'https://github.com/rafaeltab/wallpaperdb/issues/581',
      title: 'Repair planning',
      body: 'Preserve the completed automatic result',
      author: 'rafaeltab',
      open: true,
      labels: ['ready-for-agent'],
      comments: [],
      blockers: [],
      parents: [],
      blockersReady: true,
      prerequisiteEvidence: '',
    };
    const metadata = {
      ...issue,
      candidate: true,
      assignees: [],
      projectStatus: 'Planned',
      projectPriority: null,
      projectSize: null,
      commentCount: 0,
      pullRequests: [],
    };
    const input = {
      issues: [{ ...issue, metadata }],
      job: { kind: 'empty' as const },
      capacity: { concurrency: 1, admission: 2 },
    };
    const originalProposal = {
      selected: [
        { issue: 581, reason: 'Original ready issue proposal', includeCodeFromIssues: [] },
      ],
      deferred: [],
    };
    const plannerConfiguration = {
      ...host.mcp,
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      stateDirectory: `${configuration.FACTORY_STATE}/planner`,
    };
    try {
      await Effect.runPromise(
        fileScheduleStore(configuration.FACTORY_STATE).save({
          revision: 0,
          concurrency: 1,
          allowance: 2,
          paused: true,
          admissions: [],
        })
      );
      running = await startFactory(configuration);
      await running.close();
      running = undefined;
      await host.save({ planner: { status: 'running', proposal: originalProposal } });
      const original = t3Planner(plannerConfiguration);
      pending = Effect.runPromise(original.propose(input, { automatic: true }), {
        signal: controller.signal,
      }).catch(() => undefined);
      await vi.waitFor(
        async () => expect((await host.calls()).some((call) => call.args[1] === 'show')).toBe(true),
        { timeout: 5000, interval: 20 }
      );
      controller.abort();
      await pending;
      const bound = await Effect.runPromise(original.ownership(false));
      if (!bound?.deadline) throw new Error('Expected durable model ownership');
      await host.save({ planner: { proposal: originalProposal } });
      if (ordering !== 'foreground-first') {
        // Exercise actual service-owned recovery, without calling a private lifecycle helper.
        running = await startFactory(configuration);
        await vi.waitFor(
          async () =>
            expect(await readFile(`${host.directory}/planner-settled`, 'utf8')).toBe('true'),
          { timeout: 5000, interval: 20 }
        );
        await running.close();
        running = undefined;
      }
      const changed = ordering === 'changed-input';
      const proposal = changed
        ? {
            selected: [
              {
                issue: 581,
                reason: 'Fresh proposal for changed capacity',
                includeCodeFromIssues: [],
              },
            ],
            deferred: [],
          }
        : originalProposal;
      if (changed) await host.save({ planner: { proposal } });
      const reopened = t3Planner(plannerConfiguration);
      const nextInput = changed ? { ...input, capacity: { concurrency: 1, admission: 3 } } : input;
      expect(await Effect.runPromise(reopened.propose(nextInput, { automatic: true }))).toEqual(
        proposal
      );
      const latest = await Effect.runPromise(reopened.ownership(false));
      if (changed) expect(latest?.requestId).not.toBe(bound.requestId);
      else
        expect(latest).toMatchObject({
          requestId: bound.requestId,
          deadline: bound.deadline,
          retired: true,
        });
      expect(
        (await host.calls()).filter(
          (call) => call.args[1] === 'start' && !call.args.includes('--help')
        )
      ).toHaveLength(changed ? 2 : 1);
    } finally {
      controller.abort();
      await pending;
      await running?.close();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);
