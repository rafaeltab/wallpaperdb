import { writeFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { expect, vi } from 'vitest';
import { startFactory } from '../../src/composition/index.js';
import type {
  FactoryV2Command,
  FactoryV2CommandReceipt,
  FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';
import { protocol, serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { initializeState } from '@wallpaperdb/factory-platform';
import type { ExecutionSettings } from '@wallpaperdb/factory-capabilities/job';

export type Running = Awaited<ReturnType<typeof startFactory>>;
// Quarantined: https://github.com/rafaeltab/wallpaperdb/issues/1428
export const quarantinedTests = {
  tags: [...serviceCompositionTests.tags, 'status/flaky', 'status/quarantined'],
};
export async function composed(
  check: (fixture: {
    running: Running;
    host: Awaited<ReturnType<typeof protocol>>;
    save: (patch: object) => Promise<void>;
    reopen: () => Promise<Running>;
  }) => Promise<void>,
  options: object = {},
  initialControl?: { paused: boolean; execution?: ExecutionSettings }
) {
  const host = await protocol({ origin: true });
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const configuration = {
    lost: false,
    base: host.base,
    planning: {
      issues: [
        {
          number: 577,
          title: 'Selected v2 issue',
          body: 'Implement only this issue',
          state: 'OPEN',
          url: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
          author: { login: 'rafaeltab' },
          labels: [{ id: 'L1', name: 'ready-for-agent', color: 'abcdef' }],
          assignees: [],
          comments: [],
          updatedAt: '2026-11-06T12:00:00Z',
        },
      ],
    },
    planner: { proposal: { deferred: [] } },
    ...options,
  };
  const save = (patch: object) => host.save({ ...configuration, ...patch });
  let running: Running | undefined;
  try {
    await save({});
    await writeFile(`${host.directory}/authorization`, 'Bearer controlled-protocol');
    if (initialControl) {
      initializeState(`${host.directory}/state`);
      expect(
        await Effect.runPromise(
          fileScheduleStore(`${host.directory}/state`).save({
            revision: 0,
            paused: initialControl.paused,
            execution: initialControl.execution,
            concurrency: 1,
            allowance: 1,
            admissions: [],
          })
        )
      ).toBe(true);
    }
    const open = () =>
      startFactory({
        FACTORY_AGENT_RECONCILIATION_LIMIT: '0',
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
        FACTORY_T3_MCP_ENDPOINT: 'http://127.0.0.1:1/mcp',
        FACTORY_T3_MCP_AUTHORIZATION_FILE: `${host.directory}/authorization`,
      });
    running = await open();
    await check({
      running,
      host,
      save,
      reopen: async () => {
        await running?.close();
        running = await open();
        return running;
      },
    });
  } finally {
    await running?.close();
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}
export async function action(running: Running, kind: FactoryV2Command['kind'], target?: string) {
  return vi.waitFor(
    async () => {
      const snapshot = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const candidate = Object.values(snapshot.entities.actions).find(
        (a) => a.kind === kind && (!target || a.targetId === target)
      );
      if (candidate?.availability.state !== 'available')
        throw new Error(`${kind} is not available`);
      return { actionId: candidate.id, precondition: candidate.availability.precondition };
    },
    { timeout: 10000, interval: 40 }
  );
}
export async function receipt(
  running: Running,
  id: string,
  expected: 'succeeded' | 'rejected' = 'succeeded'
) {
  const terminal = await vi.waitFor(
    async () => {
      const value = (
        await running.app.inject(`/api/v2/commands/${id}`)
      ).json<FactoryV2CommandReceipt>();
      expect(['succeeded', 'rejected', 'uncertain'], `Command ${id} is still pending`).toContain(
        value.state
      );
      return value;
    },
    { timeout: 30000, interval: 40 }
  );
  const codes = terminal.reasons.map((reason) => reason.code).join(', ');
  expect(terminal.state, `Command ${id} ended with reason codes: ${codes || 'none'}`).toBe(
    expected
  );
  return terminal;
}
export async function start(running: Running) {
  const request = {
    ...(await action(running, 'start', 'issue:rafaeltab/wallpaperdb/577')),
    commandId: '00000000-0000-4000-8000-000000000031',
    kind: 'start',
    payload: { context: 'Only issue 577. Keep the approved boundary.' },
  };
  const response = await running.app.inject({
    method: 'POST',
    url: '/api/v2/commands',
    payload: request,
  });
  expect(response.statusCode, response.body).toBe(202);
  const result = await receipt(running, request.commandId);
  expect(result.result).toEqual({ jobId: 'job:rafaeltab/wallpaperdb/577' });
  return { request, result };
}
