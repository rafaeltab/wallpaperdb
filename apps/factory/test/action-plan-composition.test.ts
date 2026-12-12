import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Option } from 'effect';
import { expect, it, vi } from 'vitest';
import {
  fileScheduleStore,
  fileStore,
  jobStateDirectory,
} from '@wallpaperdb/factory-adapter-store';
import type { Start } from '@wallpaperdb/factory-capabilities/job';
import type { ImplementationAction, ProposedAction } from '@wallpaperdb/factory-capabilities/plan';
import { startFactory } from '../src/composition/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

async function exercise(
  classification: 'clean' | 'simple' | 'complex' | 'unclassified' | 'ci-repair' | 'ci-foreign'
) {
  const foreign = classification === 'ci-foreign';
  const repairing = classification === 'ci-repair' || foreign;
  const clean = classification === 'clean' || repairing;
  const host = await protocol();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const state = join(host.directory, 'state');
  const schedule = fileScheduleStore(state);
  const configuration = {
    ...host.mcpEnvironment,
    ...host.githubEnvironment,
    FACTORY_PROJECT: host.repository,
    FACTORY_T3_PROJECT_ID: 'project-id',
    FACTORY_BASE: host.base,
    FACTORY_T3_BINARY: host.binary,
    FACTORY_STATE: state,
    FACTORY_PORT: '0',
    ...(classification === 'unclassified' && { FACTORY_AGENT_RECONCILIATION_LIMIT: '1' }),
  };
  const git = (directory: string, ...args: string[]) =>
    execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  const issue = (number: number, body: string) => ({
    number,
    title: `Issue ${number}`,
    body,
    state: 'OPEN',
    url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
    author: { login: 'rafaeltab' },
    labels: [{ name: 'ready-for-agent' }],
    comments: [],
  });
  const a = 1;
  const b = 2;
  const consumer = 3;
  const mainImplementation = (id: string, number: number): ImplementationAction => ({
    id,
    kind: 'implement',
    issue: number,
    reason: 'Implement independently on main',
    dependsOn: [],
    base: { kind: 'main' },
  });
  const baseIssues = [issue(a, 'Add A'), issue(b, 'Add B')];
  const downstream = issue(consumer, 'Use the stacked implementation of B\n\nBlocked by: #2');
  const settings = { lost: false, parallel: true, base: host.base };
  const readState = () => Effect.runPromise(schedule.read());
  const action = async (id: string) =>
    (await readState()).actions?.find((record) => record.action.id === id);
  const options = { timeout: 15000, interval: 30 };
  let running: Awaited<ReturnType<typeof startFactory>> | undefined;

  const publish = async (admission: Start, pr: number, name: string) => {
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
  };

  try {
    const origin = join(host.directory, 'remote.git');
    git(host.directory, 'init', '--bare', origin);
    git(host.repository, 'remote', 'add', 'origin', origin);
    git(host.repository, 'config', 'user.name', 'Test');
    git(host.repository, 'config', 'user.email', 'test@example.invalid');
    git(host.repository, 'push', 'origin', 'main');
    const additions: ProposedAction[] = [
      {
        id: 'stack',
        kind: 'rebase',
        reason: 'Put B on A after both implementations publish',
        dependsOn: ['work-a', 'work-b'],
        topic: { kind: 'action', id: 'work-b' },
        destination: { kind: 'action', id: 'work-a' },
      },
      {
        ...mainImplementation('consumer', consumer),
        base: { kind: 'action', id: 'stack', issue: b },
        dependsOn: ['stack'],
      },
    ];
    await host.save({
      ...settings,
      planning: { candidates: [consumer], issues: [...baseIssues, downstream] },
      planner: { proposal: { selected: [], additions, deferred: [] } },
    });
    expect(
      await Effect.runPromise(
        schedule.save({
          revision: 0,
          concurrency: clean ? 2 : 3,
          allowance: 3,
          paused: false,
          admissions: [],
          actions: [
            { state: 'queued', action: mainImplementation('work-a', a) },
            { state: 'queued', action: mainImplementation('work-b', b) },
          ],
        })
      )
    ).toBe(true);
    running = await startFactory(configuration);
    const first = running;
    await vi.waitFor(async () => {
      const jobs = (await first.schedule()).jobs;
      expect(jobs).toHaveLength(2);
      for (const job of jobs)
        expect(job).toMatchObject({
          intent: { base: host.base, prBase: 'main' },
          execution: { kind: 'found', status: 'running' },
        });
    }, options);

    await vi.waitFor(async () => {
      expect(await action('stack')).toMatchObject({ state: 'queued' });
      expect(await action('consumer')).toMatchObject({ state: 'queued' });
    }, options);
    await first.close();
    running = undefined;

    const admissions = (await readState()).admissions;
    const owner = (number: number) => {
      const admission = admissions.find(({ issue }) => issue === number);
      if (!admission) throw new Error(`Missing admission for issue ${number}`);
      return admission;
    };
    const publishedA = await publish(owner(a), 101, 'A');
    const publishedB = await publish(owner(b), 102, 'B');
    let thirdHead: string | undefined;
    if (classification === 'clean') {
      git(host.repository, 'switch', '-c', 'third', host.base);
      await writeFile(join(host.repository, 'C.txt'), 'C');
      git(host.repository, 'add', 'C.txt');
      git(host.repository, 'commit', '-m', 'C');
      thirdHead = git(host.repository, 'rev-parse', 'HEAD');
      git(host.repository, 'push', 'origin', 'third');
      git(host.repository, 'switch', 'main');
      const current = await readState();
      expect(
        await Effect.runPromise(
          schedule.save({
            ...current,
            revision: current.revision + 1,
            actions: [
              ...(current.actions ?? []),
              {
                state: 'queued',
                action: {
                  id: 'extend-stack',
                  kind: 'rebase',
                  reason: 'Put C on the published rebase of B',
                  dependsOn: ['stack'],
                  topic: { kind: 'pr', pr: 103, head: thirdHead },
                  destination: { kind: 'action', id: 'stack' },
                },
              },
            ],
          })
        )
      ).toBe(true);
    }
    const originalHeads = { 101: publishedA.commit, 102: publishedB.commit };
    const provider = {
      ...settings,
      // The dependent stays discoverable on the Project, so planning keeps running.
      planner: { proposal: { selected: [], deferred: [] } },
      ...(clean
        ? {}
        : {
            restack: {
              outcome: classification === 'complex' ? 'COMPLEX' : 'SIMPLE',
              review: true,
              loseLaunch: true,
              repair: classification === 'complex',
            },
            loseInitialReviewSend: true,
            omitRecoveryClassification: classification === 'unclassified',
          }),
      overrides: { status: 'completed' },
      ...(classification === 'clean' && { holds: ['group', 'confirm-group'] }),
      pendingChecks: { 101: 'always' as const, 102: 'rewritten' as const },
      join: {
        blockers: [],
        evidence: `${publishedB.url} ${publishedB.commit}`,
        issueBodyContext: { [consumer]: '\n\nBlocked by: #2' },
        members: [],
        originalHeads,
        prs: {
          101: { branch: publishedA.branch, base: 'main' },
          102: { branch: publishedB.branch, base: 'main' },
          ...(thirdHead && { 103: { branch: 'third', base: 'main', observeRemoteBase: true } }),
        },
      },
    };
    await host.save(provider);
    await publishedA.recordReceipt();
    running = await startFactory(configuration);
    await vi.waitFor(async () => {
      expect(await action('work-a')).toMatchObject({
        state: 'published',
        result: { pr: 101, head: publishedA.commit },
      });
    }, options);
    expect(await action('stack')).toMatchObject({ state: 'queued' });
    expect(git(host.repository, 'ls-remote', 'origin', publishedB.branch)).toContain(
      publishedB.commit
    );
    await running.close();
    running = undefined;

    await publishedB.recordReceipt();
    running = await startFactory(configuration);
    let final = running;
    if (classification === 'unclassified') {
      await vi.waitFor(async () => {
        expect(await action('stack')).toMatchObject({
          state: 'failed',
          reason: expect.stringContaining('Recovery reconciliation attempt limit reached'),
        });
        expect(await action('conflict:stack')).toMatchObject({ state: 'failed' });
        expect(await action('consumer')).toMatchObject({ state: 'failed' });
      }, options);
      expect(git(host.repository, 'ls-remote', 'origin', publishedB.branch)).toContain(
        publishedB.commit
      );
      const starts = (await host.calls()).filter(
        (call) =>
          call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
      );
      expect(starts).toHaveLength(3);
      return;
    }
    // Downstream work after a complex rebase or a CI repair waits for fresh passing checks.
    const postRestartOptions =
      classification === 'complex' || repairing ? { ...options, timeout: 50000 } : options;
    if (classification === 'clean') {
      try {
        await vi.waitFor(async () => {
          expect(await readFile(join(host.directory, 'held-group'), 'utf8')).toBe('group');
        }, options);
        expect(await action('stack')).toMatchObject({ state: 'published', result: { pr: 102 } });
        await vi.waitFor(
          async () => {
            expect(await action('extend-stack')).toMatchObject({
              state: 'running',
              progress: { phase: 'replayed' },
            });
          },
          { ...options, timeout: 8000 }
        );
        await writeFile(join(host.directory, 'release-group'), '');
        await vi.waitFor(async () => {
          expect(await readFile(join(host.directory, 'held-confirm-group'), 'utf8')).toBe(
            'confirm-group'
          );
          expect(await action('extend-stack')).toMatchObject({
            state: 'published',
            result: { pr: 103 },
          });
        }, options);
        expect(
          (await host.calls()).some(({ args }) =>
            args.includes('repos/rafaeltab/wallpaperdb/stacks?pull_request=103')
          )
        ).toBe(false);
        await vi.waitFor(async () => {
          const stopped = await Effect.runPromise(
            // Let the active scheduling cycle finish before testing shutdown.
            schedule.withCycle(
              Effect.promise(async () => {
                const serverClosed = once(final.app.server, 'close');
                const closing = final.close();
                await serverClosed;
                await writeFile(join(host.directory, 'release-confirm-group'), '');
                await closing;
              })
            )
          );
          expect(Option.isSome(stopped)).toBe(true);
        }, options);
        const closed = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
        expect(closed.groups).toEqual([
          { number: 900, pull_requests: [{ number: 101 }, { number: 102 }, { number: 103 }] },
        ]);
        running = await startFactory(configuration);
        final = running;
      } finally {
        await writeFile(join(host.directory, 'release-group'), '');
        await writeFile(join(host.directory, 'release-confirm-group'), '');
      }
    }
    const rewritten = await vi.waitFor(async () => {
      const record = await action('stack');
      if (record?.state !== 'published') throw new Error(JSON.stringify(record));
      return record.result;
    }, postRestartOptions);
    expect(rewritten).toMatchObject({
      pr: 102,
      rebase: {
        target: publishedA.branch,
        onto: publishedA.commit,
        ...(clean ? {} : { classification }),
      },
    });
    expect(rewritten.head).not.toBe(publishedB.commit);
    expect(git(host.repository, 'ls-remote', 'origin', publishedB.branch)).toContain(
      rewritten.head
    );
    expect(git(host.repository, 'diff', '--name-only', host.base, rewritten.head)).toBe(
      clean ? 'A.txt\nB.txt' : 'A.txt\nB.txt\nshared.txt'
    );
    if (!clean) {
      expect(await action('conflict:stack')).toMatchObject({
        action: { kind: 'conflict-resolution' },
        state: 'published',
        result: { pr: 102, head: rewritten.head },
      });
      const resolution = git(host.repository, 'show', `${rewritten.head}:shared.txt`);
      expect(resolution).toBe(
        classification === 'simple'
          ? 'resolved D and C behavior'
          : 'resolved D and C after independent review'
      );
    }
    for (const name of ['A', 'B']) {
      const blob = execFileSync(
        'git',
        ['-C', host.repository, 'show', `${rewritten.head}:${name}.txt`],
        {
          encoding: 'utf8',
        }
      );
      expect(blob).toBe(name);
    }
    const hostedPath = join(host.directory, 'join-live.json');
    const hosted = await vi.waitFor(async () => {
      const observed = JSON.parse(await readFile(hostedPath, 'utf8'));
      expect(observed.prs['102'].base).toBe(publishedA.branch);
      expect(observed.groups).toEqual([
        {
          number: 900,
          pull_requests: [
            { number: 101 },
            { number: 102 },
            ...(thirdHead ? [{ number: 103 }] : []),
          ],
        },
      ]);
      return observed;
    }, postRestartOptions);

    await vi.waitFor(async () => {
      expect((await final.schedule()).jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            intent: expect.objectContaining({ issue: b }),
            delivery: expect.objectContaining({
              commit: rewritten.head,
              activity: 'waiting-for-ci',
              ready: false,
            }),
          }),
        ])
      );
    }, postRestartOptions);
    let downstreamHead = rewritten.head;
    if (repairing) {
      const configure = async (
        ignoredCiChecks: string[],
        allowance: number,
        concurrency = 2,
        paused = false
      ) => {
        const current = await readState();
        expect(
          await final.configure({
            revision: current.controlsRevision ?? current.revision,
            concurrency,
            allowance,
            paused,
            ignoredCiChecks,
          })
        ).toBe('saved');
      };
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
      await vi.waitFor(async () => {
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
      }, options);
      expect(await activeRepair()).toBeUndefined();
      expect(await repairStarts()).toEqual([]);

      const waitForUnreadyCi = (failed: boolean) =>
        vi.waitFor(async () => {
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
        }, options);
      if (!foreign) {
        await configure([], 3, 4, true);
        await vi.waitFor(async () => {
          expect(await activeRepair()).toMatchObject({
            state: 'queued',
            failingChecks: ['E2E Tests'],
          });
        }, options);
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
      await vi.waitFor(async () => {
        expect(await activeRepair()).toMatchObject({
          action: { pr: 102, head: rewritten.head, dependsOn: ['stack'] },
          state: foreign ? 'queued' : 'running',
        });
        expect(await repairStarts()).toHaveLength(foreign ? 0 : 1);
      }, options);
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
        await vi.waitFor(async () => {
          expect(await activeRepair()).toMatchObject({ state: 'failed' });
        }, options);
        expect(await repairStarts()).toHaveLength(0);
        expect((await readState()).admissions.map(({ issue }) => issue).sort()).toEqual([a, b]);
        expect(git(host.repository, 'ls-remote', 'origin', publishedB.branch)).toContain(advanced);
        return;
      }

      await waitForUnreadyCi(true);
      await configure([], 3, 4);
      await setChecks('PENDING');
      await final.close();
      running = undefined;
      running = await startFactory(configuration);
      final = running;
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
      downstreamHead = git(worker, 'rev-parse', 'HEAD');
      git(worker, 'push', 'origin', `HEAD:refs/heads/${publishedB.branch}`);
      await vi.waitFor(async () => {
        const observed = (await final.schedule()).jobs.find(
          (job) => job.kind === 'job' && job.intent.issue === b
        );
        expect(observed).toMatchObject({
          delivery: { pr: { commit: downstreamHead, ci: { failed: true } } },
        });
      }, options);
      expect(await activeRepair()).toMatchObject({ state: 'running' });
      expect(await action('consumer')).toMatchObject({ state: 'queued' });
      await setChecks('SUCCESS');
      await vi.waitFor(async () => {
        expect(await activeRepair()).toMatchObject({
          state: 'published',
          result: { pr: 102, head: downstreamHead },
        });
      }, options);
      expect(await repairStarts()).toHaveLength(1);
      // The scheduler reserves the consumer before launching and observing its worker.
      await vi.waitFor(async () => {
        expect(
          (await readState()).admissions.find(({ issue }) => issue === consumer)
        ).toMatchObject({ actionId: 'consumer', base: downstreamHead });
      }, options);
    }
    if (classification === 'clean') {
      // Prior eligible CI can be reused once an execution slot is available.
      expect(await action('consumer')).toMatchObject({ state: 'queued' });
      const current = await readState();
      expect(
        await final.configure({
          revision: current.controlsRevision ?? current.revision,
          concurrency: 3,
          allowance: 3,
          paused: false,
        })
      ).toBe('saved');
    }
    if (classification === 'complex') {
      // The exact published result still has pending checks despite B's earlier pass.
      expect(await action('consumer')).toMatchObject({ state: 'queued' });
      await host.save({ ...provider, pendingChecks: { 101: 'always' } });
    }
    await vi.waitFor(async () => {
      expect((await final.schedule()).jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            intent: expect.objectContaining({
              issue: consumer,
              base: downstreamHead,
              basePullRequest: 102,
              prBase: publishedB.branch,
            }),
            execution: expect.objectContaining({ kind: 'found' }),
          }),
        ])
      );
    }, postRestartOptions);
    const starts = (await host.calls()).filter(
      (call) => call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
    );
    expect(starts).toHaveLength(classification === 'clean' ? 3 : 4);
    const reviewSends = (await host.calls()).filter(
      (call) =>
        call.binary === 't3' &&
        call.args[1] === 'send' &&
        call.args[3]?.includes('Run focused independent')
    );
    expect(reviewSends).toHaveLength(classification === 'complex' ? 1 : 0);
    process.stdout.write(
      `Factory handoff (${classification}): B published ${rewritten.head} onto A after restart. Downstream started ${classification === 'ci-repair' ? `on repaired head ${downstreamHead} after fresh passing CI` : classification === 'complex' ? 'after fresh passing CI' : 'with current CI pending'}.\n`
    );
  } finally {
    await running?.close();
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}

// Quarantined pending #1143 (intermittent action-plan-composition exercise() state flakes in CI).
const quarantinedServiceCompositionTests = {
  ...serviceCompositionTests,
  tags: [...serviceCompositionTests.tags, 'status/flaky', 'status/quarantined'],
};

it.each(['clean', 'simple'] as const)(
  'restores a sibling stack plan and starts downstream work after a %s rebase',
  { ...quarantinedServiceCompositionTests, timeout: 60000 },
  exercise
);

it(
  'restores a sibling stack plan and starts downstream work after a complex rebase',
  { ...quarantinedServiceCompositionTests, timeout: 120000 },
  () => exercise('complex')
);

it(
  'fails a conflict when the latest receipt omits classification after reconciliation',
  { ...quarantinedServiceCompositionTests, timeout: 60000 },
  () => exercise('unclassified')
);

it(
  'ignores a configured failure, then repairs it when applicable and starts downstream on the passing head',
  { ...quarantinedServiceCompositionTests, timeout: 90000 },
  () => exercise('ci-repair')
);

it(
  'preserves a passing external append and rejects it as the result of an unstarted repair',
  { ...quarantinedServiceCompositionTests, timeout: 90000 },
  () => exercise('ci-foreign')
);
