import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { Effect } from 'effect';
import { sqliteObservations } from '@wallpaperdb/factory-adapter-store';
import { expect, it, vi } from 'vitest';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { factoryClient } from './fixtures/v2-client.js';
import {
  fasterObservationIntervals,
  stopOwnedProcesses,
  stopProcess as stop,
} from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
it(
  'retains a parked job across process loss and never repeats an uncertain resume delivery',
  serviceCompositionTests,
  async () => {
    const host = await protocol();
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No listener');
    await new Promise<void>((done) => socket.close(() => done()));
    const origin = `http://127.0.0.1:${address.port}`;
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
    const launch = (...nodeOptions: string[]) => {
      const child = spawn(
        process.execPath,
        [...nodeOptions, resolve('dist/compiled/src/main.js')],
        {
          env,
          stdio: 'ignore',
          detached: true,
        }
      );
      children.push(child);
      return child;
    };
    const ready = () =>
      vi.waitFor(async () => expect((await fetch(`${origin}/health`)).ok).toBe(true), {
        timeout: 10000,
        interval: 30,
      });
    const client = factoryClient(origin);
    const status = async () =>
      (await Effect.runPromise(sqliteObservations(env.FACTORY_STATE).read())).jobs?.[0];
    let child = launch('--import', fasterObservationIntervals);
    try {
      await ready();
      await host.save({ manualIssues: [579] });
      const receipt = await client.startWhenFree(
        579,
        'Only the selected issue. Preserve this scope.'
      );
      expect(['succeeded', 'uncertain'], JSON.stringify(receipt.reasons)).toContain(receipt.state);
      const initial = await vi.waitFor(
        async () => {
          const job = await status();
          if (job?.kind !== 'job') throw new Error('Missing started job');
          return job;
        },
        { timeout: 10000, interval: 30 }
      );
      await host.save({
        activity: [
          {
            itemId: 'q',
            runId: 'run-1',
            sourceThreadId: 'thread-live',
            visibility: 'local',
            type: 'user_input_request',
            status: 'waiting',
            text: 'Which option?',
          },
        ],
        overrides: { status: 'waiting', pendingRequestCount: 1 },
      });
      await vi.waitFor(
        async () =>
          expect(await status()).toMatchObject({
            delivery: { activity: 'awaiting-answer', active: false },
          }),
        { timeout: 10000, interval: 30 }
      );
      await stop(child);
      child = launch('--import', fasterObservationIntervals);
      await ready();
      expect(await status()).toMatchObject({
        intent: initial.intent,
        resume: { index: 0, questionId: 'q' },
        delivery: { activity: 'awaiting-answer', active: false },
      });
      await host.save({
        lostSend: true,
        overrides: { status: 'completed', pendingRequestCount: 0 },
      });
      await vi.waitFor(
        async () =>
          expect(await status()).toMatchObject({
            execution: { kind: 'found', status: 'completed' },
          }),
        { timeout: 10000, interval: 30 }
      );
      const resume = await client.submit('resume', {}, 'job:rafaeltab/wallpaperdb/579');
      expect((await client.finish(resume)).state).toBe('uncertain');
      await stop(child);
      await host.save({ overrides: { status: 'completed', pendingRequestCount: 0 } });
      child = launch();
      await ready();
      expect(await status()).toMatchObject({
        intent: initial.intent,
        delivery: { stage: 'implementation', ready: false },
      });
      await status();
      const calls = await host.calls();
      expect(
        // One worker; planning over the Project starts its own thread.
        calls.filter((call) => call.args[1] === 'start' && call.args.includes('--worktree'))
      ).toHaveLength(1);
      const sends = calls.filter(
        (call) => call.args[0] === 'acp-mcp-call' && call.args[1] === 't3_thread_send'
      );
      expect(sends).toHaveLength(1);
      expect(JSON.parse(sends[0].args[2])).toMatchObject({
        threadId: 'thread-live',
        clientRequestId: `${initial.intent.id}:stage:1`,
      });
    } finally {
      await stopOwnedProcesses(children);
      await host.cleanup();
    }
  }
);
