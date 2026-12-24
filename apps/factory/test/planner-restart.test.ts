import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { factoryClient } from './fixtures/v2-client.js';
import { stopOwnedProcesses, stopProcess as stop } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'reattaches a durable planner run after process death without launching another planner',
  serviceCompositionTests,
  async () => {
    const host = await protocol();
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No listener');
    await new Promise<void>((done) => socket.close(() => done()));
    const origin = `http://127.0.0.1:${address.port}`;
    const client = factoryClient(origin);
    const authorization = `${host.directory}/authorization`;
    await writeFile(authorization, 'Bearer controlled-protocol');
    const env = {
      ...process.env,
      PATH: `${host.directory}:${process.env.PATH}`,
      FACTORY_FIXTURE: host.configFile,
      FACTORY_PROJECT: host.repository,
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: String(address.port),
      FACTORY_HOST: '127.0.0.1',
      FACTORY_T3_MCP_ENDPOINT: 'http://127.0.0.1:1/mcp',
      FACTORY_T3_MCP_AUTHORIZATION_FILE: authorization,
    };
    const children: ChildProcess[] = [];
    const launch = () => {
      const child = spawn(process.execPath, [resolve('dist/compiled/src/main.js')], {
        env,
        stdio: 'ignore',
        detached: true,
      });
      children.push(child);
      return child;
    };
    const ready = () =>
      vi.waitFor(async () => expect((await fetch(`${origin}/health`)).ok).toBe(true), {
        timeout: 10000,
        interval: 30,
      });
    // Unpaused, an automatic cycle may launch its own planner once the recovered run finishes.
    await Effect.runPromise(
      fileScheduleStore(env.FACTORY_STATE).save({
        revision: 0,
        concurrency: 1,
        allowance: 1,
        paused: true,
        admissions: [],
      })
    );
    let child = launch();
    try {
      await ready();
      await host.save({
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
        planner: { status: 'running', proposal: { deferred: [] } },
      });
      const submitted = await client.submit('preview-plan', {});
      const receipt = await client.finish(submitted);
      if (receipt.state !== 'succeeded' || !receipt.result || !('planId' in receipt.result))
        throw new Error('Missing accepted plan preview');
      const id = receipt.result.planId;
      await vi.waitFor(
        async () =>
          expect(
            (await host.calls()).some(
              (call) => call.args[1] === 'show' && call.args[2] === 'planner-thread'
            )
          ).toBe(true),
        { timeout: 10000, interval: 30 }
      );
      await stop(child);

      child = launch();
      await ready();
      await vi.waitFor(
        async () => {
          const board = await client.board();
          expect(board.meta.currentPlanId).toBe(id);
          expect(
            Object.values(board.entities.actions).find((action) => action.kind === 'preview-plan')
          ).toMatchObject({ availability: { state: 'disabled' } });
        },
        { timeout: 10000, interval: 50 }
      );
      await host.save({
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
        planner: { runId: 'post-restart-continuation', proposal: { deferred: [] } },
      });
      await vi.waitFor(
        async () => {
          const recovered = await fetch(`${origin}/api/v2/plans/${encodeURIComponent(id)}`);
          expect(recovered.status).toBe(200);
          expect(await recovered.json()).toMatchObject({
            attempt: { id, phase: 'succeeded', result: {} },
          });
        },
        { timeout: 10000, interval: 50 }
      );
      const starts = (await host.calls()).filter(
        (call) => call.args[1] === 'start' && !call.args.includes('--help')
      );
      expect(starts).toHaveLength(1);
      process.stdout.write(
        'Planner process recovery: ' +
          JSON.stringify({
            killed: 'SIGKILL',
            recovered: 'preview',
            plannerLaunches: starts.length,
            protocols: 'controlled T3/GitHub',
            storage: 'production durable journal',
          }) +
          '\n'
      );
    } finally {
      await stopOwnedProcesses(children);
      await host.cleanup();
    }
  }
);
