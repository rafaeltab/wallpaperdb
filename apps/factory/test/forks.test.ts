import { controlledPlanningSafetyLayer } from '@wallpaperdb/factory-test-fixtures';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  Job,
  JobLive,
  JobStore,
  Issues,
  Execution,
  Time,
} from '@wallpaperdb/factory-capabilities/job';
import {
  Scheduler,
  SchedulerLive,
  PlanLive,
  PlanningSource,
  IPlanner,
  ScheduleStore,
  JobPool,
} from '@wallpaperdb/factory-capabilities/plan';
import { githubIssues, mainTip } from '@wallpaperdb/factory-adapter-github';
import { t3Execution } from '@wallpaperdb/factory-adapter-t3';
import { fileStore, fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { protocol, sendTo } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

// classification/uncertain: service-composition/integration — capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
it(
  'runs B and C concurrently from ready A with meaningful linear fork comparisons',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    const previousPath = process.env.PATH;
    const previousFixture = process.env.FACTORY_FIXTURE;
    process.env.PATH = `${host.directory}:${previousPath}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const workers: ManagedRuntime.ManagedRuntime<Job, never>[] = [];
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    const commit = (message: string) =>
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-am',
        message
      );
    try {
      await writeFile(join(host.repository, 'A.txt'), 'Verified prerequisite code');
      git('add', 'A.txt');
      commit('A');
      const a = git('rev-parse', 'HEAD');
      await host.save({
        parallel: true,
        lost: false,
        blockers: [{ number: 573, state: 'open' }],
        prerequisiteHeads: { 591: a },
      });
      const issues = githubIssues({
        send: sendTo(host.github.github),
        project: host.repository,
        base: host.base,
        readyPrerequisites: () => Effect.succeed([{ issue: 573, pr: 591, commit: a }]),
      });
      const schedule = fileScheduleStore(join(host.directory, 'schedule'));
      const jobs = new Map<number, Job>();
      for (const number of [574, 575]) {
        const worker = ManagedRuntime.make(
          JobLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(JobStore, fileStore(join(host.directory, `job-${number}`))),
                Layer.succeed(Issues, issues),
                Layer.succeed(Time, { now: () => Effect.succeed(number) }),
                Layer.succeed(
                  Execution,
                  t3Execution({
                    readMainTip: mainTip(sendTo(host.github.github)),
                    ...host.mcp,
                    project: host.repository,
                    projectId: 'project-id',
                    binary: host.binary,
                  })
                )
              )
            )
          )
        );
        workers.push(worker);
        jobs.set(number, await worker.runPromise(Job));
      }
      const source: PlanningSource = {
        verify: (selection) =>
          Effect.map(
            issues.inspect(selection.issue, {
              includeCodeFromIssues: selection.includeCodeFromIssues,
            }),
            (value) => (value.blockersReady ? undefined : 'Requested code unavailable')
          ),
        read: () =>
          Effect.gen(function* () {
            const state = yield* schedule.read();
            return {
              job: { kind: 'empty' as const },
              scheduleRevision: state.revision,
              admissions: state.admissions.map((item) => item.issue),
              capacity: { concurrency: 2, admission: 2 },
              availableCode: [{ issue: 573, pr: 591, commit: a }],
              issues: [574, 575].map((number) => ({
                number,
                url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
                title: 'Fork',
                body: 'Child of A',
                author: 'rafaeltab',
                open: true,
                labels: ['ready-for-agent'],
                comments: [],
                blockers: [573],
                parents: [],
                blockersReady: true,
                prerequisiteEvidence: `A ${a}`,
              })),
            };
          }),
      };
      const deps = Layer.mergeAll(
        Layer.succeed(Issues, issues),
        Layer.succeed(ScheduleStore, schedule),
        Layer.succeed(JobPool, {
          job: (number) => {
            const job = jobs.get(number);
            if (!job) throw new Error('Unknown demo issue');
            return Effect.succeed(job);
          },
        }),
        Layer.succeed(PlanningSource, source),
        Layer.succeed(IPlanner, {
          ownership: () => Effect.succeed(undefined),
          propose: (input) =>
            Effect.succeed({
              selected: [],
              additions: [574, 575]
                .filter((issue) => !input.admissions?.includes(issue))
                .slice(0, input.maximumSelections)
                .map((issue) => ({
                  id: `fork-${issue}`,
                  kind: 'implement' as const,
                  issue,
                  reason: 'Independent forks',
                  dependsOn: [],
                  base: { kind: 'pr' as const, issue: 573, pr: 591, head: a },
                })),
              deferred: [],
            }),
        })
      );
      const runtime = ManagedRuntime.make(
        SchedulerLive.pipe(
          Layer.provide(controlledPlanningSafetyLayer),
          Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(0) })),
          Layer.provideMerge(PlanLive.pipe(Layer.provide(deps))),
          Layer.provide(deps)
        )
      );
      try {
        const scheduler = await runtime.runPromise(Scheduler);
        await runtime.runPromise(
          scheduler.configure({ revision: -1, concurrency: 2, allowance: 2, paused: false })
        );
        expect(
          await runtime.runPromise(
            scheduler.start({ issue: 574, base: host.base, context: 'x'.repeat(16000) })
          )
        ).toMatchObject({ kind: 'job' });
        const status = await runtime.runPromise(scheduler.tick(host.base));
        expect(status.jobs).toHaveLength(2);
        const comparisons = [];
        for (const job of status.jobs) {
          if (job.kind !== 'job' || job.execution.kind !== 'found')
            throw new Error('Missing bound worker');
          expect(job.execution.status).toBe('running');
          expect(job.intent.base).toBe(a);
          expect(job.intent.prBase).toBe('factory/pr-591');
          const reopened = await Effect.runPromise(
            fileStore(join(host.directory, `job-${job.intent.issue}`)).read()
          );
          expect(reopened).toMatchObject({
            base: a,
            prBase: 'factory/pr-591',
            prerequisiteEvidence: expect.stringContaining(a),
          });
          if (job.intent.issue === 574) expect(reopened?.context).toBe('x'.repeat(16000));
          expect(await readFile(join(job.execution.worktree, 'A.txt'), 'utf8')).toBe(
            'Verified prerequisite code'
          );
          await writeFile(join(job.execution.worktree, `${job.intent.issue}.txt`), 'Child code');
          git('-C', job.execution.worktree, 'add', '.');
          git(
            '-C',
            job.execution.worktree,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            'commit',
            '-m',
            `Child ${job.intent.issue}`
          );
          expect(git('diff', '--name-only', `${a}...${job.intent.branch}`)).toBe(
            `${job.intent.issue}.txt`
          );
          expect(git('rev-list', '--merges', `${host.base}..${job.intent.branch}`)).toBe('');
          comparisons.push({
            issue: job.intent.issue,
            base: a,
            target: job.intent.prBase,
            head: git('rev-parse', job.intent.branch),
            files: git('diff', '--name-only', `${a}...${job.intent.branch}`),
          });
        }
        console.log(
          JSON.stringify({
            provenance:
              'Production scheduler, jobs, storage and GitHub/T3 adapters; isolated real Git/worktrees; controlled external protocols and deterministic planner. A is supplied as a factory-published prerequisite, not a live model publication.',
            comparisons,
          })
        );
      } finally {
        await runtime.dispose();
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.dispose()));
      process.env.PATH = previousPath;
      if (previousFixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previousFixture;
      await host.cleanup();
    }
  }
);
