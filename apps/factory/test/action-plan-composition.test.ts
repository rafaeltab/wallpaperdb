import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Option } from 'effect';
import { expect, it, vi } from 'vitest';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import type { ImplementationAction, ProposedAction } from '@wallpaperdb/factory-capabilities/plan';
import { startFactory } from '../src/composition/index.js';
import { protocol, receivedWrites } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { publishWorker, repairStackedCi } from './fixtures/action-plan.js';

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
  const stackMembers = async () => {
    const read = await host.github.github.readPullRequestStacks(102);
    return read.ok && read.value.map((stack) => stack.pull_requests.map(({ number }) => number));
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
      planner: { proposal: { additions, deferred: [] } },
    });
    expect(
      await Effect.runPromise(
        schedule.save({
          revision: 0,
          // Unlike the revision, ticks leave this unchanged.
          controlsRevision: 0,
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
    const publication = { host, state, clean, git };
    const publishedA = await publishWorker(publication, owner(a), 101, 'A');
    const publishedB = await publishWorker(publication, owner(b), 102, 'B');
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
      planner: { proposal: { deferred: [] } },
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
        // Planning in the running tick could outlast the next hold.
        expect(
          await final.configure({
            revision: (await readState()).controlsRevision ?? 0,
            concurrency: 2,
            allowance: 3,
            paused: true,
          })
        ).toBe('saved');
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
          host.github.http
            ?.requests()
            .some(({ path }) => /\/stacks\?(?:.*&)?pull_request=103\b/.test(path))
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
        expect(await stackMembers()).toEqual([[101, 102, 103]]);
        const held = await readState();
        const resumed = { ...held, revision: held.revision + 1, paused: false };
        expect(await Effect.runPromise(schedule.save(resumed))).toBe(true);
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
      const read = await host.github.github.readPullRequest(102);
      expect(read).toMatchObject({ ok: true, value: { baseRefName: publishedA.branch } });
      expect(await stackMembers()).toEqual([[101, 102, ...(thirdHead ? [103] : [])]]);
      return observed;
    }, postRestartOptions);
    const pulls = '/repos/rafaeltab/wallpaperdb/pulls';
    const stacks = '/repos/rafaeltab/wallpaperdb/stacks';
    expect(receivedWrites(host.github)).toEqual([
      { method: 'PATCH', path: `${pulls}/102`, body: { base: publishedA.branch } },
      { method: 'POST', path: stacks, body: { pull_requests: [101, 102] } },
      ...(thirdHead
        ? [
            { method: 'PATCH', path: `${pulls}/103`, body: { base: publishedB.branch } },
            {
              method: 'POST',
              path: expect.stringMatching(/\/stacks\/\d+\/add$/),
              body: { pull_requests: [103] },
            },
          ]
        : []),
    ]);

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
      const repaired = await repairStackedCi({
        host,
        git,
        foreign,
        a,
        b,
        consumer,
        publishedA,
        publishedB,
        rewritten,
        hosted,
        hostedPath,
        provider,
        readState,
        action,
        options,
        final,
        restart: async () => {
          await final.close();
          running = undefined;
          running = await startFactory(configuration);
          final = running;
          return final;
        },
      });
      if (!repaired) return;
      downstreamHead = repaired;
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
