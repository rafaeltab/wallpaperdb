import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import {
  fileStore,
  fileScheduleStore,
  jobStateDirectory,
} from '@wallpaperdb/factory-adapter-store';
import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'starts a new job and worktree from a fresh journal while retaining the abandoned intent across restart',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true, manualIssues: [577] });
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
        ...host.githubEnvironment,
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
  }
);

it(
  'does not import an abandoned root job as a legacy admission after restart',
  serviceCompositionTests,
  async () => {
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
        ...host.githubEnvironment,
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
  }
);

it(
  'reconciles an explicit implementation in its issue journal when the legacy root is empty',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const directory = `${host.directory}/state`;
    const admission = {
      actionId: 'explicit-action',
      issue: 577,
      selectionBase: host.base,
      base: host.base,
      prBase: 'main',
      includeCodeFromIssues: [],
      context: 'Retained scope',
    };
    const publication = {
      pr: 999,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
      commit: 'b'.repeat(40),
    };
    const journal = fileStore(jobStateDirectory(directory, admission.issue, 0));
    const schedule = fileScheduleStore(directory);
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      await host.save({ lost: false });
      await Effect.runPromise(schedule.read());
      expect(
        await Effect.runPromise(
          journal.reserve({
            ...admission,
            id: 'existing-explicit-job',
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
            branch: 'factory/existing-explicit-job',
            createdAt: 1,
            expectedStage: 'implementation',
          })
        )
      ).toBe(true);
      expect(await Effect.runPromise(journal.claimLaunch())).toBe(true);
      const control = await Effect.runPromise(journal.readControl());
      expect(
        await Effect.runPromise(
          journal.saveControl({
            ...control,
            revision: control.revision + 1,
            publication,
          })
        )
      ).toBe(true);
      await Effect.runPromise(
        schedule.save({
          revision: 0,
          concurrency: 1,
          allowance: 1,
          paused: false,
          admissions: [admission],
          actions: [
            {
              state: 'running',
              action: {
                kind: 'implement',
                id: admission.actionId,
                issue: admission.issue,
                reason: 'Existing implementation',
                base: { kind: 'main' },
                dependsOn: [],
              },
            },
          ],
        })
      );
      running = await startFactory({
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_PROJECT: host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: directory,
        FACTORY_PORT: '0',
      });
      await vi.waitFor(
        async () => {
          expect((await Effect.runPromise(schedule.read())).actions?.[0]).toMatchObject({
            state: 'published',
            result: {
              kind: 'published-pr',
              pr: publication.pr,
              url: publication.url,
              head: publication.commit,
            },
          });
        },
        { timeout: 10000, interval: 30 }
      );
      expect(await Effect.runPromise(fileStore(directory).read())).toBeNull();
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
  }
);
