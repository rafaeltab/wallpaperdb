import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { sqliteObservations } from '@wallpaperdb/factory-adapter-store';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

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
    const githubCalls = async () => [
      ...(await host.calls()).filter((call) => call.binary === 'gh'),
      ...host.github.requests(),
    ];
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
