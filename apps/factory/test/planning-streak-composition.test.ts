import { Effect } from 'effect';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { t3Planner } from '@wallpaperdb/factory-adapter-t3';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import type { BoardSnapshot } from '@wallpaperdb/factory-capabilities/board';
import { requireFixture } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { expireModel } from './fixtures/model-expiry.js';

it(
  'keeps a nonexhausted streak through manual previews, pause/resume and empty discovery',
  serviceCompositionTests,
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 8, 12));
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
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
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    const planning = {
      issues: [
        {
          number: 581,
          title: 'Repair planning',
          body: 'Implement bounded planning',
          state: 'OPEN',
          url: 'https://github.com/rafaeltab/wallpaperdb/issues/581',
          author: { login: 'rafaeltab' },
          labels: [{ name: 'ready-for-agent' }],
          comments: [],
        },
      ],
    };
    const planner = {
      status: 'running',
      interruptCompletes: true,
      proposal: { selected: [], deferred: [] },
    };
    const settlement = 'planner-settle';
    const release = `${host.directory}/release-${settlement}`;
    try {
      await host.save({ planning, planner, holds: [settlement] });
      running = await startFactory(configuration);
      await vi.waitFor(
        async () =>
          expect(
            (await host.calls()).filter((c) => c.args[1] === 'start' && !c.args.includes('--help'))
          ).toHaveLength(1),
        { timeout: 6000, interval: 20 }
      );
      const controls = (await running.schedule()).state;
      expect(
        await running.configure({
          revision: controls.revision,
          concurrency: controls.concurrency,
          allowance: controls.allowance,
          paused: true,
        })
      ).toBe('saved');
      await expireModel(host, 11 * 60000);
      await vi.waitFor(
        async () =>
          expect(
            (await requireFixture(running, 'running').app.inject('/api/v2/board')).json().meta
              .factory.planning.consecutiveModelDeadlineFailures
          ).toBe(1),
        { timeout: 6000, interval: 20 }
      );
      // Keep cleanup pending until the failure notice is visible.
      await vi.waitFor(
        async () =>
          expect(await readFile(`${host.directory}/held-${settlement}`, 'utf8')).toBe(settlement),
        { timeout: 6000, interval: 20 }
      );
      await writeFile(release, 'Failure notice observed');
      const owner = t3Planner({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        stateDirectory: `${configuration.FACTORY_STATE}/planner`,
      });
      await vi.waitFor(
        async () =>
          expect(await Effect.runPromise(owner.ownership(false))).toMatchObject({
            phase: 'failed',
            retired: true,
          }),
        { timeout: 6000, interval: 20 }
      );
      await host.save({ planning, planner: { ...planner, status: 'completed' } });
      const snapshot = (await running.app.inject('/api/v2/board')).json<BoardSnapshot>();
      const action = Object.values(snapshot.entities.actions).find(
        (a) => a.kind === 'preview-plan'
      );
      if (action?.availability.state !== 'available') throw new Error('Missing manual preview');
      const commandId = randomUUID();
      expect(
        (
          await running.app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: {
              commandId,
              actionId: action.id,
              precondition: action.availability.precondition,
              kind: 'preview-plan',
              payload: {},
            },
          })
        ).statusCode
      ).toBe(202);
      let planId = '';
      await vi.waitFor(
        async () => {
          const receipt = (
            await requireFixture(running, 'running').app.inject(`/api/v2/commands/${commandId}`)
          ).json();
          expect(receipt.state).toBe('succeeded');
          planId = receipt.result.planId;
          expect(
            (
              await requireFixture(running, 'running').app.inject(
                `/api/v2/plans/${encodeURIComponent(planId)}`
              )
            ).json().attempt.phase
          ).toBe('succeeded');
        },
        { timeout: 6000, interval: 20 }
      );
      expect(
        (await running.app.inject('/api/v2/board')).json().meta.factory.planning
          .consecutiveModelDeadlineFailures
      ).toBe(1);
      await host.save({ planning: { issues: [] }, planner });
      const paused = (await running.schedule()).state;
      expect(
        await running.configure({
          revision: paused.revision,
          concurrency: paused.concurrency,
          allowance: paused.allowance,
          paused: false,
        })
      ).toBe('saved');
      vi.setSystemTime(Date.now() + 5 * 60000);
      await vi.waitFor(
        async () => {
          const board = (
            await requireFixture(running, 'running').app.inject('/api/v2/board')
          ).json();
          expect(board.meta.factory.paused).toBe(false);
          expect(board.meta.factory.planning.consecutiveModelDeadlineFailures).toBe(1);
        },
        { timeout: 5000, interval: 20 }
      );
      expect(
        (await running.app.inject('/api/v2/board')).json().meta.factory.planning.notice?.id
      ).toBe(snapshot.meta.factory.planning.notice?.id);
    } finally {
      await writeFile(release, 'cleanup');
      await running?.close();
      vi.useRealTimers();
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);
