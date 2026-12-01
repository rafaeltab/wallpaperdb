import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { fileStore, fileScheduleStore } from '../src/adapters/store/index.js';
import type { Intent } from '../src/capabilities/job/index.js';
import { protocol } from './fixtures/setup.js';

it('starts a new job and worktree from a fresh journal while retaining the abandoned intent across restart', async () => {
  const host = await protocol({ origin: true });
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const directory = `${host.directory}/state`;
  const old: Intent = {
    id: 'abandoned',
    issue: 577,
    issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
    base: host.base,
    branch: 'factory/abandoned',
    context: 'Approved scope',
    createdAt: 1,
    expectedStage: 'implementation',
  };
  const admission = { issue: 577, base: host.base, context: old.context };
  let running: Awaited<ReturnType<typeof startFactory>> | undefined;
  try {
    await host.save({ lost: false });
    await Effect.runPromise(fileStore(directory).reserve(old));
    await Effect.runPromise(fileStore(directory).claimLaunch());
    await Effect.runPromise(
      fileScheduleStore(directory).save({
        revision: 0,
        allowance: 1,
        concurrency: 1,
        paused: true,
        admissions: [{ ...admission, generation: 1 }],
        released: [{ admission, jobId: old.id }],
      })
    );
    const config = {
      ...host.mcpEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: directory,
      FACTORY_PORT: '0',
    };
    const service = await startFactory(config);
    running = service;
    const job = await vi.waitFor(
      async () => {
        expect(
          (await host.calls()).filter(
            (call) => call.args[1] === 'start' && call.args.includes('--worktree')
          )
        ).toHaveLength(1);
        const [observed] = (await service.schedule()).jobs;
        if (observed?.kind !== 'job' || observed.execution.kind !== 'found')
          throw new Error('Missing owning job');
        return { intent: observed.intent, execution: observed.execution };
      },
      { timeout: 15000, interval: 30 }
    );
    expect(job.intent).toMatchObject({
      issue: 577,
      generation: 1,
      context: old.context,
    });
    expect(job.intent.id).not.toBe(old.id);
    expect(job.intent.branch).not.toBe(old.branch);
    expect(job.execution.worktree).not.toBe(host.repository);
    await running.close();
    running = await startFactory(config);
    expect((await running.schedule()).jobs[0]).toMatchObject({ intent: { id: job.intent.id } });
    expect(await Effect.runPromise(fileStore(directory).read())).toEqual(old);
    expect(
      (await host.calls()).filter(
        (call) => call.args[1] === 'start' && call.args.includes('--worktree')
      )
    ).toHaveLength(1);
  } finally {
    await running?.close();
    process.env.PATH = previous.path;
    process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
});

it('does not import an abandoned root job as a legacy admission after restart', async () => {
  const host = await protocol({ origin: true });
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const directory = `${host.directory}/state`;
  let running: Awaited<ReturnType<typeof startFactory>> | undefined;
  try {
    const admission = { issue: 577, base: host.base, context: 'Retained scope' };
    await Effect.runPromise(
      fileStore(directory).reserve({
        ...admission,
        id: 'abandoned',
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
        branch: 'factory/abandoned',
        createdAt: 1,
        expectedStage: 'implementation',
      })
    );
    await Effect.runPromise(
      fileScheduleStore(directory).save({
        revision: 0,
        concurrency: 1,
        allowance: 1,
        paused: true,
        admissions: [],
        released: [{ admission, jobId: 'abandoned' }],
      })
    );
    running = await startFactory({
      ...host.mcpEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: directory,
      FACTORY_PORT: '0',
    });
    expect((await running.schedule()).state.admissions).toEqual([]);
    expect(
      (await host.calls()).filter(
        (call) => call.args[1] === 'start' && call.args.includes('--worktree')
      )
    ).toEqual([]);
  } finally {
    await running?.close();
    process.env.PATH = previous.path;
    process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
});
