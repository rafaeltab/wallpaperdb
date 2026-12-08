import { readFile, writeFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { fileScheduleStore } from '../src/adapters/store/index.js';
import { protocol } from './fixtures/setup.js';
import { requireFixture } from './fixtures/required.js';
import { serviceCompositionTests } from './helpers/tags.js';

it(
  'admits an automatic proposal after discovery outlasts the model time allowance',
  serviceCompositionTests,
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 7, 12));
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      await host.save({
        holds: ['planning-discovery', 'prerequisite-verification'],
        planning: {
          issues: [
            {
              number: 581,
              title: 'Scheduler',
              body: 'Implement scheduler',
              state: 'OPEN',
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/581',
              author: { login: 'rafaeltab' },
              labels: [{ name: 'ready-for-agent' }],
              comments: [],
            },
          ],
        },
        planner: {
          proposal: {
            selected: [],
            additions: [
              {
                id: 'implement-581',
                kind: 'implement',
                issue: 581,
                reason: 'Bounded user-facing repair',
                dependsOn: [],
                base: { kind: 'main' },
              },
            ],
            deferred: [],
          },
        },
      });
      await Effect.runPromise(
        fileScheduleStore(`${host.directory}/state`).save({
          revision: 0,
          concurrency: 1,
          allowance: 2,
          paused: false,
          admissions: [],
        })
      );
      running = await startFactory({
        ...host.mcpEnvironment,
        FACTORY_PROJECT: host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      await vi.waitFor(
        async () => {
          expect(await readFile(`${host.directory}/held-planning-discovery`, 'utf8')).toBe(
            'planning-discovery'
          );
        },
        { timeout: 5000, interval: 20 }
      );
      // Model time cannot be consumed while quota-paced discovery is still held.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await writeFile(`${host.directory}/release-planning-discovery`, 'release discovery');
      await vi.waitFor(
        async () => {
          expect(await readFile(`${host.directory}/held-prerequisite-verification`, 'utf8')).toBe(
            'prerequisite-verification'
          );
        },
        { timeout: 5000, interval: 20 }
      );
      await vi.waitFor(
        async () => {
          const activity = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json().meta.activity;
          expect(activity.items).toContainEqual(
            expect.objectContaining({
              category: 'checking-plan-freshness',
              startedAt: expect.any(String),
            })
          );
        },
        { timeout: 5000, interval: 20 }
      );
      await writeFile(`${host.directory}/release-prerequisite-verification`, 'continue');
      await vi.waitFor(
        async () => {
          expect(await requireFixture(running, 'running').schedule()).toMatchObject({
            state: { allowance: 2, concurrency: 1, admissions: [{ issue: 581 }] },
          });
        },
        // Git verification and worker startup are real processes; the fake clock
        // controls the model allowance, independently of this wall-clock wait.
        { timeout: 15000, interval: 20 }
      );
      await vi.waitFor(
        async () =>
          expect(
            (await host.calls()).filter(
              (call) => call.args[1] === 'start' && call.args.includes('--worktree')
            )
          ).toHaveLength(1),
        { timeout: 15000, interval: 20 }
      );
      const starts = (await host.calls()).filter(
        (call) => call.binary === 't3' && call.args[1] === 'start' && !call.args.includes('--help')
      );
      expect(starts.filter((call) => !call.args.includes('--worktree'))).toHaveLength(1);
      expect(starts.find((call) => !call.args.includes('--worktree'))?.args).toContainEqual(
        expect.stringContaining('Factory automatic plan ')
      );
      expect(starts.filter((call) => call.args.includes('--worktree'))).toHaveLength(1);
    } finally {
      await writeFile(`${host.directory}/release`, 'cleanup');
      await writeFile(`${host.directory}/release-planning-discovery`, 'cleanup');
      await writeFile(`${host.directory}/release-prerequisite-verification`, 'cleanup');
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
  'collects once before model handoff and retains completion across restart',
  serviceCompositionTests,
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 7, 12));
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    const configuration = {
      ...host.mcpEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    };
    const boundaries = ['planning-discovery', 'planner-observation', 'prerequisite-verification'];
    const held = async (boundary: string) =>
      vi.waitFor(
        async () => {
          expect(await readFile(`${host.directory}/held-${boundary}`, 'utf8')).toBe(boundary);
        },
        { timeout: 5000, interval: 20 }
      );
    const release = (boundary: string) =>
      writeFile(`${host.directory}/release-${boundary}`, 'continue');
    try {
      await host.save({
        holds: boundaries,
        planning: {
          issues: [
            {
              number: 581,
              title: 'Lifecycle repair',
              body: 'Authorized repair',
              state: 'OPEN',
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/581',
              author: { login: 'rafaeltab' },
              labels: [{ name: 'ready-for-agent' }],
              comments: [],
            },
          ],
        },
        planner: {
          proposal: {
            selected: [],
            additions: [
              {
                id: 'implement-581',
                kind: 'implement',
                issue: 581,
                reason: 'Authorized repair',
                dependsOn: [],
                base: { kind: 'main' },
              },
            ],
            deferred: [],
          },
        },
      });
      await Effect.runPromise(
        fileScheduleStore(`${host.directory}/state`).save({
          revision: 0,
          concurrency: 1,
          allowance: 2,
          paused: true,
          admissions: [],
        })
      );
      running = await startFactory(configuration);
      const submitted = await running.submitPreview();
      if (submitted.kind !== 'accepted') throw new Error('Preview did not start');
      const id = submitted.id;
      const details = async () => {
        const current = await requireFixture(running, 'running').observePreview(id);
        if (!current) throw new Error('Missing plan attempt');
        return current;
      };
      await held('planning-discovery');
      expect(await details()).toMatchObject({ phase: 'discovery', deadline: null });
      await vi.waitFor(
        async () => {
          const board = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json();
          expect(board.entities.plans[`plan:${id}`]).toMatchObject({
            deadline: null,
            phase: 'discovery',
          });
        },
        { timeout: 5000, interval: 20 }
      );
      vi.setSystemTime(Date.now() + 11 * 60_000);
      const handoffStart = Date.now();
      await release('planning-discovery');
      await held('planner-observation');
      const modelStartedAt = (await details()).launch?.modelHandedOffAt ?? 0;
      expect(modelStartedAt).toBeGreaterThanOrEqual(handoffStart);
      await vi.waitFor(
        async () => {
          const board = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json();
          expect(board.meta.activity.items).toContainEqual(
            expect.objectContaining({
              category: 'planning',
              lifecycle: 'current',
              startedAt: new Date(modelStartedAt).toISOString(),
            })
          );
        },
        { timeout: 5000, interval: 20 }
      );
      const deadline = (await details()).deadline;
      if (deadline === null) throw new Error('Missing model deadline');
      expect(deadline).toBeGreaterThanOrEqual(handoffStart + 600_000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 600_000);
      vi.setSystemTime(Date.now() + 9 * 60_000);
      await release('planner-observation');
      await held('prerequisite-verification');
      await vi.waitFor(
        async () => {
          expect(await details()).toMatchObject({ phase: 'freshness' });
        },
        { timeout: 5000, interval: 20 }
      );
      await vi.waitFor(
        async () => {
          const activity = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json().meta.activity;
          expect(activity.items).toContainEqual(
            expect.objectContaining({
              category: 'checking-plan-freshness',
              startedAt: expect.any(String),
            })
          );
        },
        { timeout: 5000, interval: 20 }
      );
      await release('prerequisite-verification');
      await vi.waitFor(
        async () => {
          expect(await details()).toMatchObject({
            phase: 'succeeded',
            deadline,
            result: { kind: 'preview' },
          });
        },
        { timeout: 5000, interval: 20 }
      );
      await vi.waitFor(
        async () => {
          const board = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json();
          expect(board.entities.plans[`plan:${id}`]).toMatchObject({
            deadline: new Date(deadline).toISOString(),
            phase: 'succeeded',
          });
          expect(
            board.meta.activity.items.some(
              (item: { category: string }) => item.category === 'planning'
            )
          ).toBe(false);
        },
        { timeout: 5000, interval: 20 }
      );
      await vi.waitFor(
        async () => {
          const activity = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json().meta.activity;
          expect(
            activity.items.some(
              (item: { category: string }) => item.category === 'checking-plan-freshness'
            )
          ).toBe(false);
        },
        { timeout: 5000, interval: 20 }
      );
      expect((await running.schedule()).state.admissions).toEqual([]);
      expect(
        (await host.calls()).filter(
          (call) => call.binary === 'gh' && call.args[0] === 'issue' && call.args[1] === 'list'
        )
      ).toHaveLength(1);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await running.close();
      running = await startFactory(configuration);
      expect(await details()).toMatchObject({ phase: 'succeeded', deadline });
      expect(
        (await host.calls()).filter(
          (call) => call.args[1] === 'start' && !call.args.includes('--help')
        )
      ).toHaveLength(1);
    } finally {
      await Promise.all(boundaries.map(release));
      await running?.close();
      vi.useRealTimers();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);
