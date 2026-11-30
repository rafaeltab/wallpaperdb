import { readFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { z } from 'zod';
import { fileStore } from '../src/adapters/store/index.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { protocol } from './fixtures/setup.js';
import { stopOwnedProcesses, stopProcess as stop } from './fixtures/processes.js';
it('a fresh process reconciles publication after a lost response without repeating threads, stages or PRs', async () => {
  const host = await protocol();
  await host.save({ base: host.base });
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
    FACTORY_T3_PROJECT_ID: 'project-id',
    FACTORY_BASE: host.base,
    FACTORY_T3_BINARY: host.binary,
    FACTORY_STATE: join(host.directory, 'state'),
    FACTORY_PORT: String(port),
    FACTORY_HOST: '127.0.0.1',
  };
  let diagnostics = '';
  const children: ChildProcess[] = [];
  // Speed up periodic observation independently in each real factory process.
  const fasterObservationIntervals = `data:text/javascript,${encodeURIComponent(`
    const registerInterval = globalThis.setInterval;
    globalThis.setInterval = (callback, delay, ...args) =>
      registerInterval(callback, delay === 1000 ? 100 : delay, ...args);
  `)}`;
  const launch = () => {
    const process = spawn(
      globalThis.process.execPath,
      ['--import', fasterObservationIntervals, resolve('dist/main.js')],
      { env, stdio: 'pipe', detached: true }
    );
    process.stderr.on('data', (chunk) => {
      diagnostics += chunk.toString();
    });
    children.push(process);
    return process;
  };
  const origin = `http://127.0.0.1:${port}`;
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
    const response = await fetch(`${origin}/api/job`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issue: 577, context: 'Read only' }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ kind: 'job' });
    await vi.waitFor(
      async () =>
        expect(await (await fetch(`${origin}/api/job`)).json()).toMatchObject({
          execution: { kind: 'found', threadId: 'thread-live' },
        }),
      { timeout: 10000, interval: 30 }
    );
    await stop(child);
    child = launch();
    await ready();
    await vi.waitFor(
      async () =>
        expect(await (await fetch(`${origin}/api/job`)).json()).toMatchObject({
          execution: { threadId: 'thread-live', run: { id: 'run-1' } },
        }),
      { timeout: 10000, interval: 30 }
    );
    const scheduler = z
      .object({ state: z.object({ revision: z.number() }) })
      .parse(await (await fetch(`${origin}/api/scheduler`)).json());
    expect(
      (
        await fetch(`${origin}/api/scheduler`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            revision: scheduler.state.revision,
            concurrency: 3,
            allowance: -1,
            paused: true,
          }),
        })
      ).ok
    ).toBe(true);
    await host.save({
      complete: true,
      base: host.base,
      holdReview: true,
      overrides: { status: 'completed' },
    });
    await vi.waitFor(
      async () => {
        await fetch(`${origin}/api/job`);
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
        expect(await (await fetch(`${origin}/api/job`)).json()).toMatchObject({
          delivery: { stage: 'review', ready: false },
        }),
      { timeout: 10000, interval: 30 }
    );
    await host.save({
      complete: true,
      base: host.base,
      lostPublication: true,
      holdPublication: true,
      overrides: { status: 'completed' },
    });
    await vi.waitFor(
      async () => {
        await fetch(`${origin}/api/job`);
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
    await host.save({ complete: true, base: host.base, overrides: { status: 'completed' } });
    child = launch();
    await ready();
    expect(await (await fetch(`${origin}/api/scheduler`)).json()).toMatchObject({
      state: { concurrency: 3, allowance: -1, paused: true, admissions: [{ issue: 577 }] },
    });
    await vi.waitFor(
      async () =>
        expect(await (await fetch(`${origin}/api/job`)).json()).toMatchObject({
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
    const page = JSON.stringify(await (await fetch(`${origin}/api/job`)).json());
    expect(page).toContain('thread-live');
    expect(page).toContain('elapsedMs');
    expect(
      (await host.calls()).filter(
        (call) => call.binary === 't3' && call.args[1] === 'start' && !call.args.includes('--help')
      )
    ).toHaveLength(1);
    const duplicate = await fetch(`${origin}/api/job`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issue: 577 }),
    });
    expect(duplicate.status).toBe(409);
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
    await host.save(waiting);
    await vi.waitFor(
      async () => {
        const observed = await (await fetch(`${origin}/api/job`)).json();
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
    await host.save(watcher);
    await vi.waitFor(
      async () =>
        expect(await (await fetch(`${origin}/api/job`)).json()).toMatchObject({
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
    await host.save(watcher);
    child = launch();
    await ready();
    await vi.waitFor(
      async () => {
        expect(await (await fetch(`${origin}/api/job`)).json()).toMatchObject({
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
        (call) => ['send', 't3_thread_send'].includes(call.args[1]) && !call.args.includes('--help')
      )
    ).toHaveLength(3);
    expect(
      await Effect.runPromise(fileStore(join(host.directory, 'state')).readWait())
    ).toMatchObject({ deadline: 0, nudged: false });
    const demonstrated = await (await fetch(`${origin}/api/job`)).json();
    process.stdout.write(`Factory composition demonstration: ${JSON.stringify(demonstrated)}\n`);
  } finally {
    await stopOwnedProcesses(children);
    await host.cleanup();
  }
});
