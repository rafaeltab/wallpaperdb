import { readFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { requireFixture } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

// One planning pass can take 20 seconds on a busy machine.
const timeout = 45000;
const tests = { ...serviceCompositionTests, timeout: 180000 };

it(
  'plans and admits eligible work while owning-thread observation is held, retaining the occupied slot',
  tests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const issues = [576, 578].map((number) => ({
      number,
      title: `Issue ${number}`,
      body: 'Only this issue',
      state: 'OPEN',
      url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
      author: { login: 'rafaeltab' },
      labels: [{ name: 'ready-for-agent' }],
      comments: [],
    }));
    const settings = {
      lost: false,
      parallel: true,
      holdImplementation: true,
      base: host.base,
      planning: { candidates: [], issues },
    };
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      await host.save(settings);
      await Effect.runPromise(
        fileScheduleStore(`${host.directory}/state`).save({
          revision: 0,
          // Issue 576 fills the only slot, so no cycle opens before the second slot below.
          concurrency: 1,
          allowance: 2,
          paused: false,
          admissions: [],
        })
      );
      running = await startFactory({
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_PROJECT: host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      expect(await running.start(576)).toMatchObject({ kind: 'job' });
      await vi.waitFor(
        async () =>
          expect((await requireFixture(running, 'running').schedule()).jobs[0]).toMatchObject({
            execution: { kind: 'found' },
          }),
        { timeout }
      );
      await host.save({
        ...settings,
        delayObserve: true,
        // Outlasts the launch wait, so a launch that needs this observation fails.
        observeMs: 120000,
        planning: { candidates: [578], issues },
        planner: {
          proposal: {
            additions: [
              {
                id: 'implement-578',
                kind: 'implement',
                issue: 578,
                reason: 'Free capacity while the first worker remains owned',
                dependsOn: [],
                base: { kind: 'main' },
              },
            ],
            deferred: [],
          },
        },
      });
      await vi.waitFor(
        async () =>
          expect(await readFile(`${host.directory}/observing-websocket`, 'utf8')).toBe('held'),
        { timeout }
      );
      const { revision } = (await running.schedule()).state;
      expect(
        await running.configure({ revision, concurrency: 2, allowance: 2, paused: false })
      ).toBe('saved');
      await vi.waitFor(
        async () => {
          const calls = await host.calls();
          expect(
            calls.filter(
              (call) =>
                (call.args[0] === 'thread' &&
                  call.args[1] === 'start' &&
                  call.args[3]?.includes('/issues/578')) ||
                (call.args[1] === 't3_thread_launch' &&
                  JSON.parse(call.args[2]).message.includes('/issues/578'))
            )
          ).toHaveLength(1);
        },
        { timeout }
      );
      expect(
        JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).requestId
      ).toBeTruthy();
      const state = await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read());
      expect(state.admissions.map((item) => item.issue).sort()).toEqual([576, 578]);
      expect(state.allowance).toBe(2);
    } finally {
      await running?.close();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);
