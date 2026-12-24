import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect } from 'vitest';
import { fileStore, jobStateDirectory } from '@wallpaperdb/factory-adapter-store';
import type { Start } from '@wallpaperdb/factory-capabilities/job';
import type { ActionRecord, ScheduleState } from '@wallpaperdb/factory-capabilities/plan';
import type { protocol } from '@wallpaperdb/factory-test-fixtures';
import type { startFactory } from '../../src/composition/index.js';
import type { SchedulerTicks } from './scheduler-ticks.js';

type Host = Awaited<ReturnType<typeof protocol>>;
type Running = Awaited<ReturnType<typeof startFactory>>;
type Git = (directory: string, ...args: string[]) => string;

/** Commits and pushes a worker's change; its publication receipt is recorded on demand. */
export async function publishWorker(
  scenario: { host: Host; state: string; clean: boolean; git: Git },
  admission: Start,
  pr: number,
  name: string
) {
  const { host, state, clean, git } = scenario;
  const journal = fileStore(jobStateDirectory(state, admission.issue, admission.generation ?? 0));
  const intent = await Effect.runPromise(journal.read());
  if (!intent) throw new Error('Missing owning journal');
  const worktree = join(host.directory, `worker-${intent.branch.replaceAll('/', '-')}`);
  await writeFile(join(worktree, `${name}.txt`), name);
  if (!clean) await writeFile(join(worktree, 'shared.txt'), name);
  git(worktree, 'add', '.');
  git(
    worktree,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    name
  );
  git(worktree, 'push', 'origin', intent.branch);
  const commit = git(worktree, 'rev-parse', 'HEAD');
  const url = `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`;
  return {
    branch: intent.branch,
    commit,
    url,
    recordReceipt: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const control = yield* journal.readControl();
          expect(
            yield* journal.saveControl({
              ...control,
              revision: control.revision + 1,
              publication: { pr, url, commit },
              // B's earlier checks passed. Its rewritten head's checks will be pending.
              ...(name === 'B'
                ? { prerequisite: { url, commit, base: 'main', parent: host.base } }
                : {}),
            })
          ).toBe(true);
          const first = yield* journal.readStage(0);
          expect(
            yield* journal.saveStage({
              stage: 'ci',
              index: first ? 1 : 0,
              threadId: intent.branch,
              commit,
              previousRunId: null,
            })
          ).toBe(true);
        })
      ),
  };
}

/** A running tick can save the schedule first, which makes the revision stale. */
export async function saveControls(
  schedule: { until: SchedulerTicks['until']; readState: () => Promise<ScheduleState> },
  factory: Running,
  controls: Omit<Parameters<Running['configure']>[0], 'revision'>
) {
  const outcome = await schedule.until(async () => {
    const { controlsRevision, revision } = await schedule.readState();
    const saved = await factory.configure({ revision: controlsRevision ?? revision, ...controls });
    if (saved === 'conflict') throw new Error('The schedule changed while saving controls');
    return saved;
  });
  expect(outcome).toBe('saved');
}

/** Repairs hosted CI on the rewritten stack head; undefined when a foreign append wins. */
export async function repairStackedCi(scenario: {
  host: Host;
  git: Git;
  foreign: boolean;
  a: number;
  b: number;
  consumer: number;
  publishedA: { branch: string };
  publishedB: { branch: string };
  rewritten: { head: string };
  hosted: object;
  hostedPath: string;
  provider: object;
  readState: () => Promise<ScheduleState>;
  action: (id: string) => Promise<ActionRecord | undefined>;
  until: SchedulerTicks['until'];
  final: Running;
  restart: () => Promise<Running>;
}): Promise<string | undefined> {
  const { host, git, foreign, a, b, consumer, publishedA, publishedB, rewritten } = scenario;
  const { hosted, hostedPath, provider, readState, action, until } = scenario;
  let final = scenario.final;
  const configure = (
    ignoredCiChecks: string[],
    allowance: number,
    concurrency = 2,
    paused = false
  ) =>
    saveControls({ until, readState }, final, { concurrency, allowance, paused, ignoredCiChecks });
  const setChecks = async (result: 'SUCCESS' | 'FAILURE' | 'PENDING') => {
    const next = join(host.directory, 'join-checks.json');
    await writeFile(
      next,
      JSON.stringify({
        ...hosted,
        newCI: result === 'PENDING' ? 'FAILURE' : result,
        failingCheck: 'E2E Tests',
      })
    );
    await rename(next, hostedPath);
    await host.save({
      ...provider,
      overrides: undefined,
      pendingChecks: {
        101: 'always',
        ...(result === 'PENDING' && { 102: 'rewritten' }),
      },
    });
  };
  const activeRepair = async () =>
    (await readState()).actions?.find(({ action }) => action.kind === 'ci-repair');
  const repairStarts = async () =>
    (await host.calls()).filter(
      (call) =>
        call.binary === 't3' &&
        call.args[1] === 'start' &&
        call.args[3]?.includes('Repair applicable hosted CI')
    );
  // Keep the published owners complete while the new repair worker remains active.
  for (const { branch } of [publishedA, publishedB]) {
    const path = join(host.directory, `resource-${branch.replaceAll('/', '-')}.json`);
    const resource = JSON.parse(await readFile(path, 'utf8'));
    const replacement = `${path}.tmp`;
    await writeFile(replacement, JSON.stringify({ ...resource, status: 'completed' }));
    await rename(replacement, path);
  }
  await configure(['E2E Tests'], 2);
  await setChecks('FAILURE');
  await until(async () => {
    expect((await final.schedule()).jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          intent: expect.objectContaining({ issue: b }),
          delivery: expect.objectContaining({
            commit: rewritten.head,
            ready: true,
            pr: expect.objectContaining({ ci: expect.objectContaining({ failed: false }) }),
          }),
        }),
      ])
    );
  });
  expect(await activeRepair()).toBeUndefined();
  expect(await repairStarts()).toEqual([]);

  const waitForUnreadyCi = (failed: boolean) =>
    until(async () => {
      expect((await final.schedule()).jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            intent: expect.objectContaining({ issue: b }),
            delivery: expect.objectContaining({
              commit: rewritten.head,
              ready: false,
              pr: expect.objectContaining({ ci: expect.objectContaining({ failed }) }),
            }),
          }),
        ])
      );
    });
  if (!foreign) {
    await configure([], 3, 4, true);
    await until(async () => {
      expect(await activeRepair()).toMatchObject({
        state: 'queued',
        failingChecks: ['E2E Tests'],
      });
    });
    expect(await repairStarts()).toEqual([]);
    await waitForUnreadyCi(true);
    await setChecks('PENDING');
    await configure([], 3, 4);
    await waitForUnreadyCi(false);
    expect(await activeRepair()).toMatchObject({ state: 'queued' });
    expect(await action('consumer')).toMatchObject({ state: 'queued' });
    expect(await repairStarts()).toEqual([]);
    await setChecks('FAILURE');
  }
  await configure([], 3, foreign ? 1 : 2);
  await until(async () => {
    expect(await activeRepair()).toMatchObject({
      action: { pr: 102, head: rewritten.head, dependsOn: ['stack'] },
      state: foreign ? 'queued' : 'running',
    });
    expect(await repairStarts()).toHaveLength(foreign ? 0 : 1);
  });
  expect(await action('consumer')).toMatchObject({ state: 'queued' });
  if (foreign) {
    const writer = join(host.directory, 'foreign-writer');
    git(host.repository, 'worktree', 'add', '--detach', writer, rewritten.head);
    await writeFile(join(writer, 'outside.txt'), 'Foreign code');
    git(writer, 'add', 'outside.txt');
    git(writer, 'commit', '-m', 'Append outside Factory repair');
    const advanced = git(writer, 'rev-parse', 'HEAD');
    git(writer, 'push', 'origin', `HEAD:refs/heads/${publishedB.branch}`);
    await setChecks('SUCCESS');
    await until(async () => {
      expect(await activeRepair()).toMatchObject({ state: 'failed' });
    });
    expect(await repairStarts()).toHaveLength(0);
    expect((await readState()).admissions.map(({ issue }) => issue).sort()).toEqual([a, b]);
    expect(git(host.repository, 'ls-remote', 'origin', publishedB.branch)).toContain(advanced);
    return;
  }

  await waitForUnreadyCi(true);
  await configure([], 3, 4);
  await setChecks('PENDING');
  final = await scenario.restart();
  await waitForUnreadyCi(false);
  expect(await repairStarts()).toHaveLength(1);
  expect(await activeRepair()).toMatchObject({
    state: 'running',
    failingChecks: ['E2E Tests'],
  });
  expect(await action('consumer')).toMatchObject({ state: 'queued' });
  await setChecks('FAILURE');

  const launch = (await repairStarts()).at(0);
  if (!launch) throw new Error('Missing repair worker');
  const workerBranch = launch.args[launch.args.indexOf('--branch') + 1];
  const worker = join(host.directory, `worker-${workerBranch.replaceAll('/', '-')}`);
  await writeFile(join(worker, 'repair.txt'), 'CI fix');
  git(worker, 'add', 'repair.txt');
  git(worker, 'commit', '-m', 'Repair CI');
  const downstreamHead = git(worker, 'rev-parse', 'HEAD');
  git(worker, 'push', 'origin', `HEAD:refs/heads/${publishedB.branch}`);
  await until(async () => {
    const observed = (await final.schedule()).jobs.find(
      (job) => job.kind === 'job' && job.intent.issue === b
    );
    expect(observed).toMatchObject({
      delivery: { pr: { commit: downstreamHead, ci: { failed: true } } },
    });
  });
  expect(await activeRepair()).toMatchObject({ state: 'running' });
  expect(await action('consumer')).toMatchObject({ state: 'queued' });
  await setChecks('SUCCESS');
  await until(async () => {
    expect(await activeRepair()).toMatchObject({
      state: 'published',
      result: { pr: 102, head: downstreamHead },
    });
  });
  expect(await repairStarts()).toHaveLength(1);
  // The scheduler reserves the consumer before launching and observing its worker.
  await until(async () => {
    expect((await readState()).admissions.find(({ issue }) => issue === consumer)).toMatchObject({
      actionId: 'consumer',
      base: downstreamHead,
    });
  });
  return downstreamHead;
}
