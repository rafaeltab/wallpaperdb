import { readFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { fileStore, sqliteObservations } from '@wallpaperdb/factory-adapter-store';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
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
  'a fresh process reconciles publication after a lost response without repeating threads, stages or PRs',
  serviceCompositionTests,
  async () => {
    const host = await protocol();
    const save = (patch: object) => host.save({ manualIssues: [577], ...patch });
    await save({ base: host.base });
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const port = address.port;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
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
      FACTORY_STATE: join(host.directory, 'state'),
      FACTORY_PORT: String(port),
      FACTORY_HOST: '127.0.0.1',
    };
    let diagnostics = '';
    const children: ChildProcess[] = [];
    const launch = () => {
      const process = spawn(
        globalThis.process.execPath,
        ['--import', fasterObservationIntervals, resolve('dist/compiled/src/main.js')],
        { env, stdio: 'pipe', detached: true }
      );
      process.stderr.on('data', (chunk) => {
        diagnostics += chunk.toString();
      });
      children.push(process);
      return process;
    };
    const origin = `http://127.0.0.1:${port}`;
    const client = factoryClient(origin);
    const observedJob = async () =>
      (await Effect.runPromise(sqliteObservations(env.FACTORY_STATE).read())).jobs?.[0];
    const ready = () =>
      vi.waitFor(
        async () => {
          expect(child.exitCode, diagnostics).toBeNull();
          expect((await fetch(`${origin}/health`)).ok).toBe(true);
        },
        {
          timeout: 10000,
          interval: 30,
        }
      );
    let child = launch();
    try {
      await ready();
      await client.startWhenFree(577, 'Read only');
      await vi.waitFor(
        async () =>
          expect(await observedJob()).toMatchObject({
            execution: { kind: 'found', threadId: 'thread-live' },
          }),
        { timeout: 10000, interval: 30 }
      );
      await stop(child);
      child = launch();
      await ready();
      await vi.waitFor(
        async () =>
          expect(await observedJob()).toMatchObject({
            execution: { threadId: 'thread-live', run: { id: 'run-1' } },
          }),
        { timeout: 10000, interval: 30 }
      );
      const configure = await client.submit('configure', {
        concurrency: { kind: 'limited', maximum: 3 },
        admissionAllowance: { kind: 'unlimited' },
        paused: true,
      });
      expect((await client.finish(configure)).state).toBe('succeeded');
      await save({
        complete: true,
        base: host.base,
        holdReview: true,
        overrides: { status: 'completed' },
      });
      await vi.waitFor(
        async () => {
          expect(
            (await host.calls()).filter(
              (call) =>
                ['send', 't3_thread_send'].includes(call.args[1]) && !call.args.includes('--help')
            )
          ).toHaveLength(1);
        },
        { timeout: 10000, interval: 30 }
      );
      await stop(child);
      child = launch();
      await ready();
      await vi.waitFor(
        async () =>
          expect(await observedJob()).toMatchObject({
            delivery: { stage: 'review', ready: false },
          }),
        { timeout: 10000, interval: 30 }
      );
      await save({
        complete: true,
        base: host.base,
        lostPublication: true,
        holdPublication: true,
        overrides: { status: 'completed' },
      });
      await vi.waitFor(
        async () => {
          expect(
            (await host.calls()).filter(
              (call) =>
                call.binary === 't3' &&
                ['send', 't3_thread_send'].includes(call.args[1]) &&
                !call.args.includes('--help')
            )
          ).toHaveLength(2);
        },
        { timeout: 10000, interval: 30 }
      );
      await stop(child);
      await save({ complete: true, base: host.base, overrides: { status: 'completed' } });
      child = launch();
      await ready();
      expect((await client.board()).meta.factory).toMatchObject({
        concurrency: { limit: { kind: 'limited', maximum: 3 } },
        admission: { limit: { kind: 'unlimited' }, consumed: 1 },
        paused: true,
      });
      await vi.waitFor(
        async () =>
          expect(await observedJob()).toMatchObject({
            kind: 'job',
            intent: { issue: 577, expectedStage: 'implementation' },
            execution: { threadId: 'thread-live' },
            delivery: {
              stage: 'ci',
              ready: true,
              landed: false,
              pr: { url: 'https://github.com/rafaeltab/wallpaperdb/pull/999', commit: host.base },
            },
          }),
        { timeout: 10000, interval: 30 }
      );
      const board = await vi.waitFor(async () => {
        const observed = await client.board();
        expect(observed.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
          stage: 'ci',
          startedAt: expect.any(String),
          threadId: expect.stringContaining('thread-live'),
        });
        return observed;
      });
      expect(
        (await host.calls()).filter(
          // One worker; planning over the Project starts its own thread.
          (call) =>
            call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
      expect(board.entities.actions['action:start/issue:rafaeltab/wallpaperdb/577']).toMatchObject({
        availability: { state: 'disabled' },
      });
      const calls = await host.calls();
      expect(
        calls.filter(
          (call) =>
            call.binary === 't3' &&
            ['send', 't3_thread_send'].includes(call.args[1]) &&
            !call.args.includes('--help')
        )
      ).toHaveLength(2);
      const pr = JSON.parse(await readFile(join(host.directory, 'pr.json'), 'utf8'));
      pr.statusCheckRollup[0].conclusion = 'FAILURE';
      const waiting = {
        complete: true,
        base: host.base,
        prs: [pr],
        waitingForGithub: true,
        overrides: { status: 'completed' },
      };
      await save(waiting);
      await vi.waitFor(
        async () => {
          const observed = await observedJob();
          expect(observed).toMatchObject({
            delivery: { stage: 'babysitting', activity: 'waiting-for-github' },
          });
        },
        { timeout: 10000, interval: 30 }
      );
      const initialWait = await Effect.runPromise(
        fileStore(join(host.directory, 'state')).readWait()
      );
      const watcher = {
        ...waiting,
        overrides: { status: 'completed', runCount: 14, latestRunId: 'watcher-14' },
      };
      await save(watcher);
      await vi.waitFor(
        async () =>
          expect(await observedJob()).toMatchObject({
            delivery: { activity: 'waiting-for-github', deadline: initialWait?.deadline },
          }),
        { timeout: 10000, interval: 30 }
      );
      await stop(child);
      const store = fileStore(join(host.directory, 'state'));
      const retained = await Effect.runPromise(store.readWait());
      if (!retained) throw new Error('Expected persisted waiting deadline');
      expect(retained.nudged).toBe(false);
      // Exercise an already expired persisted deadline, without a real hour wait.
      expect(
        await Effect.runPromise(
          store.saveWait({ ...retained, revision: retained.revision + 1, deadline: 0 })
        )
      ).toBe(true);
      await save(watcher);
      child = launch();
      await ready();
      await vi.waitFor(
        async () => {
          expect(await observedJob()).toMatchObject({
            delivery: {
              stage: 'babysitting',
              activity: 'waiting-for-github',
              ready: false,
              deadline: 0,
            },
          });
        },
        { timeout: 10000, interval: 30 }
      );
      expect(
        (await host.calls()).filter(
          (call) =>
            ['send', 't3_thread_send'].includes(call.args[1]) && !call.args.includes('--help')
        )
      ).toHaveLength(3);
      expect(
        await Effect.runPromise(fileStore(join(host.directory, 'state')).readWait())
      ).toMatchObject({ deadline: 0, nudged: false });
      const demonstrated = await observedJob();
      process.stdout.write(`Factory composition demonstration: ${JSON.stringify(demonstrated)}\n`);
    } finally {
      await stopOwnedProcesses(children);
      await host.cleanup();
    }
  }
);
