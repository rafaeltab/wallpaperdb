import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import type { FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { action, composed, receipt, start } from './fixtures/v2-commands.js';

/**
 * Shutdown can interrupt a planning cycle, which the next Factory then finishes. Until it does,
 * the board offers Start but the scheduler refuses it as occupied.
 */
const planningCycleFinished = (directory: string) =>
  vi.waitFor(
    async () =>
      expect(
        (await Effect.runPromise(fileScheduleStore(`${directory}/state`).read())).cycle
      ).toBeUndefined(),
    { timeout: 30000, interval: 40 }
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
        await planningCycleFinished(host.directory);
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
        await planningCycleFinished(host.directory);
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
