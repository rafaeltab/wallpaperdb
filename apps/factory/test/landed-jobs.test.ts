import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileScheduleStore, fileStore } from '@wallpaperdb/factory-adapter-store';
import { initialScheduleState } from '@wallpaperdb/factory-capabilities/plan';
import { scheduleSchema } from '@wallpaperdb/factory-platform';
import { protocol, serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';

const landedJobs = 25;

/** Saves a paused schedule whose jobs have all landed and retired. */
async function saveLandedJobs(state: string, base: string) {
  const admissions = Array.from({ length: landedJobs }, (_, index) => ({
    issue: index + 1,
    actionId: `work-${index + 1}`,
    base,
    context: '',
  }));
  await Effect.runPromise(
    fileScheduleStore(state).save({
      ...initialScheduleState,
      revision: 0,
      paused: true,
      admissions,
    })
  );
  for (const admission of admissions) {
    const { issue } = admission;
    const store = fileStore(join(state, `issue-${issue}`));
    await Effect.runPromise(
      store.reserve({
        ...admission,
        id: `job-${issue}`,
        issueUrl: `https://github.com/rafaeltab/wallpaperdb/issues/${issue}`,
        branch: `factory/job-${issue}`,
        createdAt: 1,
        expectedStage: 'implementation',
      })
    );
    await Effect.runPromise(
      store.saveControl({
        revision: 0,
        cancelled: false,
        claimed: [],
        retirement: {
          publication: {
            url: `https://github.com/rafaeltab/wallpaperdb/pull/${1000 + issue}`,
            commit: base,
          },
          execution: { threadId: `thread-${issue}`, status: 'completed' },
        },
      })
    );
  }
}

it(
  'neither writes nor validates the schedule once per landed job on each tick',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const state = join(host.directory, 'state');
    vi.stubEnv('PATH', `${host.directory}:${process.env.PATH}`);
    vi.stubEnv('FACTORY_FIXTURE', host.configFile);
    const parse = vi.spyOn(scheduleSchema, 'parse');
    let factory: Awaited<ReturnType<typeof startFactory>> | undefined;
    let database: DatabaseSync | undefined;
    try {
      await saveLandedJobs(state, host.base);
      factory = await startFactory({
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: state,
        FACTORY_PORT: '0',
      });
      const reader = new DatabaseSync(join(state, 'factory.sqlite'), { readOnly: true });
      database = reader;
      reader.exec('PRAGMA busy_timeout = 5000');
      const row = () =>
        reader
          .prepare(
            `select r.jobs_observed_at as tick, f.value as facts
             from observation_refresh r join github_rich_facts f on f.id = r.id`
          )
          .get() as { tick: number; facts: string } | undefined;
      const generation = () => JSON.parse(row()?.facts ?? '{}').reporting?.generation ?? 0;
      const reported = () =>
        Object.entries<{ observedAt?: number }>(
          JSON.parse(row()?.facts ?? '{}').reporting?.items ?? {}
        ).filter(([key, item]) => key.startsWith('job:') && item.observedAt !== undefined).length;
      await vi.waitFor(() => expect(reported()).toBe(landedJobs), { timeout: 20000, interval: 50 });

      const ticks = new Set<number>();
      const before = { generation: generation(), parses: parse.mock.calls.length };
      await vi.waitFor(
        () => {
          ticks.add(row()?.tick ?? 0);
          expect(ticks.size).toBeGreaterThan(3);
        },
        { timeout: 20000, interval: 20 }
      );
      // A metadata sync may begin a generation of its own, but no landed job may.
      expect(generation() - before.generation).toBeLessThan(landedJobs);
      expect(parse.mock.calls.length - before.parses).toBeLessThan(landedJobs);
      const { jobs } = await factory.schedule();
      expect(jobs).toHaveLength(landedJobs);
      for (const job of jobs)
        expect(job).toMatchObject({ delivery: { landed: true, active: false } });
    } finally {
      database?.close();
      await factory?.close();
      parse.mockRestore();
      vi.unstubAllEnvs();
      await host.cleanup();
    }
  }
);
