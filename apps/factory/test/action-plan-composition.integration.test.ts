import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { fileScheduleStore, fileStore, jobStateDirectory } from '../src/adapters/store/index.js';
import type { Start } from '../src/capabilities/job/index.js';
import type { ImplementationAction, ProposedAction } from '../src/capabilities/plan/index.js';
import { startFactory } from '../src/composition/index.js';
import { protocol } from './fixtures/setup.js';

it('restores a sibling stack plan and starts downstream work on the published rebase', async () => {
  const host = await protocol();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const state = join(host.directory, 'state');
  const schedule = fileScheduleStore(state);
  const configuration = {
    ...host.mcpEnvironment,
    FACTORY_PROJECT: host.repository,
    FACTORY_T3_PROJECT_ID: 'project-id',
    FACTORY_BASE: host.base,
    FACTORY_T3_BINARY: host.binary,
    FACTORY_STATE: state,
    FACTORY_PORT: '0',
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
          concurrency: 2,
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
    const originalHeads = { 101: publishedA.commit, 102: publishedB.commit };
    await host.save({
      ...settings,
      overrides: { status: 'completed' },
      pendingChecks: { 101: 'always', 102: 'rewritten' },
      join: {
        blockers: [],
        evidence: `${publishedB.url} ${publishedB.commit}`,
        issueBodyContext: { [consumer]: '\n\nBlocked by: #2' },
        members: [],
        originalHeads,
        prs: {
          101: { branch: publishedA.branch, base: 'main' },
          102: { branch: publishedB.branch, base: 'main' },
        },
      },
    });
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
    const final = running;
    const rewritten = await vi.waitFor(async () => {
      const record = await action('stack');
      if (record?.state !== 'published') throw new Error(JSON.stringify(record));
      return record.result;
    }, options);
    expect(rewritten).toMatchObject({
      pr: 102,
      rebase: { target: publishedA.branch, onto: publishedA.commit },
    });
    expect(rewritten.head).not.toBe(publishedB.commit);
    expect(git(host.repository, 'ls-remote', 'origin', publishedB.branch)).toContain(
      rewritten.head
    );
    expect(git(host.repository, 'diff', '--name-only', host.base, rewritten.head)).toBe(
      'A.txt\nB.txt'
    );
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
    const hosted = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
    expect(hosted.prs['102'].base).toBe(publishedA.branch);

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
    }, options);
    // Prior eligible CI can be reused, but the consumer still needs an execution slot.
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
    await vi.waitFor(async () => {
      expect((await final.schedule()).jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            intent: expect.objectContaining({
              issue: consumer,
              base: rewritten.head,
              basePullRequest: 102,
              prBase: publishedB.branch,
            }),
            execution: expect.objectContaining({ kind: 'found' }),
          }),
        ])
      );
    }, options);
    const starts = (await host.calls()).filter(
      (call) => call.binary === 't3' && call.args[1] === 'start' && call.args.includes('--worktree')
    );
    expect(starts).toHaveLength(3);
    process.stdout.write(
      `Factory handoff: A and B started on main; B published ${rewritten.head} onto A after restart; downstream started on that head while B's current CI was pending.\n`
    );
  } finally {
    await running?.close();
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}, 60000);
