import { readFile, rename, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import type {
  FactoryV2Command,
  FactoryV2CommandReceipt,
  FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { fileScheduleStore, fileStore } from '@wallpaperdb/factory-adapter-store';
import { initializeState } from '@wallpaperdb/factory-platform';
import type { ExecutionSettings } from '@wallpaperdb/factory-capabilities/job';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

type Running = Awaited<ReturnType<typeof startFactory>>;
async function composed(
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
    planner: { proposal: { selected: [], deferred: [] } },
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
async function action(running: Running, kind: FactoryV2Command['kind'], target?: string) {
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
async function receipt(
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
async function start(running: Running) {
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
async function stageMessages(host: Awaited<ReturnType<typeof protocol>>) {
  return (await host.calls()).flatMap((call) => {
    if (call.binary !== 't3') return [];
    if (call.args[0] === 'acp-mcp-call' && call.args[1] === 't3_thread_send') {
      const { message } = JSON.parse(call.args[2]);
      if (typeof message !== 'string') throw new Error('Missing stage message');
      return [message];
    }
    return ['send', 't3_thread_send'].includes(call.args[1]) && !call.args.includes('--help')
      ? [String(call.args[3])]
      : [];
  });
}

it(
  'accepts a Start precondition read before a sync that found no new information',
  serviceCompositionTests,
  ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const issueId = 'issue:rafaeltab/wallpaperdb/577';
    return composed(
      async ({ running }) => {
        const read = async () =>
          (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        const tick = (check: (board: FactoryV2Snapshot) => void) =>
          vi.waitFor(
            async () => {
              await vi.advanceTimersByTimeAsync(1000);
              check(await read());
            },
            { timeout: 10000, interval: 40 }
          );
        await tick((board) =>
          expect(board.entities.actions[`action:start/${issueId}`]?.availability.state).toBe(
            'available'
          )
        );
        const before = await read();
        const action = before.entities.actions[`action:start/${issueId}`];
        if (action.availability.state !== 'available') throw new Error('Start unavailable');
        const observed = before.entities.issues[issueId].observation?.attemptedAt;

        await tick((board) =>
          expect(board.entities.issues[issueId].observation?.attemptedAt).toBeGreaterThan(
            observed ?? 0
          )
        );

        const response = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: {
            commandId: '00000000-0000-4000-8000-000000001108',
            kind: 'start',
            actionId: action.id,
            precondition: action.availability.precondition,
            payload: { context: '' },
          },
        });
        expect(response.statusCode, response.body).toBe(202);
      },
      {},
      { paused: false }
    );
  }
);

it(
  'retains a reserved admission across worker preflight failure and launches once after capabilities recover',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host, save, reopen }) => {
        const execution = {
          model: 'gpt-6.2-sol',
          effort: 'high',
          mode: 'fast',
          permissionLevel: 'auto',
        };
        const configure = {
          ...(await action(running, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000081',
          kind: 'configure',
          payload: {
            paused: false,
            concurrency: { kind: 'limited', maximum: 1 },
            admissionAllowance: { kind: 'limited', maximum: 1 },
            execution,
          },
        };
        expect(
          (
            await running.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: configure,
            })
          ).statusCode
        ).toBe(202);
        await receipt(running, configure.commandId);
        await vi.waitFor(
          async () => {
            expect(
              JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).requestId
            ).toEqual(expect.any(String));
            expect(
              (await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read())).cycle
            ).toBeUndefined();
          },
          { timeout: 10000, interval: 40 }
        );
        await save({
          executionCatalog: {
            runtimeMode: 'full-access',
            providers: [
              { providerInstanceId: 'codex', constraints: ['Temporarily unavailable'], models: [] },
            ],
          },
        });
        const request = {
          ...(await action(running, 'start', 'issue:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000082',
          kind: 'start',
          payload: { context: 'Only this issue' },
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        await vi.waitFor(
          async () =>
            expect(
              (await running.app.inject(`/api/v2/commands/${request.commandId}`)).json()
            ).toMatchObject({ state: 'uncertain' }),
          { timeout: 10000, interval: 40 }
        );
        expect(await Effect.runPromise(fileStore(`${host.directory}/state`).read())).toBeNull();
        expect(
          (await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read())).admissions
        ).toHaveLength(1);
        await running.close();
        await save({});
        const setInterval = globalThis.setInterval;
        // Let the reopened scheduler and board observe the recovered catalog sooner.
        const intervals = vi
          .spyOn(globalThis, 'setInterval')
          .mockImplementation((handler, ms, ...args) =>
            setInterval(handler, ms === 1000 ? 100 : ms, ...args)
          );
        const restarted = await reopen().finally(() => {
          intervals.mockRestore();
        });
        await vi.waitFor(
          async () => {
            const board = (await restarted.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
              executionSettings: execution,
              execution: { state: 'known', value: { state: 'running' } },
            });
          },
          { timeout: 10000, interval: 40 }
        );
        const workers = (await host.calls()).filter(
          (c) => c.args[1] === 't3_thread_launch' && JSON.parse(c.args[2]).workspaceStrategy
        );
        expect(workers).toHaveLength(1);
        expect(
          (await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read())).admissions
        ).toHaveLength(1);
      },
      {},
      { paused: true }
    )
);
it(
  'retains fresh retry availability when capability preflight fails before sending',
  serviceCompositionTests,
  ({ onTestFinished }) => {
    const setInterval = globalThis.setInterval;
    // Let the composed scheduler and board observe the retry state sooner.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    onTestFinished(() => {
      intervals.mockRestore();
    });
    return composed(
      async ({ running, host, save }) => {
        await start(running);
        const launch = (await host.calls()).find(
          (call) =>
            call.args[1] === 't3_thread_launch' && JSON.parse(call.args[2]).workspaceStrategy
        );
        if (!launch) throw new Error('Missing initial worker launch');
        const branch = JSON.parse(launch.args[2]).workspaceStrategy.branch;
        const path = `${host.directory}/resource-${branch.replaceAll('/', '-')}.json`;
        const original = JSON.parse(await readFile(path, 'utf8'));
        await writeFile(path, JSON.stringify({ ...original, status: 'completed' }));
        const incomplete = {
          messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
        };
        await save({
          ...incomplete,
          executionCatalog: {
            runtimeMode: 'full-access',
            providers: [
              { providerInstanceId: 'codex', constraints: ['Temporarily unavailable'], models: [] },
            ],
          },
        });
        const failed = {
          ...(await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000083',
          kind: 'retry',
          payload: {},
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: failed }))
            .statusCode
        ).toBe(202);
        await vi.waitFor(
          async () =>
            expect(
              (await running.app.inject(`/api/v2/commands/${failed.commandId}`)).json()
            ).toMatchObject({ state: 'uncertain' }),
          { timeout: 10000, interval: 40 }
        );
        expect(
          (await host.calls()).filter(
            (c) => c.args[1] === 't3_thread_launch' && JSON.parse(c.args[2]).workspaceStrategy
          )
        ).toHaveLength(1);
        expect(
          (await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read())).resuming ??
            []
        ).toHaveLength(0);
        await save(incomplete);
        const retry = {
          ...failed,
          ...(await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000084',
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: retry }))
            .statusCode
        ).toBe(202);
        await receipt(running, retry.commandId);
        expect(
          (await host.calls()).filter(
            (c) => c.args[1] === 't3_thread_launch' && JSON.parse(c.args[2]).workspaceStrategy
          )
        ).toHaveLength(2);
        expect(
          (await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read())).admissions
        ).toHaveLength(1);
      },
      { parallel: true },
      {
        paused: false,
        execution: { model: 'gpt-6.2-sol', effort: 'high', mode: 'fast', permissionLevel: 'auto' },
      }
    );
  }
);
it(
  'reads saved ignored CI checks immediately and after a Factory restart',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, reopen }) => {
        const policy = async (server: Running) => {
          const response = await server.app.inject('/api/v2/ci-policy');
          expect(response.statusCode).toBe(200);
          expect(response.headers['cache-control']).toBe('no-store');
          return response.json();
        };
        expect(await policy(running)).toEqual({ ignoredCiChecks: [] });
        const configure = {
          ...(await action(running, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000033',
          kind: 'configure',
          payload: {
            paused: true,
            concurrency: { kind: 'unlimited' },
            admissionAllowance: { kind: 'unlimited' },
            ignoredCiChecks: ['Report diagnostics'],
          },
        };
        expect(
          (
            await running.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: configure,
            })
          ).statusCode
        ).toBe(202);
        await receipt(running, configure.commandId);
        expect(await policy(running)).toEqual({ ignoredCiChecks: ['Report diagnostics'] });
        const restarted = await reopen();
        expect(await policy(restarted)).toEqual({ ignoredCiChecks: ['Report diagnostics'] });
        expect(
          (await restarted.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.factory
        ).toMatchObject({ ignoredCiChecks: ['Report diagnostics'] });
      },
      {},
      { paused: true }
    )
);

it(
  'reports oversized ignored CI policy in the rejected command receipt',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running }) => {
        const configure = {
          ...(await action(running, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000093',
          kind: 'configure',
          payload: {
            paused: true,
            concurrency: { kind: 'unlimited' },
            admissionAllowance: { kind: 'unlimited' },
            // Larger than the scheduler's policy budget, within the HTTP request limit.
            ignoredCiChecks: ['A'.repeat(17000)],
          },
        };
        const response = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: configure,
        });
        expect(response.statusCode, response.body).toBe(202);
        expect(await receipt(running, configure.commandId, 'rejected')).toMatchObject({
          result: null,
          reasons: [
            {
              code: 'invalid-ci-rules',
              message: 'The list of ignored CI check names is too large.',
            },
          ],
        });
      },
      {},
      { paused: true }
    )
);

it(
  'saves execution controls through HTTP, reloads them after restart and launches the selected worker',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host, reopen }) => {
        const execution = {
          model: 'gpt-6.2-sol',
          effort: 'high',
          mode: 'fast',
          permissionLevel: 'auto',
        };
        const command = {
          ...(await action(running, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000074',
          kind: 'configure',
          payload: {
            paused: false,
            concurrency: { kind: 'limited', maximum: 1 },
            admissionAllowance: { kind: 'limited', maximum: 1 },
            execution,
          },
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: command }))
            .statusCode
        ).toBe(202);
        await receipt(running, command.commandId);
        const restarted = await reopen();
        await vi.waitFor(
          async () => {
            const board = (await restarted.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(board.meta.factory).toMatchObject({
              execution,
              executionCatalog: {
                providers: [
                  expect.objectContaining({
                    id: 'codex',
                    models: expect.arrayContaining([
                      expect.objectContaining({ id: 'gpt-6.2-sol' }),
                    ]),
                  }),
                ],
              },
            });
          },
          { timeout: 10000, interval: 40 }
        );
        await start(restarted);
        expect(
          (await Effect.runPromise(fileScheduleStore(`${host.directory}/state`).read()))
            .admissions[0]
        ).toMatchObject({ execution });
        const worker = (await host.calls())
          .filter((c) => c.args[1] === 't3_thread_launch')
          .map((c) => JSON.parse(c.args[2]))
          .find((r) => r.workspaceStrategy);
        expect(worker).toMatchObject({
          modelSelection: { model: execution.model },
          runtimeMode: 'auto',
        });
        const changed = {
          ...command,
          ...(await action(restarted, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000075',
          payload: {
            ...command.payload,
            execution: { ...execution, model: 'gpt-6.1-sol', mode: 'standard' },
          },
        };
        expect(
          (
            await restarted.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: changed,
            })
          ).statusCode
        ).toBe(202);
        await receipt(restarted, changed.commandId);
        const reopened = await reopen();
        await vi.waitFor(
          async () => {
            const current = (await reopened.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(current.meta.factory.execution?.model).toBe('gpt-6.1-sol');
            expect(current.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
              executionSettings: execution,
              execution: { state: 'known', value: { state: 'running' } },
            });
          },
          { timeout: 10000, interval: 40 }
        );
      },
      {
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            { providerInstanceId: 'codex', constraints: [], omittedModels: 2, models: [] },
          ],
        },
        executionSearchCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'codex',
              constraints: [],
              models: ['gpt-6.1-sol', 'gpt-6.2-sol'].map((id) => ({
                id,
                options: [
                  { id: 'reasoningEffort', values: ['high'] },
                  { id: 'serviceTier', values: ['default', 'priority'] },
                ],
              })),
            },
          ],
        },
      },
      { paused: true }
    )
);

it(
  'saves Claude execution controls through HTTP and launches the worker on Claude',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host, reopen }) => {
        const execution = {
          provider: 'claudeAgent',
          model: 'claude-opus-5-5',
          effort: 'max',
          mode: 'fast',
          ultracode: true,
          permissionLevel: 'auto',
        };
        const command = {
          ...(await action(running, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000076',
          kind: 'configure',
          payload: {
            paused: false,
            concurrency: { kind: 'limited', maximum: 1 },
            admissionAllowance: { kind: 'limited', maximum: 1 },
            execution,
          },
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: command }))
            .statusCode
        ).toBe(202);
        await receipt(running, command.commandId);
        const restarted = await reopen();
        await vi.waitFor(
          async () => {
            const board = (await restarted.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(board.meta.factory.execution).toEqual(execution);
          },
          { timeout: 10000, interval: 40 }
        );
        await start(restarted);
        const worker = (await host.calls())
          .filter((c) => c.args[1] === 't3_thread_launch')
          .map((c) => JSON.parse(c.args[2]))
          .find((r) => r.workspaceStrategy);
        expect(worker).toMatchObject({
          modelSelection: {
            instanceId: 'claudeAgent',
            model: 'claude-opus-5-5',
            options: [
              { id: 'effort', value: 'max' },
              { id: 'fastMode', value: true },
              { id: 'ultracode', value: true },
            ],
          },
          runtimeMode: 'auto',
        });
      },
      {
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'claudeAgent',
              constraints: [],
              models: [
                {
                  id: 'claude-opus-5-5',
                  options: [
                    { id: 'effort', values: ['max'] },
                    { id: 'ultracode', values: [false, true] },
                    { id: 'fastMode', values: [false, true] },
                  ],
                },
              ],
            },
          ],
        },
      },
      { paused: true }
    )
);

it(
  'saves Antigravity execution controls through HTTP and launches the worker on Antigravity',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host, reopen }) => {
        const execution = {
          provider: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'xhigh',
          mode: null,
          permissionLevel: 'auto-accept-edits',
        };
        const command = {
          ...(await action(running, 'configure')),
          commandId: '00000000-0000-4000-8000-000000000077',
          kind: 'configure',
          payload: {
            paused: false,
            concurrency: { kind: 'limited', maximum: 1 },
            admissionAllowance: { kind: 'limited', maximum: 1 },
            execution,
          },
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: command }))
            .statusCode
        ).toBe(202);
        await receipt(running, command.commandId);
        const restarted = await reopen();
        await vi.waitFor(
          async () => {
            const board = (await restarted.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(board.meta.factory.execution).toEqual(execution);
          },
          { timeout: 10000, interval: 40 }
        );
        await start(restarted);
        const worker = (await host.calls())
          .filter((c) => c.args[1] === 't3_thread_launch')
          .map((c) => JSON.parse(c.args[2]))
          .find((r) => r.workspaceStrategy);
        expect(worker).toMatchObject({
          modelSelection: {
            instanceId: 'antigravity',
            model: 'gemini-4-neon',
            options: [{ id: 'thought_level', value: 'xhigh' }],
          },
          runtimeMode: 'auto-accept-edits',
        });
      },
      {
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'antigravity',
              constraints: [],
              runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
              models: [
                {
                  id: 'gemini-4-neon',
                  options: [{ id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'] }],
                },
              ],
            },
          ],
        },
      },
      { paused: true }
    )
);

it.each(['missing receipt', 'dirty checkout', 'mismatched receipt commit'])(
  'requires attention and releases capacity when implementation ends without success: %s',
  serviceCompositionTests,
  (cause) => {
    const setInterval = globalThis.setInterval;
    // Let the scheduler and board observe the failed implementation sooner.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    return composed(async ({ running, host, save }) => {
      await start(running);
      let text = 'Implementation incomplete. No repair established.';
      if (cause !== 'missing receipt') {
        const prior = JSON.parse(await readFile(`${host.directory}/resource.json`, 'utf8'));
        if (cause === 'dirty checkout')
          await writeFile(`${prior.worktreePath}/unfinished.txt`, 'Preserve unfinished work');
        text = JSON.stringify({
          jobId: prior.title.match(/\[factory:(.*)\]$/)[1],
          base: host.base,
          version: 1,
          kind: 'state',
          implemented: '577',
          checked: cause === 'mismatched receipt commit' ? 'f'.repeat(40) : host.base,
          checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
        });
      }
      await save({
        overrides: { status: 'completed' },
        messages: [
          {
            role: 'assistant',
            runId: 'run-1',
            text,
          },
        ],
      });
      await vi.waitFor(
        async () => {
          const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            stage: 'implementation',
            activity: 'manual-recovery',
            execution: { state: 'known', value: { state: 'finished', runId: 'run-1' } },
            occupiesCapacity: false,
          });
          expect(board.entities.items['item:issue:rafaeltab/wallpaperdb/577']).toMatchObject({
            status: { code: 'manual-recovery', active: false },
            attention: { state: 'required' },
          });
          expect(board.meta.factory.concurrency.occupied).toBe(0);
          expect(board.meta.factory.admission.consumed).toBe(1);
          expect(
            board.entities.actions['action:retry/job:rafaeltab/wallpaperdb/577']
          ).toMatchObject({
            availability: { state: 'available' },
          });
        },
        { timeout: 8000, interval: 40 }
      );
      expect(await stageMessages(host)).toHaveLength(0);
    }).finally(() => {
      intervals.mockRestore();
    });
  }
);

it(
  'resets reconciliation only for the observed job, stage, run and control revision',
  serviceCompositionTests,
  () =>
    composed(async ({ running, save }) => {
      await start(running);
      await save({
        overrides: { status: 'completed' },
        messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
      });
      const url = '/api/v2/reconciliation-resets/577';
      const board = () => running.app.inject('/api/v2/board');
      await vi.waitFor(
        async () => {
          expect(
            (await board()).json().entities.jobs['job:rafaeltab/wallpaperdb/577']
          ).toMatchObject({
            activity: 'manual-recovery',
          });
        },
        { timeout: 10000 }
      );
      const response = await running.app.inject(url);
      expect(response.statusCode, response.body).toBe(200);
      const target = response.json();
      expect(target).toMatchObject({
        jobId: expect.any(String),
        index: expect.any(Number),
        runId: 'run-1',
        revision: expect.any(Number),
      });
      const submit = (payload: object) => running.app.inject({ method: 'POST', url, payload });
      expect((await submit({ ...target, runId: 'stale-run' })).statusCode).toBe(409);
      expect(await submit(target)).toMatchObject({ statusCode: 204 });
      expect((await submit(target)).statusCode).toBe(409);
      await vi.waitFor(
        async () => {
          const observed = await running.app.inject(url);
          expect(observed.statusCode).toBe(200);
          expect(observed.json().revision).toBeGreaterThan(target.revision);
        },
        { timeout: 10000 }
      );
      expect((await board()).json().meta.factory.admission.consumed).toBe(1);
    })
);

it(
  'continues an implementation repaired by an ordinary message in its existing thread',
  serviceCompositionTests,
  () => {
    const setInterval = globalThis.setInterval;
    // Let the scheduler and board observe the repair sooner with real provider I/O.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    return composed(async ({ running, host, save }) => {
      await start(running);
      const resourcePath = `${host.directory}/resource.json`;
      const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
      await writeFile(resourcePath, JSON.stringify({ ...prior, status: 'completed' }));
      await save({
        messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
      });
      const stopped = await vi.waitFor(
        async () => {
          const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            activity: 'manual-recovery',
            occupiesCapacity: false,
          });
          return board;
        },
        { timeout: 8000, interval: 40 }
      );
      await writeFile(
        `${prior.worktreePath}/repaired.txt`,
        'Manually repaired in the existing session'
      );
      execFileSync('git', ['add', 'repaired.txt'], { cwd: prior.worktreePath });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '-m',
          'Manual repair',
        ],
        { cwd: prior.worktreePath }
      );
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: prior.worktreePath,
        encoding: 'utf8',
      }).trim();
      await save({
        holdReview: true,
        messages: [
          {
            role: 'assistant',
            runId: 'manual-repair-2',
            text: JSON.stringify({
              jobId: prior.title.match(/\[factory:(.*)\]$/)[1],
              base: host.base,
              version: 1,
              kind: 'state',
              implemented: '577',
              checked: commit,
              checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
            }),
          },
        ],
      });
      await writeFile(
        resourcePath,
        JSON.stringify({
          ...prior,
          status: 'completed',
          latestRunId: 'manual-repair-2',
          runCount: 2,
        })
      );
      const continued = await vi.waitFor(
        async () => {
          const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            stage: 'review',
            occupiesCapacity: true,
          });
          expect(board.meta.factory.admission.consumed).toBe(1);
          return board;
        },
        { timeout: 8000, interval: 40 }
      );
      expect(
        (await host.calls()).filter(
          (call) =>
            call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
      if (process.env.FACTORY_MANUAL_REPAIR_DEMO === '1')
        console.info(
          JSON.stringify(
            {
              scenario: 'Same-thread manual implementation repair, isolated protocols',
              before: stopped.entities.jobs['job:rafaeltab/wallpaperdb/577'],
              after: continued.entities.jobs['job:rafaeltab/wallpaperdb/577'],
              admission: continued.meta.factory.admission,
              workerStarts: (await host.calls()).filter(
                (call) =>
                  call.binary === 't3' &&
                  call.args[1] === 'start' &&
                  call.args.includes('--worktree')
              ).length,
            },
            null,
            2
          )
        );
      const sends = await stageMessages(host);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('Use $review-loop');
      expect(sends[0]).toContain('Factory instruction ');
      expect(sends[0]).not.toContain('expected run ordinal');
      expect(await readFile(`${prior.worktreePath}/repaired.txt`, 'utf8')).toBe(
        'Manually repaired in the existing session'
      );
    }).finally(() => {
      intervals.mockRestore();
    });
  }
);

it(
  'retains manual repair across restart and rejects incompatible follow-up state',
  serviceCompositionTests,
  ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // Advance the composed observation loops while real provider I/O settles.
    const waitForObservation = (check: () => Promise<void>, timeout = 8000) =>
      vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1000);
          await check();
        },
        { timeout, interval: 40 }
      );
    return composed(async ({ running, host, save, reopen }) => {
      await start(running);
      const resourcePath = `${host.directory}/resource.json`;
      const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
      const jobId = prior.title.match(/\[factory:(.*)\]$/)[1];
      let active = running;
      const result = (commit = host.base) =>
        JSON.stringify({
          jobId,
          base: host.base,
          version: 1,
          kind: 'state',
          implemented: '577',
          checked: commit,
          checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
        });
      const turn = async (
        id: string,
        ordinal: number,
        status: string,
        text: string,
        messageRun = id
      ) => {
        await save({
          messages: [
            {
              role: 'assistant',
              runId: messageRun,
              text: messageRun === id ? text : text.replace(host.base, 'f'.repeat(40)),
            },
          ],
        });
        const pendingObservation = `${resourcePath}.next`;
        await writeFile(
          pendingObservation,
          JSON.stringify({ ...prior, status, latestRunId: id, runCount: ordinal })
        );
        await rename(pendingObservation, resourcePath);
      };
      const recovery = (runId: string) =>
        waitForObservation(async () => {
          const board = (await active.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            activity: 'manual-recovery',
            occupiesCapacity: false,
            execution: { state: 'known', value: { runId } },
          });
          expect(board.meta.factory.admission.consumed).toBe(1);
        });
      await turn('run-1', 1, 'completed', 'Implementation incomplete.');
      await recovery('run-1');
      active = await reopen();
      await turn('repair-2', 2, 'running', 'Working on the manual repair.');
      await waitForObservation(async () => {
        const board = (await active.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
          occupiesCapacity: true,
          execution: { state: 'known', value: { runId: 'repair-2', state: 'running' } },
        });
        expect(board.entities.actions['action:retry/job:rafaeltab/wallpaperdb/577']).toMatchObject({
          availability: { state: 'disabled' },
        });
      });
      expect(await stageMessages(host)).toHaveLength(0);
      await turn('repair-2', 2, 'completed', result('f'.repeat(40)));
      await recovery('repair-2');
      active = await reopen();
      await turn('repair-3', 3, 'completed', result(), 'repair-2');
      await recovery('repair-3');
      expect(await stageMessages(host)).toHaveLength(0);
      await turn('repair-4', 4, 'completed', result());
      await waitForObservation(async () => {
        const board = (await active.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
          stage: 'review',
        });
        expect(board.meta.factory.admission.consumed).toBe(1);
      });
      expect(
        (await host.calls()).filter(
          (call) =>
            call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
      const sends = await stageMessages(host);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('Factory instruction ');
      expect(sends[0]).not.toContain('expected run ordinal');
      await save({ complete: true, overrides: { status: 'completed' } });
      // Wait for the repaired thread to publish its PR before checking CI observation.
      await waitForObservation(async () => {
        const pr = JSON.parse(await readFile(`${host.directory}/pr.json`, 'utf8'));
        expect(pr).toMatchObject({
          url: expect.any(String),
          headRefName: prior.branch,
          headRefOid: host.base,
        });
        expect(JSON.parse(await readFile(resourcePath, 'utf8'))).toMatchObject({
          threadId: prior.threadId,
          branch: prior.branch,
          stage: 'publication',
          status: 'completed',
          pullRequests: [{ url: pr.url }],
        });
      }, 10000);
      await waitForObservation(async () => {
        const state = await active.schedule();
        expect(
          state.jobs.find((job) => job.kind === 'job' && job.intent.issue === 577)
        ).toMatchObject({ delivery: { stage: 'ci', ready: true } });
      }, 10000);
      expect(await stageMessages(host)).toHaveLength(2);
    });
  }
);

it(
  'retains a question first observed on a manual repair run across restart',
  serviceCompositionTests,
  ({ onTestFinished }) => {
    const setInterval = globalThis.setInterval;
    // Establish the waiting question sooner, then let the reopened factory observe at its usual cadence.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    onTestFinished(() => {
      intervals.mockRestore();
    });
    return composed(async ({ running, host, save, reopen }) => {
      await start(running);
      const resourcePath = `${host.directory}/resource.json`;
      const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
      await save({
        messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
      });
      await writeFile(resourcePath, JSON.stringify({ ...prior, status: 'completed' }));
      await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577');
      const question = {
        itemId: 'repair-question',
        runId: 'repair-2',
        sourceThreadId: prior.threadId,
        visibility: 'local',
        type: 'user_input_request',
        text: 'Which repair behavior?',
      };
      await save({ activity: [{ ...question, status: 'waiting' }] });
      await writeFile(
        resourcePath,
        JSON.stringify({
          ...prior,
          status: 'completed',
          latestRunId: 'repair-2',
          runCount: 2,
          pendingRequestCount: 1,
        })
      );
      await vi.waitFor(
        async () => {
          const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            activity: 'awaiting-answer',
            occupiesCapacity: false,
            question: { id: 'repair-question' },
          });
        },
        { timeout: 8000, interval: 40 }
      );
      intervals.mockRestore();
      const current = await reopen();
      await save({
        activity: [{ ...question, status: 'completed' }],
        messages: [
          {
            role: 'assistant',
            runId: 'answer-3',
            text: JSON.stringify({
              jobId: prior.title.match(/\[factory:(.*)\]$/)[1],
              base: host.base,
              version: 1,
              kind: 'state',
              implemented: '577',
              checked: host.base,
              checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
            }),
          },
        ],
      });
      await writeFile(
        resourcePath,
        JSON.stringify({ ...prior, status: 'completed', latestRunId: 'answer-3', runCount: 3 })
      );
      await vi.waitFor(
        async () => {
          const board = (await current.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            stage: 'review',
          });
          expect(board.meta.factory.admission.consumed).toBe(1);
        },
        { timeout: 8000, interval: 40 }
      );
      const sends = await stageMessages(host);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('Factory instruction ');
      expect(sends[0]).not.toContain('expected run ordinal');
    });
  }
);

it.each(['unobserved failure', 'cancelled job'])(
  'validates a follow-up after %s by logical delivery',
  serviceCompositionTests,
  (reason) =>
    composed(async ({ running, host, save }) => {
      await start(running);
      const resourcePath = `${host.directory}/resource.json`;
      const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
      if (reason === 'cancelled job') {
        await save({
          messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
        });
        await writeFile(resourcePath, JSON.stringify({ ...prior, status: 'completed' }));
        await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577');
        const command = {
          ...(await action(running, 'cancel', 'job:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000043',
          kind: 'cancel',
          payload: {},
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: command }))
            .statusCode
        ).toBe(202);
        await receipt(running, command.commandId);
      }
      await save({
        messages: [
          {
            role: 'assistant',
            runId: 'unadopted-2',
            text: JSON.stringify({
              jobId: prior.title.match(/\[factory:(.*)\]$/)[1],
              base: host.base,
              version: 1,
              kind: 'state',
              implemented: '577',
              checked: host.base,
              checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
            }),
          },
        ],
      });
      await writeFile(
        resourcePath,
        JSON.stringify({ ...prior, status: 'completed', latestRunId: 'unadopted-2', runCount: 2 })
      );
      await vi.waitFor(
        async () => {
          const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            stage: reason === 'cancelled job' ? 'implementation' : 'review',
            cancelled: reason === 'cancelled job',
            execution: { state: 'known' },
          });
        },
        { timeout: 8000, interval: 40 }
      );
      expect(await stageMessages(host)).toHaveLength(reason === 'cancelled job' ? 0 : 1);
      expect(
        (await host.calls()).filter(
          (call) =>
            call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
    })
);

it(
  'recovers a durable manual adoption before observing a later follow-up',
  serviceCompositionTests,
  ({ onTestFinished }) => {
    const setInterval = globalThis.setInterval;
    // Observe recovery eligibility sooner in the first Factory instance.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    onTestFinished(() => {
      intervals.mockRestore();
    });
    return composed(async ({ running, host, save, reopen }) => {
      await start(running);
      const resourcePath = `${host.directory}/resource.json`;
      const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
      await save({
        messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
      });
      await writeFile(resourcePath, JSON.stringify({ ...prior, status: 'completed' }));
      await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577');
      await running.close();
      intervals.mockRestore();
      const store = fileStore(`${host.directory}/state`);
      const control = await Effect.runPromise(store.readControl());
      if (!control.manualRepair) throw new Error('Missing recovery eligibility');
      expect(
        await Effect.runPromise(
          store.saveControl({
            ...control,
            revision: control.revision + 1,
            manualRepair: {
              ...control.manualRepair,
              adoption: {
                index: 1,
                stage: 'implementation',
                threadId: prior.threadId,
                commit: host.base,
                ordinal: 2,
                previousRunId: 'run-1',
                observedRunId: 'repair-2',
                repairOrigin: 0,
                resume: false,
                deliveryIndex: 0,
              },
            },
          })
        )
      ).toBe(true);
      await save({
        messages: [
          {
            role: 'assistant',
            runId: 'repair-3',
            text: JSON.stringify({
              jobId: prior.title.match(/\[factory:(.*)\]$/)[1],
              base: host.base,
              version: 1,
              kind: 'state',
              implemented: '577',
              checked: host.base,
              checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
            }),
          },
        ],
      });
      await writeFile(
        resourcePath,
        JSON.stringify({ ...prior, status: 'completed', latestRunId: 'repair-3', runCount: 3 })
      );
      const current = await reopen();
      await vi.waitFor(
        async () => {
          const board = (await current.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            stage: 'review',
          });
        },
        { timeout: 8000, interval: 40 }
      );
      const sends = await stageMessages(host);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('Stage 3 of factory job');
      expect(sends[0]).toContain('Factory instruction ');
      expect(sends[0]).not.toContain('expected run ordinal');
    });
  }
);

it('retains manual recovery for a continuation at the same ordinal', serviceCompositionTests, () =>
  composed(async ({ running, host, save }) => {
    await start(running);
    const configure = {
      ...(await action(running, 'configure')),
      commandId: '00000000-0000-4000-8000-000000000042',
      kind: 'configure',
      payload: {
        paused: false,
        concurrency: { kind: 'limited', maximum: 2 },
        admissionAllowance: { kind: 'limited', maximum: 1 },
      },
    };
    expect(
      (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: configure }))
        .statusCode
    ).toBe(202);
    await receipt(running, configure.commandId);
    const resourcePath = `${host.directory}/resource.json`;
    const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
    await writeFile(
      resourcePath,
      JSON.stringify({ ...prior, status: 'completed', latestRunId: 'replacement-run', runCount: 1 })
    );
    await save({
      messages: [
        { role: 'assistant', runId: 'replacement-run', text: 'Implementation incomplete.' },
      ],
    });
    await vi.waitFor(
      async () => {
        const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
          execution: { state: 'known', value: { state: 'finished', runId: 'replacement-run' } },
          occupiesCapacity: false,
        });
        expect(board.meta.factory.concurrency).toEqual({
          limit: { kind: 'limited', maximum: 2 },
          occupied: 0,
        });
        expect(board.entities.actions['action:retry/job:rafaeltab/wallpaperdb/577']).toMatchObject({
          availability: { state: 'available' },
        });
      },
      { timeout: 8000, interval: 40 }
    );
    expect(
      (await host.calls()).filter(
        (call) =>
          call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
      )
    ).toHaveLength(1);
    await writeFile(resourcePath, JSON.stringify({ ...prior, status: 'completed' }));
    await save({
      messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
    });
    await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577');
  })
);

it.each(['adopted-run ordering', 'predecessor-run identity'])(
  'preserves retained %s before a separate run binding exists',
  serviceCompositionTests,
  (association) =>
    composed(async ({ running, host, save, reopen }) => {
      await start(running);
      const resourcePath = `${host.directory}/resource.json`;
      const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
      await running.close();
      const directory = `${host.directory}/state`;
      const schedule = fileScheduleStore(directory);
      const state = await Effect.runPromise(schedule.read());
      expect(
        await Effect.runPromise(
          schedule.save({ ...state, revision: state.revision + 1, concurrency: 2 })
        )
      ).toBe(true);
      const store = fileStore(directory);
      expect(
        await Effect.runPromise(
          store.saveStage({
            index: 1,
            stage: 'implementation',
            threadId: prior.threadId,
            commit: host.base,
            ordinal: 2,
            previousRunId: 'run-1',
            ...(association === 'adopted-run ordering'
              ? { observedRunId: 'answer-run', deliveryIndex: 0, resume: false }
              : { resume: true }),
          })
        )
      ).toBe(true);
      if (association === 'predecessor-run identity')
        expect(await Effect.runPromise(store.claimStage(1))).toBe(true);
      const candidate = association === 'adopted-run ordering' ? 'replacement-run' : 'run-1';
      await save({
        messages: [{ role: 'assistant', runId: candidate, text: 'Implementation incomplete.' }],
      });
      await writeFile(
        resourcePath,
        JSON.stringify({ ...prior, status: 'completed', latestRunId: candidate, runCount: 2 })
      );
      const current = await reopen();
      await vi.waitFor(
        async () => {
          const board = (await current.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            execution: { state: 'known', value: { state: 'finished', runId: candidate } },
            occupiesCapacity: true,
          });
          expect(board.meta.factory.concurrency).toEqual({
            limit: { kind: 'limited', maximum: 2 },
            occupied: 1,
          });
          expect(
            board.entities.actions['action:retry/job:rafaeltab/wallpaperdb/577']
          ).toMatchObject({
            availability: {
              state: 'disabled',
            },
          });
        },
        { timeout: 8000, interval: 40 }
      );
      expect(
        (await host.calls()).filter(
          (call) =>
            call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
      await save({
        messages: [{ role: 'assistant', runId: 'answer-run', text: 'Implementation incomplete.' }],
      });
      await writeFile(
        resourcePath,
        JSON.stringify({ ...prior, status: 'completed', latestRunId: 'answer-run', runCount: 2 })
      );
      await action(current, 'retry', 'job:rafaeltab/wallpaperdb/577');
    })
);

it(
  'manually retries incomplete implementation in a fresh original-base worktree without another admission',
  serviceCompositionTests,
  ({ onTestFinished }) => {
    const setInterval = globalThis.setInterval;
    // Poll the composed scheduler and board more often while keeping real providers and deadlines.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    onTestFinished(() => {
      intervals.mockRestore();
    });
    return composed(
      async ({ running, host, save }) => {
        await start(running);
        const launches = async () =>
          (await host.calls()).filter(
            (call) =>
              call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
          );
        const original = (await launches())[0];
        const branch = original.args[original.args.indexOf('--branch') + 1];
        const resourcePath = `${host.directory}/resource-${branch.replaceAll('/', '-')}.json`;
        const prior = JSON.parse(await readFile(resourcePath, 'utf8'));
        await writeFile(`${prior.worktreePath}/failed-attempt.txt`, 'Preserve this failed attempt');
        execFileSync('git', ['add', 'failed-attempt.txt'], { cwd: prior.worktreePath });
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            'commit',
            '-m',
            'Failed attempt',
          ],
          { cwd: prior.worktreePath }
        );
        const oldHead = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: prior.worktreePath,
          encoding: 'utf8',
        }).trim();
        await writeFile(`${prior.worktreePath}/unfinished.txt`, 'Uncommitted evidence');
        await writeFile(resourcePath, JSON.stringify({ ...prior, status: 'completed' }));
        await save({
          omitThreadList: true,
          messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
        });
        const request = {
          ...(await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000036',
          kind: 'retry',
          payload: {},
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        const result = await receipt(running, request.commandId);
        expect(result.result).toEqual({ jobId: 'job:rafaeltab/wallpaperdb/577' });
        const calls = await launches();
        expect(calls).toHaveLength(2);
        const retried = calls[1];
        expect(retried.args[retried.args.indexOf('--worktree') + 1]).toBe(host.base);
        expect(retried.args[3]).toContain('Only issue 577. Keep the approved boundary.');
        const nextBranch = retried.args[retried.args.indexOf('--branch') + 1];
        expect(nextBranch).not.toBe(branch);
        const next = JSON.parse(
          await readFile(
            `${host.directory}/resource-${nextBranch.replaceAll('/', '-')}.json`,
            'utf8'
          )
        );
        expect(next.threadId).not.toBe(prior.threadId);
        expect(next.worktreePath).not.toBe(prior.worktreePath);
        expect(
          execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: next.worktreePath,
            encoding: 'utf8',
          }).trim()
        ).toBe(host.base);
        await expect(
          readFile(`${next.worktreePath}/failed-attempt.txt`, 'utf8')
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(readFile(`${next.worktreePath}/unfinished.txt`, 'utf8')).rejects.toMatchObject(
          {
            code: 'ENOENT',
          }
        );
        expect(await readFile(`${prior.worktreePath}/failed-attempt.txt`, 'utf8')).toBe(
          'Preserve this failed attempt'
        );
        expect(await readFile(`${prior.worktreePath}/unfinished.txt`, 'utf8')).toBe(
          'Uncommitted evidence'
        );
        expect(
          execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: prior.worktreePath,
            encoding: 'utf8',
          }).trim()
        ).toBe(oldHead);
        await vi.waitFor(
          async () => {
            const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(board.meta.factory.admission.consumed).toBe(1);
            expect(board.meta.factory.concurrency.occupied).toBe(1);
            expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
              stage: 'implementation',
              execution: { state: 'known', value: { state: 'running' } },
              occupiesCapacity: true,
            });
          },
          { timeout: 8000, interval: 40 }
        );
        const replay = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: request,
        });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(result);
        const stale = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: { ...request, commandId: '00000000-0000-4000-8000-000000000037' },
        });
        expect(stale.statusCode).toBe(422);
        expect(stale.json()).toMatchObject({ code: 'command-rejected' });
        expect(await launches()).toHaveLength(2);
        await writeFile(
          `${host.directory}/resource-${nextBranch.replaceAll('/', '-')}.json`,
          JSON.stringify({ ...next, status: 'completed' })
        );
        await save({
          messages: [
            {
              role: 'assistant',
              runId: 'run-1',
              text: JSON.stringify({
                jobId: prior.title.match(/\[factory:(.*)\]$/)[1],
                base: host.base,
                version: 1,
                kind: 'state',
                implemented: '577',
                checked: oldHead,
                checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
              }),
            },
          ],
        });
        const nextAction = await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577');
        expect(nextAction.precondition).not.toBe(request.precondition);
        expect(await stageMessages(host)).toHaveLength(0);
        const oldReceipt = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: request,
        });
        expect(oldReceipt.json()).toEqual(result);
        const oldToken = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: { ...request, commandId: '00000000-0000-4000-8000-000000000038' },
        });
        expect(oldToken.statusCode).toBe(412);
        expect(oldToken.json()).toMatchObject({ code: 'stale-action' });
        expect(await launches()).toHaveLength(2);
        const again = {
          ...request,
          ...nextAction,
          commandId: '00000000-0000-4000-8000-000000000040',
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: again }))
            .statusCode
        ).toBe(202);
        await receipt(running, again.commandId);
        const finalLaunch = (await launches())[2];
        const finalBranch = finalLaunch.args[finalLaunch.args.indexOf('--branch') + 1];
        await save({ complete: true, overrides: { status: 'completed' } });
        const finalResourcePath = `${host.directory}/resource-${finalBranch.replaceAll('/', '-')}.json`;
        const publication = await vi.waitFor(
          async () => {
            const pr = JSON.parse(await readFile(`${host.directory}/pr.json`, 'utf8'));
            expect(pr).toMatchObject({
              url: expect.any(String),
              headRefName: finalBranch,
              headRefOid: host.base,
            });
            const thread = JSON.parse(await readFile(finalResourcePath, 'utf8'));
            expect(thread).toMatchObject({
              branch: finalBranch,
              stage: 'publication',
              status: 'completed',
              stageIndex: expect.any(Number),
              latestRunId: expect.any(String),
              threadId: expect.any(String),
              pullRequests: [{ url: pr.url }],
            });
            return thread;
          },
          { timeout: 10000, interval: 40 }
        );
        // The provider link is available before Factory verifies and accepts the receipt.
        const store = fileStore(`${host.directory}/state`);
        await vi.waitFor(
          async () =>
            expect(
              await Effect.runPromise(store.readStage(publication.stageIndex + 1))
            ).toMatchObject({
              stage: 'ci',
              threadId: publication.threadId,
              commit: host.base,
              previousRunId: publication.latestRunId,
            }),
          { timeout: 12000, interval: 40 }
        );
        await vi.waitFor(
          async () => {
            const status = await running.schedule();
            expect(
              status.jobs.find(
                (job: { kind: string; intent?: { issue: number } }) => job.intent?.issue === 577
              )
            ).toMatchObject({
              intent: {
                id: prior.title.match(/\[factory:(.*)\]$/)[1],
                branch: finalBranch,
                base: host.base,
              },
              delivery: { stage: 'ci', ready: true, landed: false },
            });
          },
          { timeout: 10000, interval: 40 }
        );
        expect(await launches()).toHaveLength(3);
        expect(
          (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.factory
            .admission.consumed
        ).toBe(1);
      },
      { parallel: true }
    );
  }
);

it(
  'retains an uncertain fresh retry and its admission across startup without launching again',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host, save, reopen }) => {
        await start(running);
        const first = (await host.calls()).find(
          (c) => c.args[1] === 'start' && c.args.includes('--worktree')
        );
        const branch = first.args[first.args.indexOf('--branch') + 1];
        const path = `${host.directory}/resource-${branch.replaceAll('/', '-')}.json`;
        const old = JSON.parse(await readFile(path, 'utf8'));
        await writeFile(path, JSON.stringify({ ...old, status: 'completed' }));
        await save({
          unavailableStart: true,
          messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
        });
        const request = {
          ...(await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000039',
          kind: 'retry',
          payload: {},
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        const uncertain = await vi.waitFor(
          async () => {
            const value = (
              await running.app.inject(`/api/v2/commands/${request.commandId}`)
            ).json<FactoryV2CommandReceipt>();
            expect(value.state).toBe('uncertain');
            return value;
          },
          { timeout: 30000, interval: 40 }
        );
        await save({});
        const restored = await reopen();
        const replay = await restored.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: request,
        });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(uncertain);
        const board = (await restored.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        expect(board.meta.factory.admission.consumed).toBe(1);
        expect(board.meta.factory.concurrency.occupied).toBe(1);
        expect(
          board.entities.actions['action:retry/job:rafaeltab/wallpaperdb/577'].availability.state
        ).toBe('disabled');
        expect(
          (await host.calls()).filter((c) => c.args[1] === 'start' && c.args.includes('--worktree'))
        ).toHaveLength(2);
        expect(await readFile(path, 'utf8')).toBe(JSON.stringify({ ...old, status: 'completed' }));
      },
      { parallel: true }
    )
);

it(
  'tells the operator which admission rule rejected a Start offered by an older sync',
  serviceCompositionTests,
  () =>
    composed(async ({ running, host, save }) => {
      const offered = await action(running, 'start', 'issue:rafaeltab/wallpaperdb/577');
      // The issue loses its label after the sync that offered Start.
      const configuration = JSON.parse(await readFile(host.configFile, 'utf8'));
      await save({
        planning: {
          ...configuration.planning,
          issues: configuration.planning.issues.map((issue: object) => ({ ...issue, labels: [] })),
        },
      });
      const request = {
        ...offered,
        commandId: '00000000-0000-4000-8000-000000000051',
        kind: 'start',
        payload: { context: 'Only issue 577.' },
      };
      const submitted = await running.app.inject({
        method: 'POST',
        url: '/api/v2/commands',
        payload: request,
      });
      expect(submitted.statusCode, submitted.body).toBe(202);

      expect((await receipt(running, request.commandId, 'rejected')).reasons).toEqual([
        {
          code: 'rejected',
          message: 'Factory policy rejected this operation: Issue is not labelled ready-for-agent.',
        },
      ]);
      // The rejection reserved nothing and started no worker.
      expect(
        (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.factory.admission
          .consumed
      ).toBe(0);
      expect((await host.calls()).filter((c) => c.args.includes('--worktree'))).toEqual([]);
    })
);

it(
  'rejects fresh retry when the original issue is no longer eligible',
  serviceCompositionTests,
  () => {
    const setInterval = globalThis.setInterval;
    // Let the scheduler and board publish retry availability sooner.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    return composed(async ({ running, host, save }) => {
      intervals.mockRestore();
      await start(running);
      await save({
        overrides: { status: 'completed' },
        messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
      });
      const request = {
        ...(await action(running, 'retry', 'job:rafaeltab/wallpaperdb/577')),
        commandId: '00000000-0000-4000-8000-000000000041',
        kind: 'retry',
        payload: {},
      };
      const configuration = JSON.parse(await readFile(host.configFile, 'utf8'));
      await save({
        planning: {
          ...configuration.planning,
          issues: configuration.planning.issues.map((issue: { number: number }) => ({
            ...issue,
            state: 'CLOSED',
          })),
        },
        overrides: { status: 'completed' },
        messages: [{ role: 'assistant', runId: 'run-1', text: 'Implementation incomplete.' }],
      });
      expect(
        (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
          .statusCode
      ).toBe(202);
      await vi.waitFor(
        async () =>
          expect(
            (await running.app.inject(`/api/v2/commands/${request.commandId}`)).json()
          ).toMatchObject({ state: 'rejected' }),
        { timeout: 10000, interval: 40 }
      );
      expect(
        (await host.calls()).filter((c) => c.args[1] === 'start' && c.args.includes('--worktree'))
      ).toHaveLength(1);
      expect(
        (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.factory.admission
          .consumed
      ).toBe(1);
    }).finally(() => {
      intervals.mockRestore();
    });
  }
);

it(
  'submits one retained advisory preview through v2 while the composed factory is paused',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host }) => {
        await vi.waitFor(
          async () =>
            expect(
              (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.issues[
                'issue:rafaeltab/wallpaperdb/577'
              ].metadata.state
            ).toBe('known'),
          { timeout: 10000, interval: 40 }
        );
        const request = {
          ...(await action(running, 'preview-plan')),
          commandId: '00000000-0000-4000-8000-000000000035',
          kind: 'preview-plan',
          payload: {},
        };
        const before = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        const result = await receipt(running, request.commandId);
        if (!result.result || !('planId' in result.result))
          throw new Error('Missing retained preview');
        const planId = result.result.planId;
        await vi.waitFor(
          async () => {
            const detail = (
              await running.app.inject(`/api/v2/plans/${encodeURIComponent(planId)}`)
            ).json();
            expect(detail, JSON.stringify(detail)).toMatchObject({
              attempt: {
                id: planId,
                phase: 'succeeded',
                basis: { controlVersion: before.meta.factory.version },
                result: { selected: [{ issueId: 'issue:rafaeltab/wallpaperdb/577' }] },
              },
            });
          },
          { timeout: 10000, interval: 40 }
        );
        const planner = JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8'));
        expect(planId).toBe(`plan:${planner.requestId}`);
        const replay = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: request,
        });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(result);
        const calls = await host.calls();
        // Planning reads the sync; it asks GitHub about no single issue.
        expect(calls.filter((call) => call.binary === 'gh' && call.args[0] === 'issue')).toEqual(
          []
        );
        expect(
          calls.filter(
            (c) =>
              c.binary === 't3' &&
              c.args[1] === 'start' &&
              !c.args.includes('--help') &&
              !c.args.includes('--worktree')
          )
        ).toHaveLength(1);
        expect(
          calls.filter(
            (c) => c.binary === 't3' && c.args[1] === 'start' && c.args.includes('--worktree')
          )
        ).toHaveLength(0);
        expect(
          (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.factory
        ).toMatchObject({ paused: true, admission: { consumed: 0 } });
      },
      {
        planner: {
          proposal: {
            selected: [],
            additions: [
              {
                id: 'implement-577',
                kind: 'implement',
                issue: 577,
                reason: 'Advisory selection',
                dependsOn: [],
                base: { kind: 'main' },
              },
            ],
            deferred: [],
          },
        },
      },
      { paused: true }
    )
);

it(
  'resumes the parked question on the existing implementation job through v2',
  serviceCompositionTests,
  () =>
    composed(
      async ({ running, host, save }) => {
        await start(running);
        await save({
          activity: [
            {
              itemId: 'question-v2',
              runId: 'run-1',
              sourceThreadId: 'thread-live',
              visibility: 'local',
              type: 'user_input_request',
              status: 'waiting',
              text: 'Which approved behavior?',
            },
          ],
          overrides: { status: 'waiting', pendingRequestCount: 1 },
        });
        const selectors = await action(running, 'resume', 'job:rafaeltab/wallpaperdb/577');
        const owningJob = (await running.schedule()).jobs[0];
        if (owningJob?.kind !== 'job') throw new Error('Missing observed owning job');
        const owner = owningJob.intent;
        await vi.waitFor(
          async () =>
            expect((await running.schedule()).jobs[0]).toMatchObject({
              resume: { index: 0, questionId: 'question-v2' },
              delivery: { stage: 'implementation', activity: 'awaiting-answer' },
            }),
          { timeout: 5000, interval: 40 }
        );
        await save({ activity: [], overrides: { status: 'completed', pendingRequestCount: 0 } });
        await vi.waitFor(
          async () => {
            const current = (await running.schedule()).jobs[0];
            expect(current).toMatchObject({ execution: { kind: 'found', status: 'completed' } });
            if (current?.kind === 'job' && current.execution.kind === 'found')
              expect(current.execution.question).toBeUndefined();
          },
          { timeout: 10000, interval: 40 }
        );
        const request = {
          ...selectors,
          commandId: '00000000-0000-4000-8000-000000000034',
          kind: 'resume',
          payload: {},
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        const result = await receipt(running, request.commandId);
        const resourcePath = `${host.directory}/resource.json`;
        const pendingObservation = `${resourcePath}.pending-observation`;
        expect(JSON.parse(await readFile(pendingObservation, 'utf8'))).toMatchObject({
          threadId: 'thread-live',
          stage: 'implementation',
          latestRunId: 'run-2',
          runCount: 2,
        });
        await rename(pendingObservation, resourcePath);
        await vi.waitFor(
          async () =>
            expect((await running.schedule()).jobs[0]).toMatchObject({
              intent: owner,
              delivery: { stage: 'implementation' },
              execution: { threadId: 'thread-live', run: { id: 'run-2', ordinal: 2 } },
            }),
          { timeout: 30000, interval: 40 }
        );
        expect(
          (await stageMessages(host)).filter(
            (message) => message.includes('Stage 1 of factory') && message.includes('$implement')
          )
        ).toHaveLength(1);
        const replay = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: request,
        });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(result);
        expect(
          (await stageMessages(host)).filter(
            (message) => message.includes('Stage 1 of factory') && message.includes('$implement')
          )
        ).toHaveLength(1);
        expect(
          (await host.calls()).filter(
            (c) => c.binary === 't3' && c.args[1] === 'start' && c.args.includes('--worktree')
          )
        ).toHaveLength(1);
      },
      { deferObservationOfRun: 'run-2' }
    )
);
it(
  'starts one real composed job with the v2 context and replays its UUID after admission',
  serviceCompositionTests,
  () =>
    composed(async ({ running, host }) => {
      const { request, result } = await start(running);
      await vi.waitFor(
        async () =>
          expect((await running.schedule()).jobs[0]).toMatchObject({
            intent: {
              issue: 577,
              base: host.base,
              context: 'Only issue 577. Keep the approved boundary.',
            },
            execution: { kind: 'found', threadId: 'thread-live' },
          }),
        { timeout: 5000, interval: 40 }
      );
      const calls = (await host.calls()).filter(
        (c) => c.binary === 't3' && c.args[1] === 'start' && c.args.includes('--worktree')
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].args[3]).toContain('Only issue 577. Keep the approved boundary.');
      const replay = await running.app.inject({
        method: 'POST',
        url: '/api/v2/commands',
        payload: request,
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(result);
      expect(
        (await host.calls()).filter(
          (c) => c.binary === 't3' && c.args[1] === 'start' && c.args.includes('--worktree')
        )
      ).toHaveLength(1);
      expect(
        (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.factory.admission
          .consumed
      ).toBe(1);
    })
);

it(
  'cancels the composed owning job without refunding its admission and replays cancellation',
  serviceCompositionTests,
  () =>
    composed(async ({ running, host }) => {
      await start(running);
      const request = {
        ...(await action(running, 'cancel', 'job:rafaeltab/wallpaperdb/577')),
        commandId: '00000000-0000-4000-8000-000000000032',
        kind: 'cancel',
        payload: {},
      };
      expect(
        (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
          .statusCode
      ).toBe(202);
      const result = await receipt(running, request.commandId);
      // The recorded cancellation is the outcome; the worker's later state does not decide it.
      expect(result).toMatchObject({ state: 'succeeded', reasons: [] });
      await vi.waitFor(
        async () => {
          const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            cancelled: true,
            occupiesCapacity: false,
          });
          expect(board.meta.factory.admission.consumed).toBe(1);
        },
        { timeout: 5000, interval: 40 }
      );
      const interrupts = await vi.waitFor(
        async () => {
          const calls = (await host.calls()).filter(
            (c) =>
              c.binary === 't3' &&
              c.args[0] === 'acp-mcp-call' &&
              c.args[1] === 't3_thread_interrupt'
          );
          expect(calls.length).toBeGreaterThan(0);
          return calls;
        },
        { timeout: 5000, interval: 40 }
      );
      expect(interrupts.every((c) => JSON.parse(c.args[2]).threadId === 'thread-live')).toBe(true);
      const replay = await running.app.inject({
        method: 'POST',
        url: '/api/v2/commands',
        payload: request,
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(result);
    })
);

it(
  'resumes the exact failed review run through v2 without starting another owning job',
  serviceCompositionTests,
  () => {
    const setInterval = globalThis.setInterval;
    // Let the scheduler and board observe the failed and resumed runs sooner.
    const intervals = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, ms, ...args) =>
        setInterval(handler, ms === 1000 ? 100 : ms, ...args)
      );
    return composed(
      async ({ running, host }) => {
        await start(running);
        await vi.waitFor(
          async () =>
            expect((await running.schedule()).jobs[0]).toMatchObject({
              delivery: { stage: 'review' },
              execution: { run: { id: 'run-2', ordinal: 2 } },
            }),
          { timeout: 10000, interval: 40 }
        );
        const owningJob = (await running.schedule()).jobs[0];
        if (owningJob?.kind !== 'job') throw new Error('Missing observed owning job');
        const owner = owningJob.intent;
        const resourcePath = `${host.directory}/resource.json`;
        const review = JSON.parse(await readFile(resourcePath, 'utf8'));
        expect(review).toMatchObject({
          threadId: 'thread-live',
          stage: 'review',
          latestRunId: 'run-2',
        });
        const next = `${resourcePath}.next`;
        await writeFile(
          next,
          JSON.stringify({ ...review, status: 'failed', pendingRequestCount: 0 })
        );
        await rename(next, resourcePath);
        await vi.waitFor(
          async () =>
            expect((await running.schedule()).jobs[0]).toMatchObject({
              intent: owner,
              delivery: { stage: 'review' },
              execution: {
                kind: 'found',
                threadId: 'thread-live',
                status: 'failed',
                run: { id: 'run-2', ordinal: 2 },
              },
              resume: { runId: 'run-2' },
            }),
          { timeout: 10000, interval: 40 }
        );
        const request = {
          ...(await action(running, 'resume', 'job:rafaeltab/wallpaperdb/577')),
          commandId: '00000000-0000-4000-8000-000000000033',
          kind: 'resume',
          payload: {},
        };
        expect(
          (await running.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        const result = await receipt(running, request.commandId);
        const pendingObservation = `${resourcePath}.pending-observation`;
        expect(JSON.parse(await readFile(pendingObservation, 'utf8'))).toMatchObject({
          threadId: 'thread-live',
          stage: 'review',
          latestRunId: 'run-3',
          runCount: 3,
        });
        await rename(pendingObservation, resourcePath);
        await vi.waitFor(
          async () =>
            expect((await running.schedule()).jobs[0]).toMatchObject({
              intent: owner,
              delivery: { stage: 'review' },
              execution: {
                threadId: 'thread-live',
                status: 'running',
                run: { id: 'run-3', ordinal: 3 },
              },
            }),
          { timeout: 30000, interval: 40 }
        );
        const messages = await stageMessages(host);
        expect(
          messages.filter(
            (message) => message.includes('Stage 2 of factory') && message.includes('$review-loop')
          )
        ).toHaveLength(1);
        const replay = await running.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: request,
        });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(result);
        expect(
          (await stageMessages(host)).filter(
            (message) => message.includes('Stage 2 of factory') && message.includes('$review-loop')
          )
        ).toHaveLength(1);
        expect(
          (await host.calls()).filter(
            (c) => c.binary === 't3' && c.args[1] === 'start' && c.args.includes('--worktree')
          )
        ).toHaveLength(1);
      },
      { complete: true, holdReview: true, deferObservationOfRun: 'run-3' }
    ).finally(() => {
      intervals.mockRestore();
    });
  }
);
