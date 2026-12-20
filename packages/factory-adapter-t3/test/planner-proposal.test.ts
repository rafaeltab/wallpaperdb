import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { t3Planner } from '../src/index.js';
import { drivenAdapterIntegrationTests, protocol } from '@wallpaperdb/factory-test-fixtures';

const input = {
  issues: [],
  job: { kind: 'empty' as const },
  capacity: { concurrency: 1, admission: 1 },
};
const deferred = [{ issue: 580, reason: 'Waits for its blocker' }];

it(
  'recovers a run prompted before the selection was retired without returning its empty selection',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const attempt = { requestId: 'before-retirement', deadline: Date.now() + 60000 };
      await host.save({ planner: { status: 'running', proposal: { selected: [], deferred } } });
      const launched = t3Planner(config);
      const controller = new AbortController();
      const pending = Effect.runPromise(launched.propose(input, attempt), {
        signal: controller.signal,
      }).catch(() => undefined);
      await vi.waitFor(
        async () => expect((await host.calls()).some((call) => call.args[1] === 'show')).toBe(true),
        { timeout: 5000, interval: 20 }
      );
      controller.abort();
      await pending;
      await host.save({ planner: { proposal: { selected: [], deferred } } });
      const recovered = await Effect.runPromise(t3Planner(config).propose(input, attempt));
      expect(recovered).toEqual({ deferred });
      expect(recovered).not.toHaveProperty('selected');
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'rejects a planner reply that still proposes work through a selection',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({
        planner: {
          proposal: {
            selected: [{ issue: 580, reason: 'Retired selection', includeCodeFromIssues: [] }],
            deferred,
          },
        },
      });
      const planner = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      });
      await expect(Effect.runPromise(planner.propose(input))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
