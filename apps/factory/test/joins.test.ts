import type { PublishedRebase } from '../src/capabilities/rebase/index.js';
import { readdir as physicalDirectory } from 'node:fs/promises';
import { readFile, writeFile, readdir, rename, unlink } from './fixtures/durable-state.js';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { journalIntent, publisher } from '../src/platform/index.js';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Job, JobLive, JobStore, Issues, Execution, Time } from '../src/capabilities/job/index.js';
import { controlledStore } from './fixtures/store.js';
import { fileStore } from '../src/adapters/store/index.js';
import { t3Execution, t3Restacker } from '../src/adapters/t3/index.js';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/adapters/github/index.js';
import { reuseGitAncestry } from './fixtures/git-ancestry.js';
import { joinFixture } from './fixtures/join.js';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from './helpers/tags.js';

const fixture = async ({
  reuseAncestry = true,
  ...options
}: Parameters<typeof joinFixture>[0] & {
  reuseAncestry?: boolean;
} = {}) => {
  const f = await joinFixture({
    inProcess: true,
    persistentT3Reads: true,
    ...options,
    looseHeadReads:
      options.inProcess !== false && !options.staleHead && options.looseHeadReads !== false,
  });
  if (
    reuseAncestry &&
    options.inProcess !== false &&
    options.persistentT3Reads !== false &&
    !options.staleHead
  )
    reuseGitAncestry(f.host.repository);
  return f;
};

it(
  'uses saved CI rules to verify replayed prerequisites and reserve repairs',
  serviceCompositionTests,
  async () => {
    let ignored: readonly string[] = [];
    let ignoreAfterAuthorization = false;
    let onPolicyRead: (() => Promise<void>) | undefined;
    const name = 'Build, Lint, and Test';
    const f = await fixture({
      ciFails: true,
      replayFailingCheck: name,
      ignoredCiChecks: Effect.promise(async () => {
        const current = ignored;
        await onPolicyRead?.();
        if (ignoreAfterAuthorization) ignored = [name];
        return current;
      }),
    });
    const { issues } = f;
    try {
      if (!issues.prepare) throw new Error('Missing join preparation');
      await Effect.runPromise(issues.prepare(5));
      expect(await Effect.runPromise(issues.inspect(5))).toMatchObject({ blockersReady: false });

      ignored = [name];
      await Effect.runPromise(issues.prepare(5));
      expect(await Effect.runPromise(issues.inspect(5))).toMatchObject({ blockersReady: true });

      ignored = [];
      const intent = {
        id: 'C-job',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: f.host.base,
        branch: 'C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const observed = await Effect.runPromise(issues.pullRequest(intent));
      const repairReplay = issues.repairReplay;
      if (observed.kind !== 'found' || !repairReplay)
        throw new Error('Missing replay CI observation');
      expect(observed.ci?.failingNames).toEqual([name]);
      const reserve = () =>
        Effect.runPromise(
          repairReplay(intent, observed.commit, undefined, undefined, observed.ci?.failingNames)
        );
      const journal = join(f.host.directory, 'joins');
      const operation = (await readdir(journal)).find((name) => /^[a-f0-9]{64}$/.test(name));
      if (!operation) throw new Error('Missing replay journal');
      const repairOwners = async () =>
        (await readdir(journal)).filter((name) => name.startsWith('repair-owner-'));
      const repairRequests = async () =>
        (await readdir(join(journal, operation))).filter((name) =>
          name.startsWith('repair-request-')
        );
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({ ...config, joinWriter: true });
      expect(await reserve()).toBe(false);
      expect(await repairOwners()).toEqual([]);

      await f.host.save({ ...config, joinWriter: 'completed' });
      ignored = [name];
      expect(await reserve()).toBe(false);
      expect(await repairOwners()).toEqual([]);
      ignored = [];
      const writerClaims = (branch: string) =>
        join(journal, 'writers', createHash('sha256').update(`branch:${branch}`).digest('hex'));
      const existingClaims = await readdir(writerClaims('C'));
      const competingDirectory = writerClaims('D');
      const competingName = `writer-${(await readdir(competingDirectory)).length}.json`;
      onPolicyRead = async () => {
        expect(
          await publisher(competingDirectory)(competingName, { key: 'competing-writer' })
        ).toBe(true);
      };
      expect(await reserve()).toBe(false);
      expect(await repairOwners()).toEqual([]);
      expect(await readdir(writerClaims('C'))).toEqual(existingClaims);
      expect(await repairRequests()).toEqual([]);
      onPolicyRead = undefined;
      await unlink(join(competingDirectory, competingName));

      ignoreAfterAuthorization = true;
      expect(await reserve()).toBe(true);
      expect(await repairRequests()).toEqual([`repair-request-initial-${observed.commit}.json`]);
      expect(ignored).toEqual([name]);
    } finally {
      await f.close();
    }
  }
);

it(
  'replays only C onto A-B-D, verifies CI and retargets C before admitting E',
  serviceCompositionTests,
  async () => {
    // Retain a complete CLI path alongside the protocol-driven behavioral matrix.
    const f = await fixture({ inProcess: false, persistentT3Reads: false });
    const { host, git, d, c, issues } = f;
    try {
      expect(await Effect.runPromise(issues.inspect(5))).toMatchObject({
        blockersReady: false,
        joinRequired: true,
      });
      if (!issues.prepare) throw new Error('Missing join preparation');
      await Effect.runPromise(issues.prepare(5));
      const ready = await Effect.runPromise(issues.inspect(5));
      expect(ready.blockersReady).toBe(true);
      await Effect.runPromise(issues.prepare(5));
      expect(ready.prerequisite?.prBase).toBe('C');
      expect(
        await Effect.runPromise(
          issues.pullRequest({
            id: 'C-job',
            issue: 4,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
            base: host.base,
            prBase: 'A',
            branch: 'C',
            context: '',
            createdAt: 0,
            expectedStage: 'implementation',
          })
        )
      ).toMatchObject({
        kind: 'found',
        ready: true,
        commit: ready.prerequisite?.base,
        reviewedCommit: c,
      });

      const head = ready.prerequisite?.base;
      if (!head) throw new Error('Missing join head');
      expect(git('ls-tree', '--name-only', head)).toBe('A.txt\nB.txt\nC.txt\nD.txt');
      expect(git('log', '--format=%s', `${host.base}..${head}`)).toBe('C\nD\nB\nA');
      expect(git('diff', '--name-only', `${d}..${head}`)).toBe('C.txt');
      expect(git('rev-list', '--merges', `${host.base}..${head}`)).toBe('');
      expect(git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]).toBe(d);
      const metadata = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
      expect(metadata.prs['104'].base).toBe('D');
      expect(metadata.prs['103'].base).toBe('B');
      expect(metadata.members).toEqual(
        [101, 102, 103, 104].map(
          (number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`
        )
      );
      const runtime = ManagedRuntime.make(
        JobLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(JobStore, fileStore(join(host.directory, 'E-state'))),
              Layer.succeed(Issues, issues),
              Layer.succeed(Time, { now: () => Effect.succeed(5) }),
              Layer.succeed(
                Execution,
                t3Execution({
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
      let worker: string | undefined;
      try {
        const job = await runtime.runPromise(Job);
        const e = await runtime.runPromise(
          job.start({
            issue: 5,
            base: head,
            prBase: 'C',
            prerequisiteEvidence: ready.prerequisite?.evidence,
            context: 'Join demo E',
          })
        );
        if (e.kind !== 'job' || e.execution.kind !== 'found') throw new Error('Missing E worker');
        worker = e.execution.worktree;
        for (const name of ['A', 'B', 'C', 'D'])
          expect(await readFile(join(worker, `${name}.txt`), 'utf8')).toBe(name);
        expect(e.intent.prBase).toBe('C');
      } finally {
        await runtime.dispose();
      }
      console.log(
        JSON.stringify({
          provenance:
            'Production GitHub Issues public port and real isolated Git/worktrees/bare remote. Controlled GitHub/T3 and CI execution protocols; original acceptance/review are operator assertions. No live model or project stack changes.',
          head,
          worker,
          files: git('ls-tree', '--name-only', head),
          history: git('log', '--format=%s', `${host.base}..${head}`),
          prBase: ready.prerequisite?.prBase,
        })
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'inspects a reserved comparison without preparing a pending join',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ inProcess: true });
    try {
      expect(
        await Effect.runPromise(f.issues.inspect(5, { base: f.host.base, prBase: 'main' }))
      ).toMatchObject({ blockersReady: false, joinRequired: true });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
      const writes = (await f.host.calls()).filter(
        ({ args }) =>
          (args[0] === 'pr' && args[1] === 'edit') ||
          (args[0] === 'api' && args.includes('POST')) ||
          (args[0] === 'issue' && args[1] === 'comment') ||
          (args[0] === 'thread' && args[1] === 'start')
      );
      expect(writes).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains conflicting branches and exposes a durable blocked outcome without publication',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ conflict: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        joinRequired: true,
        blockedReason: expect.stringContaining('conflict'),
      });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
      expect((await f.host.calls()).some((call) => isGroupCreation(call))).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it(
  'waits for an active prerequisite writer before replay or CI',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ writer: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({ blockersReady: false });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
      expect((await f.host.calls()).some((call) => isGroupCreation(call))).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps E blocked until the exact replayed head passes CI across adapter reopen',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ ciFails: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        joinRequired: true,
      });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]).toBe(f.d);
      const path = join(f.host.directory, 'join-live.json');
      const state = JSON.parse(await readFile(path, 'utf8'));
      state.newCI = 'SUCCESS';
      await writeFile(path, JSON.stringify(state));
      const reopened = f.reopen();
      if (!reopened.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(reopened.reconcile());
      expect(await Effect.runPromise(reopened.inspect(5))).toMatchObject({ blockersReady: true });
    } finally {
      await f.close();
    }
  }
);

it.each(['base', 'group', 'evidence'] as const)(
  'reconciles a lost %s response from durable intent without duplicating grouping or evidence',
  serviceCompositionTests,
  async (lose) => {
    const f = await fixture({ lose });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await expect(Effect.runPromise(f.issues.prepare(5))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        joinRequired: true,
      });
      const reopened = f.reopen();
      if (!reopened.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(reopened.prepare(5));
      expect(await Effect.runPromise(reopened.inspect(5))).toMatchObject({
        blockersReady: true,
        prerequisite: { prBase: 'C' },
      });
      const calls = await f.host.calls();
      expect(calls.filter((call) => isGroupCreation(call))).toHaveLength(1);
      expect(
        calls.filter((call) => call.args[0] === 'issue' && call.args[1] === 'comment')
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);
it(
  'preserves an externally changed remote head and exposes a blocked lease outcome',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ staleHead: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await expect(Effect.runPromise(f.issues.prepare(5))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        blockedReason: expect.stringContaining('head-conflict'),
      });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.d);
      expect((await f.host.calls()).some((call) => isGroupCreation(call))).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it(
  'waits for a dirty owning worktree while allowing a completed T3 writer',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ writer: 'completed', owningWorktree: 'dirty' });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({ blockersReady: false });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
      expect(await readFile(join(f.host.directory, 'owning-C', 'C.txt'), 'utf8')).toBe(
        'uncommitted writer change'
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'joins after a completed writer leaves a clean owning worktree',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ writer: 'completed', owningWorktree: 'clean' });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({ blockersReady: true });
    } finally {
      await f.close();
    }
  }
);

it(
  'does not admit E until native grouping is independently read back, retaining an uncertain creation as pending',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ corruptGrouping: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        joinRequired: true,
      });
      const reopened = f.reopen();
      if (!reopened.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(reopened.prepare(5));
      expect(await Effect.runPromise(reopened.inspect(5))).toMatchObject({ blockersReady: false });
      expect((await f.host.calls()).filter((call) => isGroupCreation(call))).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'rejects a nonlinear prerequisite before rewriting or publishing any branch',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ merge: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({
        blockersReady: false,
        blockedReason: expect.stringContaining('nonlinear-prerequisite'),
      });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it(
  'continues a disjoint join while another prerequisite path remains conflicted',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ conflict: true, looseHeadReads: false, reuseAncestry: false });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      f.git('switch', '-c', 'D2', 'A');
      await writeFile(join(f.host.repository, 'D2.txt'), 'D2');
      f.git('add', '.');
      f.git('commit', '-m', 'D2');
      const d = f.git('rev-parse', 'HEAD');
      f.git('switch', '-c', 'C2', 'A');
      await writeFile(join(f.host.repository, 'C2.txt'), 'C2');
      f.git('add', '.');
      f.git('commit', '-m', 'C2');
      const c = f.git('rev-parse', 'HEAD');
      f.git('push', 'origin', 'D2', 'C2');
      f.git('switch', '--detach', f.host.base);
      await writeFile(
        join(f.host.directory, 'join-live.json'),
        JSON.stringify({
          evidence: `https://github.com/rafaeltab/wallpaperdb/pull/106 ${d}\nhttps://github.com/rafaeltab/wallpaperdb/pull/107 ${c}`,
          originalHeads: { 106: d, 107: c },
          prs: { 106: { branch: 'D2', base: 'A' }, 107: { branch: 'C2', base: 'A' } },
          members: [],
          blockers: [
            { number: 6, state: 'open' },
            { number: 7, state: 'open' },
          ],
        })
      );
      const second = githubIssues({
        project: f.host.repository,
        base: f.host.base,
        prerequisites: [
          { issue: 6, pr: 106, commit: d },
          { issue: 7, pr: 107, commit: c },
        ],
        joins: {
          directory: join(f.host.directory, 'joins'),
          binary: f.host.binary,
          projectId: 'project-id',
          ...f.host.mcp,
        },
      });
      if (!second.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(second.prepare(8));
      expect(await Effect.runPromise(second.inspect(8))).toMatchObject({
        blockersReady: true,
        prerequisite: { prBase: 'C2' },
      });
    } finally {
      await f.close();
    }
  }
);

function isGroupCreation(call: { args: string[] }) {
  return call.args.includes('POST') && call.args.includes('repos/rafaeltab/wallpaperdb/stacks');
}

it(
  'preserves every issue-only commit when replaying a multi-commit prerequisite',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ multiple: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      const ready = await Effect.runPromise(f.issues.inspect(5));
      const head = ready.prerequisite?.base;
      if (!head) throw new Error('Missing verified join');
      expect(f.git('log', '--format=%s', `${f.d}..${head}`)).toBe('C2\nC');
      expect(f.git('diff', '--name-only', `${f.d}..${head}`)).toBe('C.txt\nC2.txt');
      expect(f.git('rev-list', '--merges', `${f.host.base}..${head}`)).toBe('');
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps an empty issue comparison blocked rather than publishing duplicate prerequisite contents',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ duplicate: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({
        blockersReady: false,
        blockedReason: expect.stringContaining('empty-replay'),
      });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it(
  'combines separate A-C and B-D native groups in valid A-B-D-C order',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ groups: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({ blockersReady: true });
      const metadata = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      expect(metadata.members).toEqual(
        [101, 102, 103, 104].map(
          (number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`
        )
      );
      expect(metadata.prs['103'].base).toBe('B');
    } finally {
      await f.close();
    }
  }
);

it(
  'waits for an active descendant writer before rewriting its prerequisite',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ descendant: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({ blockersReady: false });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'joins a longer C path without depending on native blocker order, reversed=%s',
  serviceCompositionTests,
  async (reverse) => {
    const f = await fixture({ cCommits: 3, reverse });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      const ready = await Effect.runPromise(f.issues.inspect(5));
      expect(ready.blockersReady).toBe(true);
      const head = ready.prerequisite?.base;
      if (!head) throw new Error('Missing verified join');
      expect(f.git('log', '--format=%s', `${f.host.base}..${head}`)).toBe('C3\nC2\nC\nD\nB\nA');
      expect(f.git('diff', '--name-only', `${f.d}..${head}`)).toBe('C.txt\nC2.txt\nC3.txt');
      expect(f.git('rev-list', '--merges', `${f.host.base}..${head}`)).toBe('');
      const metadata = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      expect(metadata.prs['104'].base).toBe('D');
      expect(metadata.members).toEqual(
        [101, 102, 103, 104].map(
          (number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`
        )
      );
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'recovers an older open-only join journal without inventing closed facts, closed=%s',
  serviceCompositionTests,
  async (closed) => {
    const f = await fixture({ ciFails: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing prepare');
      await Effect.runPromise(f.issues.prepare(5));
      const root = join(f.host.directory, 'joins');
      const key = (await readdir(root)).find((name) => /^[a-f0-9]{64}$/.test(name));
      if (!key) throw new Error('Missing join journal');
      const path = join(root, key, 'intent.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      // Controlled persisted state from the older journal format, not a production migration.
      delete saved.boundary;
      await writeFile(path, JSON.stringify(saved));
      const statePath = join(f.host.directory, 'join-live.json');
      const before = JSON.parse(await readFile(statePath, 'utf8'));
      await writeFile(statePath, JSON.stringify({ ...before, newCI: 'SUCCESS' }));
      if (closed) {
        const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
        await f.host.save({
          ...config,
          issueStates: { 4: 'CLOSED' },
          defaultBranch: { name: 'main', tip: f.host.base },
          landedPrerequisites: { 4: [] },
        });
      }
      const reopened = f.reopen();
      if (!reopened.reconcile) throw new Error('Missing reconcile');
      await Effect.runPromise(reopened.reconcile());
      const readiness = await Effect.runPromise(reopened.inspect(5));
      expect(readiness.blockersReady).toBe(!closed);
      const after = JSON.parse(await readFile(statePath, 'utf8'));
      if (closed) expect(after.members).toEqual(before.members);
      else {
        const head = readiness.prerequisite?.base;
        if (!head) throw new Error('Missing joined head');
        expect(f.git('ls-tree', '--name-only', head)).toBe('A.txt\nB.txt\nC.txt\nD.txt');
        expect(after.prs['104'].base).toBe('D');
      }
    } finally {
      await f.close();
    }
  }
);

it.each([
  'valid',
  'valid-after-maintenance',
  'overlapping-certificates',
  'arbitrary-target',
  'head-drift',
  'closed-unmerged',
  'missing-proof',
  'wrong-head-proof',
  'non-containing-landing',
  'failed-ci',
  'corrupt-group',
  'changed-pin',
  'unknown-default',
] as const)(
  'retains completed review provenance while separately checking an anchor landing: %s',
  serviceCompositionTests,
  async (kind) => {
    const stableComparison = kind !== 'head-drift' && kind !== 'changed-pin';
    const f = await fixture({
      looseHeadReads: stableComparison,
      reuseAncestry: stableComparison,
    });
    const valid = kind === 'valid' || kind === 'valid-after-maintenance';
    try {
      if (!f.issues.prepare) throw new Error('Missing prepare');
      await Effect.runPromise(f.issues.prepare(5));
      const before = await Effect.runPromise(f.issues.inspect(5));
      const joined = before.prerequisite?.base;
      if (!joined) throw new Error('Missing completed join');
      const tree = f.git('rev-parse', `${joined}^{tree}`);
      const path = join(f.host.directory, 'join-live.json');
      const state = JSON.parse(await readFile(path, 'utf8'));
      // Real isolated default landing and deletion; no real project PR or worker.
      f.git('switch', 'main');
      f.git('merge', '--ff-only', 'D');
      let landed = f.d;
      if (kind === 'non-containing-landing') {
        f.git('switch', '--detach', f.d);
        f.git('commit', '--allow-empty', '-m', 'different landing result');
        landed = f.git('rev-parse', 'HEAD');
        f.git('branch', '-f', 'main', landed);
      }
      f.git('switch', '--detach', f.host.base);
      f.git('push', 'origin', 'main');
      f.git('push', 'origin', '--delete', 'D');
      state.prs['103'] = {
        ...state.prs['103'],
        state: kind === 'closed-unmerged' ? 'CLOSED' : 'MERGED',
        head: f.d,
        base: 'main',
      };
      state.prs['104'].base = 'main';
      if (kind === 'arbitrary-target') {
        f.git('branch', 'other', f.d);
        f.git('push', 'origin', 'other');
        state.prs['104'].base = 'other';
      }
      if (kind === 'head-drift') {
        f.git('switch', '--detach', joined);
        await writeFile(join(f.host.repository, 'external.txt'), 'external change');
        f.git('add', '.');
        f.git('commit', '-m', 'external change');
        f.git('push', 'origin', 'HEAD:refs/heads/C');
      }
      if (kind === 'failed-ci') state.newCI = 'FAILURE';
      if (kind === 'corrupt-group') {
        state.members = [];
        state.groups = [];
      }
      await writeFile(path, JSON.stringify(state));
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...config,
        issueStates: { 3: 'CLOSED' },
        landing: { pr: 103, merge: landed, head: f.d },
        defaultBranch: { name: 'main', tip: kind === 'unknown-default' ? 'f'.repeat(40) : landed },
        landedPrerequisites: { 3: kind === 'missing-proof' ? [] : [103] },
        mergedPrerequisites: {
          103: {
            merged: kind !== 'closed-unmerged',
            merge_commit_sha: landed,
            head: { sha: kind === 'wrong-head-proof' ? f.c : f.d },
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/103',
            base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
          },
        },
      });
      const issues =
        kind === 'changed-pin'
          ? githubIssues({
              project: f.host.repository,
              base: f.d,
              prerequisites: [
                { issue: 3, pr: 103, commit: f.d },
                { issue: 4, pr: 104, commit: f.c },
              ],
              joins: {
                directory: join(f.host.directory, 'joins'),
                binary: f.host.binary,
                projectId: 'project-id',
                ...f.host.mcp,
              },
            })
          : f.reopen();
      if (kind === 'valid-after-maintenance') {
        if (!issues.reconcile) throw new Error('Missing maintenance reconciliation');
        await Effect.runPromise(issues.reconcile());
      }
      if (kind === 'unknown-default') {
        await expect(Effect.runPromise(issues.inspect(5))).rejects.toMatchObject({
          _tag: 'Unavailable',
        });
        expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(joined);
        return;
      }
      const observe = () =>
        Effect.runPromise(
          issues.pullRequest({
            id: 'C-job',
            issue: 4,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
            base: f.host.base,
            prBase: 'A',
            branch: 'C',
            context: '',
            createdAt: 0,
            expectedStage: 'implementation',
          })
        );
      if (kind === 'overlapping-certificates') {
        const root = join(f.host.directory, 'joins');
        const original = (await readdir(root)).find((key) => /^[a-f0-9]{64}$/.test(key));
        if (!original) throw new Error('Missing completed journal');
        const source = join(root, original);
        const saved = journalIntent.parse(
          JSON.parse(await readFile(join(source, 'intent.json'), 'utf8'))
        );
        const numbers = [-103, 4];
        const key = createHash('sha256').update(JSON.stringify(numbers)).digest('hex');
        const duplicate = join(root, key);
        await writeFile(join(duplicate, 'request.json'), JSON.stringify({ numbers }));
        for (const item of saved.replay) {
          const certificate = `ci-${item.next}.json`;
          await writeFile(join(duplicate, certificate), await readFile(join(source, certificate)));
        }
        await writeFile(
          join(duplicate, 'complete.json'),
          await readFile(join(source, 'complete.json'))
        );
        const saveComparison = (target: string) =>
          writeFile(
            join(duplicate, 'intent.json'),
            JSON.stringify({
              ...saved,
              numbers,
              replay: saved.replay.map((item) => (item.issue === 4 ? { ...item, target } : item)),
            })
          );
        await saveComparison('main');
        await expect(observe()).resolves.toMatchObject({
          kind: 'found',
          ready: true,
          commit: joined,
          reviewedCommit: f.c,
        });
        await saveComparison('unverified-target');
        await expect(observe()).resolves.toMatchObject({
          kind: 'found',
          ready: false,
          manualRecovery: true,
          commit: joined,
          reviewedCommit: f.c,
        });
        return;
      }
      const observed = await observe();
      expect(observed).toMatchObject({ kind: 'found', ready: valid });
      if (kind !== 'head-drift')
        expect(observed).toMatchObject({ commit: joined, reviewedCommit: f.c });
      if (valid) {
        expect(await Effect.runPromise(issues.inspect(5))).toMatchObject({
          blockersReady: true,
          prerequisite: { base: joined, prBase: 'C' },
        });
        expect(f.git('rev-parse', `${joined}^{tree}`)).toBe(tree);
        expect(f.git('ls-tree', '--name-only', joined)).toBe('A.txt\nB.txt\nC.txt\nD.txt');
        expect(f.git('diff', '--name-only', `${landed}..${joined}`)).toBe('C.txt');
        const runtime = ManagedRuntime.make(
          JobLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(JobStore, fileStore(join(f.host.directory, 'next-dependent'))),
                Layer.succeed(Issues, issues),
                Layer.succeed(Time, { now: () => Effect.succeed(5) }),
                Layer.succeed(
                  Execution,
                  t3Execution({
                    ...f.host.mcp,
                    project: f.host.repository,
                    projectId: 'project-id',
                    binary: f.host.binary,
                  })
                )
              )
            )
          )
        );
        try {
          const job = await runtime.runPromise(Job);
          const next = await runtime.runPromise(
            job.start({
              issue: 5,
              base: joined,
              prBase: 'C',
              context: 'Verified completed join after anchor landing',
            })
          );
          if (next.kind !== 'job' || next.execution.kind !== 'found')
            throw new Error('Missing next dependent');
          expect(next.intent.base).toBe(joined);
          for (const name of ['A', 'B', 'C', 'D'])
            expect(await readFile(join(next.execution.worktree, `${name}.txt`), 'utf8')).toBe(name);
        } finally {
          await runtime.dispose();
        }
      }
      expect((await Effect.runPromise(issues.inspect(5))).blockersReady).toBe(valid);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/D')).toBe('');
    } finally {
      await f.close();
    }
  }
);

it.each([
  'valid',
  'rollback',
  'drift',
  'failed-ci',
  'corrupt-group',
  'changed-pin',
  'ambiguous-review',
  'ambiguous-owner',
  'wrong-tree',
] as const)(
  'selects current completed provenance after successive joins: %s',
  serviceCompositionTests,
  async (kind) => {
    const stableHead = kind !== 'rollback' && kind !== 'drift';
    const f = await fixture({
      looseHeadReads: stableHead,
      reuseAncestry: stableHead && kind !== 'changed-pin',
    });
    try {
      if (!f.issues.prepare) throw new Error('Missing prepare');
      await Effect.runPromise(f.issues.prepare(5));
      const first = (await Effect.runPromise(f.issues.inspect(5))).prerequisite?.base;
      if (!first) throw new Error('Missing first join');
      f.git('switch', '-c', 'G', f.d);
      await writeFile(join(f.host.repository, 'G.txt'), 'G');
      f.git('add', '.');
      f.git('commit', '-m', 'G');
      const g = f.git('rev-parse', 'HEAD');
      f.git('push', 'origin', 'G');
      f.git('switch', '--detach', f.host.base);
      const path = join(f.host.directory, 'join-live.json');
      const state = JSON.parse(await readFile(path, 'utf8'));
      state.prs['106'] = { branch: 'G', base: 'D' };
      state.originalHeads['106'] = g;
      state.evidence += `\nhttps://github.com/rafaeltab/wallpaperdb/pull/106 ${g}`;
      state.blockers = [
        { number: 6, state: 'open' },
        { number: 4, state: 'open' },
      ];
      await writeFile(path, JSON.stringify(state));
      const config = {
        project: f.host.repository,
        base: f.host.base,
        prerequisites: [
          { issue: 6, pr: 106, commit: g },
          { issue: 4, pr: 104, commit: first, reviewedCommit: f.c },
        ],
        joins: {
          directory: join(f.host.directory, 'joins'),
          binary: f.host.binary,
          projectId: 'project-id',
          ...f.host.mcp,
        },
      };
      const second = githubIssues(config, f.readGitHub);
      if (!second.prepare) throw new Error('Missing second prepare');
      await Effect.runPromise(second.prepare(7));
      const next = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      if (!next) throw new Error('Missing next head');
      expect(next).not.toBe(first);
      expect(f.git('log', '--format=%s', `${g}..${next}`)).toBe('C');
      const journals = (await readdir(join(f.host.directory, 'joins'))).filter((x) =>
        /^[a-f0-9]{64}$/.test(x)
      );
      expect(journals).toHaveLength(2);
      const live = JSON.parse(await readFile(path, 'utf8'));
      // Conflicting recovered journal facts must never be selected by directory order.
      const records = await Promise.all(
        journals.map(async (key) => ({
          key,
          value: JSON.parse(
            await readFile(join(f.host.directory, 'joins', key, 'intent.json'), 'utf8')
          ),
        }))
      );
      const latest = records.find((r) =>
        r.value.replay.some((r: { next: string }) => r.next === next)
      );
      const older = records.find((r) => r !== latest);
      if (!latest || !older) throw new Error('Missing completed histories');
      if (kind === 'wrong-tree') {
        latest.value.replay.find((r: { issue: number }) => r.issue === 4).tree = 'f'.repeat(40);
        await writeFile(
          join(f.host.directory, 'joins', latest.key, 'intent.json'),
          JSON.stringify(latest.value)
        );
      }
      if (kind === 'ambiguous-review' || kind === 'ambiguous-owner') {
        const replay = { ...latest.value.replay.find((r: { issue: number }) => r.issue === 4) };
        if (kind === 'ambiguous-review') replay.reviewedCommit = f.d;
        else {
          replay.pr = 204;
          replay.url = 'https://github.com/rafaeltab/wallpaperdb/pull/204';
          live.prs['204'] = { ...live.prs['104'] };
        }
        older.value.replay = [replay];
        await writeFile(
          join(f.host.directory, 'joins', older.key, 'intent.json'),
          JSON.stringify(older.value)
        );
        await writeFile(
          join(f.host.directory, 'joins', older.key, `ci-${next}.json`),
          JSON.stringify({ commit: next, tree: replay.tree })
        );
      }

      if (kind === 'rollback') {
        live.prs['104'].base = 'D';
        f.git('push', `--force-with-lease=refs/heads/C:${next}`, 'origin', `${first}:refs/heads/C`);
      }
      if (kind === 'drift') {
        f.git('switch', '--detach', next);
        await writeFile(join(f.host.repository, 'external.txt'), 'external');
        f.git('add', '.');
        f.git('commit', '-m', 'external');
        f.git('push', 'origin', 'HEAD:refs/heads/C');
      }
      if (kind === 'failed-ci') live.newCI = 'FAILURE';
      if (kind === 'corrupt-group') live.groups = [];
      await writeFile(path, JSON.stringify(live));
      const current = githubIssues(
        { ...config, base: kind === 'changed-pin' ? g : config.base },
        f.readGitHub
      );
      if (kind === 'wrong-tree') {
        await expect(
          Effect.runPromise(
            current.pullRequest({
              id: 'C',
              issue: 4,
              issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
              base: f.host.base,
              prBase: 'A',
              branch: 'C',
              context: '',
              createdAt: 0,
              expectedStage: 'implementation',
            })
          )
        ).rejects.toMatchObject({ _tag: 'Unavailable' });
        return;
      }
      const observed = await Effect.runPromise(
        current.pullRequest({
          id: 'C',
          issue: 4,
          issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
          base: f.host.base,
          prBase: 'A',
          branch: 'C',
          context: '',
          createdAt: 0,
          expectedStage: 'implementation',
        })
      );
      expect(observed).toMatchObject({ kind: 'found', ready: kind === 'valid' });
      if (!['rollback', 'drift', 'ambiguous-review', 'ambiguous-owner'].includes(kind))
        expect(observed).toMatchObject({ commit: next, reviewedCommit: f.c });
      if (kind === 'valid')
        expect(await Effect.runPromise(current.inspect(7))).toMatchObject({
          blockersReady: true,
          prerequisite: { base: next, prBase: 'C' },
        });
    } finally {
      await f.close();
    }
  }
);

it.each([
  { outcome: 'SIMPLE' as const, review: true, ready: true },
  { outcome: 'COMPLEX' as const, review: true, ready: true },
  { outcome: 'COMPLEX' as const, review: true, repair: true, ready: true },
  { outcome: 'COMPLEX' as const, review: true, resolveOrdinal: 8, reviewOrdinal: 21, ready: true },
  { outcome: 'COMPLEX' as const, review: true, resolveOrdinal: 8, reviewOrdinal: 4, ready: false },
  { outcome: 'COMPLEX' as const, review: true, resolveOrdinal: 8, reviewOrdinal: 8, ready: false },
  {
    outcome: 'COMPLEX' as const,
    review: true,
    resolveOrdinal: 38,
    reviewOrdinal: 42,
    resolveRunCount: 22,
    reviewRunCount: 22,
    ready: true,
  },
  {
    outcome: 'COMPLEX' as const,
    review: true,
    resolveOrdinal: 38,
    reviewOrdinal: 38,
    resolveRunCount: 22,
    reviewRunCount: 23,
    ready: false,
  },
  { outcome: 'SIMPLE' as const, staleRun: true, ready: true },
  { outcome: 'SIMPLE' as const, wrongDelivery: true, ready: false },
  { outcome: 'SIMPLE' as const, wrongBase: true, ready: false },
  { outcome: 'SIMPLE' as const, responseThreadId: 'different-thread', ready: false },
  { outcome: 'COMPLEX' as const, review: false, ready: false },
  { outcome: undefined, review: false, ready: false },
  { outcome: 'SIMPLE' as const, review: false, stale: true, ready: false },
])(
  'recovers a real isolated conflict with bound classification %j',
  serviceCompositionTests,
  async (scenario) => {
    const f = await fixture({
      conflict: true,
      substantial: scenario.outcome === 'COMPLEX',
      restack: scenario,
    });
    try {
      if (!f.issues.prepare) throw new Error('Missing preparation');
      await Effect.runPromise(f.issues.prepare(5));
      await Effect.runPromise(f.reopen().prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.reopen().prepare?.(5) ?? Effect.void);
      const ready = await Effect.runPromise(f.reopen().inspect(5));
      expect(ready.blockersReady).toBe(scenario.ready);
      const recovery = await Effect.runPromise(f.issues.recoveries?.() ?? Effect.succeed([]));
      expect(recovery).toEqual([
        expect.objectContaining(
          'responseThreadId' in scenario
            ? { issue: 4, progress: 'Recovery launch pending reconciliation' }
            : { issue: 4, threadId: 'restacker' }
        ),
      ]);
      if (scenario.ready) {
        const head = ready.prerequisite?.base;
        expect(f.git('show', `${head}:shared.txt`)).toContain('resolved');
        expect(f.git('log', '--format=%s', `${f.d}..${head}`)).toBe(
          'repair' in scenario && scenario.repair ? 'Repair C conflict after review\nC' : 'C'
        );
        expect(f.git('rev-list', '--merges', `${f.host.base}..${head}`)).toBe('');
        console.log(
          JSON.stringify({
            classification: scenario.outcome,
            ready: true,
            head,
            provenance:
              'Production Issues/T3/Git adapters, real isolated Git and bare remote; controlled GitHub/T3/model/review/CI protocol. No live project publication.',
          })
        );
      } else
        expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
      const calls = await f.host.calls();
      const launches = calls.filter(
        (call) => call.args[1] === 'start' && call.args.includes('--branch')
      );
      expect(launches).toHaveLength(1);
      expect(launches[0].args.join(' ')).toContain('parent');
      expect(launches[0].args.join(' ')).toContain('/issues/4');
      expect(launches[0].args.join(' ')).toContain('/pull/104');
    } finally {
      await f.close();
    }
  }
);

it(
  'reconciles a lost recovery launch response without a second worker',
  serviceCompositionTests,
  async () => {
    const f = await fixture({
      persistentT3Reads: false,
      conflict: true,
      restack: { outcome: 'SIMPLE', loseLaunch: true },
    });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await expect(Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void)).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(true);
      expect((await f.host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps a classified SIMPLE resolution incomplete until CI verifies its published head',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ conflict: true, ciFails: true, restack: { outcome: 'SIMPLE' } });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      const pending = await Effect.runPromise(f.reopen().inspect(5));
      expect(pending.blockersReady).toBe(false);
      expect(pending.recovery?.classification).toBe('SIMPLE');
      const current = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(current).not.toBe(f.c);
      const path = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(path, 'utf8'));
      live.newCI = 'SUCCESS';
      await writeFile(path, JSON.stringify(live));
      await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect((await Effect.runPromise(f.reopen().inspect(5))).prerequisite?.base).toBe(current);
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(true);
    } finally {
      await f.close();
    }
  }
);

it(
  'exposes the current structured T3 question without establishing readiness',
  serviceCompositionTests,
  async () => {
    const f = await fixture({
      conflict: true,
      restack: { mcp: true, question: 'May I change this requirement?' },
    });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        recovery: { question: 'May I change this requirement?', threadId: 'restacker' },
      });
      expect(await Effect.runPromise(f.reopen().recoveries?.() ?? Effect.succeed([]))).toEqual([
        expect.objectContaining({ active: false, question: 'May I change this requirement?' }),
      ]);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains generic recovery guidance when a pending question has no bound activity text',
  serviceCompositionTests,
  async () => {
    const f = await fixture({
      persistentT3Reads: false,
      conflict: true,
      restack: { mcp: true, question: 'May I change this requirement?' },
    });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({ ...config, restack: { ...config.restack, question: undefined } });
      await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: false,
        recovery: {
          question: 'Open recovery thread to answer the pending question',
          threadId: 'restacker',
        },
      });
      expect(await Effect.runPromise(f.reopen().recoveries?.() ?? Effect.succeed([]))).toEqual([
        expect.objectContaining({
          active: false,
          question: 'Open recovery thread to answer the pending question',
        }),
      ]);
      await rename(f.host.authorizationFile, `${f.host.authorizationFile}.offline`);
      await expect(
        Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void)
      ).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
    } finally {
      await f.close();
    }
  }
);

it.each(['SIMPLE', 'COMPLEX'] as const)(
  'preserves the owning job readiness after verified %s recovery',
  serviceCompositionTests,
  async (classification) => {
    const f = await fixture({ conflict: true, restack: { outcome: classification, review: true } });
    const store = controlledStore();
    const intent = {
      id: 'owner-C',
      issue: 4,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
      base: f.host.base,
      context: '',
      branch: 'C',
      createdAt: 0,
      expectedStage: 'implementation' as const,
      prBase: 'A',
    };
    try {
      await Effect.runPromise(store.reserve(intent));
      for (const [index, stage] of (
        ['implementation', 'review', 'publication', 'ci'] as const
      ).entries())
        await Effect.runPromise(
          store.saveStage({
            index,
            stage,
            threadId: 'owner',
            commit: f.c,
            previousRunId: index === 3 ? 'publication' : 'previous',
          })
        );
      const instance = ManagedRuntime.make(
        JobLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(JobStore, store),
              Layer.succeed(Issues, f.issues),
              Layer.succeed(Time, { now: () => Effect.succeed(1) }),
              Layer.succeed(Execution, {
                launch: () => Effect.succeed({ kind: 'submitted' }),
                sendStage: () => Effect.void,
                interrupt: () => Effect.void,
                observe: () =>
                  Effect.succeed({
                    kind: 'found',
                    threadId: 'owner',
                    status: 'completed',
                    worktree: f.host.repository,
                    branch: 'C',
                    model: 'gpt-6.1-sol',
                  }),
                inspectStage: (_intent, request) =>
                  Effect.succeed({
                    runId: 'publication',
                    ordinal: 3,
                    stageIndex: request.index,
                    commit: f.c,
                    accepted: true,
                    linked: ['https://github.com/rafaeltab/wallpaperdb/pull/104'],
                  }),
              })
            )
          )
        )
      );
      const job = await instance.runPromise(Job);
      try {
        expect((await instance.runPromise(job.status())).kind).toBe('job');
        for (let i = 0; i < 3; i++) await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
        const after = await instance.runPromise(job.status());
        if (after.kind !== 'job') throw new Error('Missing owning job');
        expect(after.delivery).toMatchObject({ ready: true, active: false, reviewedCommit: f.c });
        expect((await Effect.runPromise(f.issues.inspect(5))).blockersReady).toBe(true);
      } finally {
        await instance.dispose();
      }
    } finally {
      await f.close();
    }
  }
);

it(
  'resumes a later conflict using the earlier durable replay head across committer-date changes',
  serviceCompositionTests,
  async () => {
    const f = await fixture({
      conflict: true,
      restack: { outcome: 'SIMPLE' },
      looseHeadReads: false,
      reuseAncestry: false,
    });
    const previousDate = process.env.GIT_COMMITTER_DATE;
    try {
      f.git('switch', '-c', 'X', 'A');
      await writeFile(join(f.host.repository, 'X.txt'), 'X');
      f.git('add', '.');
      f.git('commit', '-m', 'X');
      const x = f.git('rev-parse', 'HEAD');
      f.git('push', 'origin', 'X');
      f.git('switch', '--detach', f.host.base);
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      config.join.blockers = [
        { number: 3, state: 'open' },
        { number: 6, state: 'open' },
        { number: 4, state: 'open' },
      ];
      config.join.prs['106'] = { branch: 'X', base: 'A' };
      config.join.originalHeads['106'] = x;
      config.join.evidence += `\nhttps://github.com/rafaeltab/wallpaperdb/pull/106 ${x}`;
      await writeFile(f.host.configFile, JSON.stringify(config));
      const reopen = () =>
        githubIssues({
          project: f.host.repository,
          base: f.host.base,
          prerequisites: [
            { issue: 3, pr: 103, commit: f.d },
            { issue: 6, pr: 106, commit: x },
            { issue: 4, pr: 104, commit: f.c },
          ],
          joins: {
            directory: join(f.host.directory, 'joins'),
            binary: f.host.binary,
            projectId: 'project-id',
            ...f.host.mcp,
          },
        });
      process.env.GIT_COMMITTER_DATE = '2026-11-02T00:00:01Z';
      await Effect.runPromise(reopen().prepare?.(5) ?? Effect.void);
      expect((await Effect.runPromise(reopen().inspect(5))).blockersReady).toBe(false);
      process.env.GIT_COMMITTER_DATE = '2026-11-02T00:00:05Z';
      await Effect.runPromise(reopen().prepare?.(5) ?? Effect.void);
      const result = await Effect.runPromise(reopen().inspect(5));
      expect(result.blockersReady).toBe(true);
      expect(f.git('log', '--format=%s', `${f.d}..${result.prerequisite?.base}`)).toBe('C\nX');
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]).toBe(f.d);
    } finally {
      if (previousDate === undefined) delete process.env.GIT_COMMITTER_DATE;
      else process.env.GIT_COMMITTER_DATE = previousDate;
      await f.close();
    }
  }
);

it('resumes a predecessor-format durable conflict record', serviceCompositionTests, async () => {
  const f = await fixture({ conflict: true, restack: { outcome: 'SIMPLE' } });
  try {
    await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
    const directory = join(f.host.directory, 'joins');
    const operation = (await readdir(directory)).find((name) => /^[a-f0-9]{64}$/.test(name));
    if (!operation) throw new Error('Missing operation');
    await rename(
      join(directory, operation, 'conflict-4.json'),
      join(directory, operation, 'blocked.json')
    );
    await Effect.runPromise(f.reopen().prepare?.(5) ?? Effect.void);
    expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(true);
    expect((await f.host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it(
  'passes retained owning scope and its exact thread into the isolated recovery context',
  serviceCompositionTests,
  async () => {
    const f = await fixture({
      conflict: true,
      context: 'Keep the accepted pixel format; no new test seams.',
      owningThreadId: 'owner-C',
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.reopen().prepare?.(5) ?? Effect.void);
      const launch = (await f.host.calls()).find((call) => call.args[1] === 'start');
      expect(launch?.args[3]).toContain('Keep the accepted pixel format; no new test seams.');
      expect(launch?.args[3]).toContain('owner-C');
      expect(launch?.args[3]).toContain('parent');
    } finally {
      await f.close();
    }
  }
);

it.each([
  { name: 'maintainer', author: { login: 'rafaeltab' }, retainBody: true },
  { name: 'agent', author: { login: 'zero-two-rafaeltab' }, retainBody: true },
  { name: 'outside contributor', author: { login: 'outside-contributor' }, retainBody: false },
  { name: 'unknown author', author: null, retainBody: false },
])(
  'passes only trusted-author comments and PR bodies into recovery for $name',
  serviceCompositionTests,
  async ({ author, retainBody }) => {
    const f = await fixture({ conflict: true, restack: { outcome: 'SIMPLE' } });
    const comments = (source: string) => [
      { author: { login: 'rafaeltab' }, body: `maintainer-${source}` },
      { author: { login: 'zero-two-rafaeltab' }, body: `agent-${source}` },
      { author: { login: 'outside-contributor' }, body: `untrusted-${source}` },
      { author: null, body: `unknown-author-${source}` },
    ];
    try {
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      config.join.issueComments = { 4: comments('issue'), 571: comments('parent') };
      config.join.issueAuthors = { 4: author, 571: author };
      config.join.issueBodyContext = {
        4: '\nRetain the accepted issue behavior',
        571: '\nRetain the accepted parent behavior',
      };
      config.join.prs[104].body = 'Retain the accepted PR behavior';
      config.join.prs[104].author = author;
      config.join.prs[104].comments = comments('pr');
      await f.host.save(config);
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.reopen().prepare?.(5) ?? Effect.void);
      const launch = (await f.host.calls()).find((call) => call.args[1] === 'start');
      expect(launch).toBeDefined();
      const prompt = launch?.args[3] ?? '';
      for (const source of ['issue', 'parent', 'pr']) {
        expect(prompt).toContain(`maintainer-${source}`);
        expect(prompt).toContain(`agent-${source}`);
        expect(prompt).not.toContain(`untrusted-${source}`);
        expect(prompt).not.toContain(`unknown-author-${source}`);
      }
      expect(prompt.includes('Retain the accepted PR behavior')).toBe(retainBody);
      expect.soft(prompt.includes('Retain the accepted issue behavior')).toBe(retainBody);
      expect.soft(prompt.includes('Retain the accepted parent behavior')).toBe(retainBody);
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(true);
    } finally {
      await f.close();
    }
  }
);

it(
  'reconciles the original join request when explicit blockers include a closed issue',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      config.join.blockers = [
        { number: 3, state: 'open' },
        { number: 4, state: 'open' },
        { number: 9, state: 'closed' },
      ];
      const landed = f.git('rev-parse', 'A');
      f.git('push', 'origin', 'A:main');
      config.join.closedIssues = [9];
      config.issueStates = { 9: 'CLOSED' };
      config.defaultBranch = { name: 'main', tip: landed };
      config.landedPrerequisites = { 9: [101] };
      config.mergedPrerequisites = {
        101: {
          merged: true,
          merge_commit_sha: landed,
          head: { sha: landed },
          html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/101',
          base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
        },
      };
      config.join.prs[101].state = 'MERGED';
      await f.host.save(config);
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(true);
      expect((await f.host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it.each(['unrelated', 'valid', 'missing-object'] as const)(
  'observes a completed clean recovery with %s ancestry through Issues',
  serviceCompositionTests,
  async (kind) => {
    const f = await fixture({
      conflict: true,
      restack: { outcome: 'SIMPLE', question: 'Wait' },
      looseHeadReads: kind !== 'missing-object',
      reuseAncestry: kind !== 'missing-object',
    });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.issues.reconcile?.() ?? Effect.void);
      const path = join(f.host.directory, 'restacker.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (kind === 'unrelated') {
        f.git('-C', saved.thread.worktreePath, 'reset', '--hard', f.c);
        saved.head = f.c;
      }
      if (kind === 'missing-object') {
        const refs = f.git('rev-parse', '--git-common-dir');
        // Remove the required onto object only in this isolated fixture repository.
        const object = join(f.host.repository, refs, 'objects', f.d.slice(0, 2), f.d.slice(2));
        await unlink(object);
      }
      saved.thread.status = 'completed';
      saved.thread.pendingRequestCount = 0;
      saved.messages = [
        { role: 'user', text: `Factory instruction ${saved.operation}:resolve.` },
        { role: 'assistant', text: '<RESTACK>SIMPLE</RESTACK>' },
        {
          role: 'assistant',
          runId: 'resolve-run',
          text: JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: saved.operation,
            implemented: saved.implemented,
            base: saved.onto,
            checked: saved.head,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
        },
      ];
      await writeFile(path, JSON.stringify(saved));
      const check = Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      if (kind === 'missing-object') {
        await expect(check).rejects.toMatchObject({ _tag: 'Unavailable' });
        const journalRecords = new Map<string, unknown>();
        const agent = t3Restacker(
          { binary: f.host.binary, project: f.host.repository, projectId: 'project-id' },
          {
            id: saved.operation,
            issue: 4,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
            oldHead: f.c,
            parent: f.host.base,
            onto: f.d,
            context: '',
          },
          {
            read: async (name) => journalRecords.get(name) ?? null,
            write: async (name, value) => {
              if (journalRecords.has(name)) return false;
              journalRecords.set(name, value);
              return true;
            },
          }
        );
        const failure = await Effect.runPromise(Effect.flip(agent.resolve()));
        expect(failure).toMatchObject({ _tag: 'Unavailable', cause: { code: 128 } });
      } else {
        await check;
        expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(
          kind === 'valid'
        );
      }
    } finally {
      await f.close();
    }
  }
);

it(
  'normalizes independent layers on different authenticated main revisions without replaying main as issue code',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ independentMain: true });
    try {
      if (!f.issues.prepare) throw new Error('Missing prepare');
      await Effect.runPromise(f.issues.prepare(5));
      const result = await Effect.runPromise(f.issues.inspect(5));
      expect(result.blockersReady).toBe(true);
      const head = result.prerequisite?.base;
      if (!head) throw new Error('Missing combined head');
      expect(f.git('log', '--format=%s', `main..${head}`)).toBe('C\nD');
      expect(f.git('ls-tree', '--name-only', head)).toBe('C.txt\nD.txt\nmain-update.txt');
      expect(
        f.git(
          'diff',
          '--name-only',
          `${f.git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]}..${head}`
        )
      ).toBe('C.txt');
    } finally {
      await f.close();
    }
  }
);

it(
  'withholds automatic replay publication and dependent work without fresh review at the reconstructed head',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ independentMain: true, automaticReview: false });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      expect((await Effect.runPromise(f.issues.inspect(5))).blockersReady).toBe(false);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]).toBe(f.d);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
      expect(
        (await f.host.calls()).some((call) => call.args[0] === 'pr' && call.args[1] === 'edit')
      ).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains review repairs and rebuilds descendants when resuming an uncertified replay',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ independentMain: true, ciFails: true });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      const root = join(f.host.directory, 'joins');
      const key = (await readdir(root)).find((name) => /^[a-f0-9]{64}$/.test(name));
      if (!key) throw new Error('Missing retained join');
      const dir = join(root, key);
      const intent = JSON.parse(await readFile(join(dir, 'intent.json'), 'utf8'));
      const first = intent.replay[0];
      const workers = await physicalDirectory(f.host.directory);
      let repaired: string | undefined;
      for (const name of workers.filter((name) => /^restacker-.*\.json$/.test(name))) {
        const path = join(f.host.directory, name);
        const worker = JSON.parse(await readFile(path, 'utf8'));
        if (worker.head !== first.next) continue;
        await unlink(join(dir, 'automatic-review', worker.operation, 'resolution.json'));
        const worktree = worker.thread.worktreePath;
        await writeFile(join(worktree, 'review-fix.txt'), 'retained independent review repair');
        f.git('-C', worktree, 'add', 'review-fix.txt');
        f.git('-C', worktree, 'commit', '-m', 'Review repair');
        repaired = f.git('-C', worktree, 'rev-parse', 'HEAD');
        worker.head = repaired;
        const message = worker.messages.at(-1);
        message.text = JSON.stringify({
          ...JSON.parse(message.text),
          checked: repaired,
          reviewed: repaired,
        });
        await writeFile(path, JSON.stringify(worker));
      }
      if (!repaired) throw new Error('Missing repaired review worker');
      await unlink(join(dir, `reviewed-${first.next}.json`));
      for (let attempt = 0; attempt < 2; attempt++)
        await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(false);
      expect(
        f.git('ls-remote', '--heads', 'origin', `refs/heads/${first.branch}`).split(/\s/)[0]
      ).toBe(repaired);
      const livePath = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(livePath, 'utf8'));
      await writeFile(livePath, JSON.stringify({ ...live, newCI: 'SUCCESS' }));
      for (let attempt = 0; attempt < 3; attempt++)
        await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect(
        JSON.parse(await readFile(join(dir, `reviewed-${repaired}.json`), 'utf8')).commit
      ).toBe(repaired);
      const result = await Effect.runPromise(f.reopen().inspect(5));
      expect(result.blockersReady).toBe(true);
      const head = result.prerequisite?.base;
      if (!head) throw new Error('Missing repaired replay tip');
      expect(f.git('merge-base', repaired, head)).toBe(repaired);
      expect(f.git('show', `${head}:review-fix.txt`)).toBe('retained independent review repair');
      expect(
        f.git('ls-remote', '--heads', 'origin', `refs/heads/${first.branch}`).split(/\s/)[0]
      ).toBe(repaired);
      const reviewComparisons = (await f.host.calls())
        .filter(
          (call) => call.args[1] === 'start' && call.args[3]?.includes('Automatic replay review.')
        )
        .map((call) =>
          JSON.stringify([
            call.args[call.args.indexOf('--worktree') + 1],
            call.args[3]?.match(/git rebase --onto ([a-f0-9]+)/)?.[1],
            call.args[3]?.match(/issues\/(\d+)/)?.[1],
          ])
        );
      expect(reviewComparisons).toHaveLength(3);
      expect(new Set(reviewComparisons).size).toBe(reviewComparisons.length);
      const launches = (await f.host.calls()).filter((call) => call.args[1] === 'start').length;
      await Effect.runPromise(f.reopen().reconcile?.() ?? Effect.void);
      expect((await Effect.runPromise(f.reopen().inspect(5))).prerequisite?.base).toBe(head);
      expect((await f.host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(
        launches
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'withholds conflict recovery while a descendant below a finished reviewer remains active',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      await f.host.save({
        ...JSON.parse(await readFile(f.host.configFile, 'utf8')),
        descendants: [
          { threadId: 'finished-reviewer', parentThreadId: 'restacker' },
          { threadId: 'active-leaf', parentThreadId: 'finished-reviewer' },
        ],
        descendantSnapshots: { 'active-leaf': { status: 'running', activeRunId: 'leaf-run' } },
      });
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      expect((await Effect.runPromise(f.issues.inspect(5))).blockersReady).toBe(false);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it(
  'resumes a retained normalization comparison after main advances without duplicating its review worker',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ independentMain: true, automaticReview: false });
    try {
      const boundary = f.git('rev-parse', 'main');
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      expect((await Effect.runPromise(f.issues.inspect(5))).blockersReady).toBe(false);
      const name = (await physicalDirectory(f.host.directory)).find(
        (name) => name.startsWith('restacker-') && name.endsWith('.json')
      );
      if (!name) throw new Error('Missing retained review worker');
      const path = join(f.host.directory, name);
      const worker = JSON.parse(await readFile(path, 'utf8'));
      const message = worker.messages.at(-1);
      const state = JSON.parse(message.text);
      message.text = JSON.stringify({ ...state, reviewed: state.checked });
      await writeFile(path, JSON.stringify(worker));
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({ ...config, automaticReview: true });
      f.git('switch', 'main');
      await writeFile(join(f.host.repository, 'later-main.txt'), 'later independent main');
      f.git('add', '.');
      f.git('commit', '-m', 'later main');
      f.git('push', 'origin', 'main');
      f.git('switch', '--detach', f.host.base);
      const resumed = f.reopen();
      await Effect.runPromise(resumed.prepare?.(5) ?? Effect.void);
      const result = await Effect.runPromise(resumed.inspect(5));
      expect(result.blockersReady).toBe(true);
      const head = result.prerequisite?.base;
      if (!head) throw new Error('Missing resumed head');
      expect(f.git('log', '--format=%s', `${boundary}..${head}`)).toBe('C\nD');
      expect(f.git('ls-tree', '--name-only', head)).toBe('C.txt\nD.txt\nmain-update.txt');
      expect((await f.host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(2);
    } finally {
      await f.close();
    }
  }
);

it(
  'preserves the selected open prerequisite as its own layer while normalizing different main roots',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ independentMain: 'with-prerequisite' });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      const result = await Effect.runPromise(f.issues.inspect(5));
      expect(result.blockersReady).toBe(true);
      const head = result.prerequisite?.base;
      if (!head) throw new Error('Missing normalized head');
      expect(f.git('log', '--format=%s', `main..${head}`)).toBe('C\nD\nA');
      expect(f.git('ls-tree', '--name-only', head)).toBe('A.txt\nC.txt\nD.txt\nmain-update.txt');
      const metadata = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      expect(metadata.prs[101].base).toBe('main');
      expect(metadata.prs[103].base).toBe('A');
      expect(metadata.prs[104].base).toBe('D');
    } finally {
      await f.close();
    }
  }
);

it(
  'rejects a locally advertised main base absent from authenticated repository history',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ independentMain: true });
    try {
      await f.host.save({
        ...JSON.parse(await readFile(f.host.configFile, 'utf8')),
        authenticatedMain: f.host.base,
      });
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      expect(await Effect.runPromise(f.issues.inspect(5))).toMatchObject({
        blockersReady: false,
        blockedReason: expect.stringContaining('unexpected-main-base'),
      });
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it.each(['changes the comparison', 'keeps the comparison'] as const)(
  'retains the original legacy review association when a managed rebase %s',
  serviceCompositionTests,
  async (change) => {
    let managed: readonly PublishedRebase[] = [];
    const f = await fixture({ managedRebases: Effect.sync(() => managed) });
    const intent = {
      id: 'C-job',
      issue: 4,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
      base: f.host.base,
      prBase: 'A',
      branch: 'C',
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    try {
      if (!f.issues.prepare) throw new Error('Missing legacy preparation');
      await Effect.runPromise(f.issues.prepare(5));
      const legacy = await Effect.runPromise(f.issues.pullRequest(intent));
      if (legacy.kind !== 'found' || !legacy.base) throw new Error('Missing legacy publication');
      expect(legacy).toMatchObject({ ready: true, reviewedCommit: f.c });

      const noChange = change === 'keeps the comparison';
      const target = noChange ? legacy.base : 'main';
      const head = noChange
        ? legacy.commit
        : f.git('commit-tree', `${legacy.commit}^{tree}`, '-p', f.host.base, '-m', 'Rebased');
      if (!noChange) {
        f.git(
          'push',
          `--force-with-lease=refs/heads/C:${legacy.commit}`,
          'origin',
          `${head}:refs/heads/C`
        );
        if (!f.readGitHub) throw new Error('Missing fixture GitHub transport');
        await f.readGitHub([
          'pr',
          'edit',
          '104',
          '--repo',
          'rafaeltab/wallpaperdb',
          '--base',
          target,
        ]);
      }

      managed = [
        {
          pr: 104,
          head,
          url: legacy.url,
          branch: 'C',
          previousHead: legacy.commit,
          previousTarget: legacy.base,
          onto: f.host.base,
          target,
          previousChecks: [],
        },
      ];
      expect(await Effect.runPromise(f.issues.pullRequest(intent))).toMatchObject({
        kind: 'found',
        commit: head,
        base: target,
        reviewedCommit: f.c,
      });
    } finally {
      await f.close();
    }
  }
);
