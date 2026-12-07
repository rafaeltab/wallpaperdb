import type { Effect } from 'effect';
import { execFileSync } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { githubIssues } from '../../src/adapters/github/index.js';
import { initializeState } from '../../src/platform/index.js';
import { protocol } from './setup.js';
export async function joinFixture(
  options: {
    inProcess?: boolean;
    persistentT3Reads?: boolean;
    looseHeadReads?: boolean;
    readExecution?: () => Promise<
      import('../../src/capabilities/job/index.js').ExecutionSettings | undefined
    >;
    reconciliationLimit?: number;
    independentMain?: boolean | 'with-prerequisite';
    automaticReview?: boolean;
    conflict?: boolean;
    context?: string;
    owningThreadId?: string;
    restack?: {
      loseLaunch?: boolean;
      repair?: boolean;
      staleRun?: boolean;
      wrongDelivery?: boolean;
      wrongBase?: boolean;
      responseThreadId?: string;
      mcp?: boolean;
      outcome?: 'SIMPLE' | 'COMPLEX';
      review?: boolean;
      resolveOrdinal?: number;
      reviewOrdinal?: number;
      resolveRunCount?: number;
      reviewRunCount?: number;
      stale?: boolean;
      question?: string;
      /** Provider instance the fixture reports for the recovery thread. */
      reportedProvider?: string;
    };
    substantial?: boolean;
    duplicate?: boolean;
    multiple?: boolean;
    cCommits?: number;
    reverse?: boolean;
    groups?: boolean;
    descendant?: boolean;
    merge?: boolean;
    writer?: boolean | 'completed';
    owningWorktree?: 'clean' | 'dirty';
    ciFails?: boolean;
    replayFailingCheck?: string;
    ignoredCiChecks?: Effect.Effect<readonly string[]>;
    managedRebases?: Parameters<typeof githubIssues>[0]['managedRebases'];
    lose?: 'base' | 'group' | 'evidence';
    staleHead?: boolean;
    corruptGrouping?: boolean;
  } = {}
) {
  const host = await protocol({ persistentT3Reads: options.persistentT3Reads });
  initializeState(host.directory);
  const previous = process.env.PATH;
  const fixture = process.env.FACTORY_FIXTURE;
  process.env.PATH = `${host.directory}:${previous}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
  const commit = async (name: string) => {
    await writeFile(
      join(
        host.repository,
        (options.conflict || options.duplicate) && ['D', 'C'].includes(name)
          ? 'shared.txt'
          : `${name}.txt`
      ),
      options.duplicate && ['D', 'C'].includes(name)
        ? 'same'
        : options.substantial && ['D', 'C'].includes(name)
          ? `export const behavior = () => '${name}';`
          : name
    );
    git('add', '.');
    git('commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const rootBranch = git('branch', '--show-current');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const origin = join(host.directory, 'remote.git');
  execFileSync('git', ['init', '--bare', origin]);
  git('remote', 'add', 'origin', origin);
  git('switch', '-c', 'A');
  const a = await commit('A');
  git('switch', '-c', 'B');
  const b = await commit('B');
  git(
    'switch',
    '-c',
    'D',
    ...(options.independentMain
      ? [options.independentMain === 'with-prerequisite' ? a : host.base]
      : [])
  );
  let d = await commit('D');
  if (options.merge) {
    git('switch', '-c', 'side', a);
    await commit('M');
    git('switch', 'D');
    git('merge', '--no-ff', 'side', '-m', 'merge');
    d = git('rev-parse', 'HEAD');
  }
  if (options.independentMain) {
    git('switch', '-C', 'main', host.base);
    await commit('main-update');
    git('push', 'origin', 'main');
  }
  git('switch', '-c', 'C', options.independentMain ? 'main' : a);
  let c = await commit('C');
  for (let index = 2; index <= (options.cCommits ?? (options.multiple ? 2 : 1)); index++)
    c = await commit(`C${index}`);
  git('push', 'origin', 'A', 'B', 'C', 'D');
  if (options.descendant) git('branch', 'F', c);
  git('switch', '--detach', host.base);
  if (options.owningWorktree) {
    const path = join(host.directory, 'owning-C');
    git('worktree', 'add', path, 'C');
    if (options.owningWorktree === 'dirty')
      await writeFile(join(path, 'C.txt'), 'uncommitted writer change');
  }
  if (options.staleHead) {
    const hook = join(host.repository, '.git', 'hooks', 'pre-push');
    await writeFile(
      hook,
      `#!/bin/sh
git --git-dir='${join(host.directory, 'remote.git')}' update-ref refs/heads/C ${d}
`
    );
    await chmod(hook, 0o700);
  }
  // The simulated GitHub server can read live heads from this fixture-owned origin.
  const joinLooseHeadOrigin =
    options.looseHeadReads &&
    git('remote', 'get-url', 'origin') === origin &&
    git(
      `--git-dir=${origin}`,
      'rev-parse',
      '--is-bare-repository',
      '--show-object-format',
      '--show-ref-format'
    ) === 'true\nsha1\nfiles'
      ? origin
      : undefined;
  await host.save({
    joinLooseHeadOrigin,
    lost: false,
    automaticReviews: true,
    automaticReview: options.automaticReview,
    restack: options.restack ? { review: true, ...options.restack } : undefined,
    joinWriter: options.descendant ? true : options.writer,
    joinWriterBranch: options.descendant ? 'F' : 'C',
    join: {
      lose: options.lose,
      blockers:
        options.independentMain === 'with-prerequisite'
          ? [
              { number: 1, state: 'open' },
              { number: 3, state: 'open' },
              { number: 4, state: 'open' },
            ]
          : options.reverse
            ? [
                { number: 4, state: 'open' },
                { number: 3, state: 'open' },
              ]
            : undefined,
      originalHeads: { 101: a, 102: b, 103: d, 104: c },
      groups: options.groups
        ? [
            { number: 9, pull_requests: [{ number: 101 }, { number: 104 }] },
            { number: 10, pull_requests: [{ number: 102 }, { number: 103 }] },
          ]
        : undefined,
      newCI: options.ciFails ? 'FAILURE' : 'SUCCESS',
      failingCheck: options.replayFailingCheck,
      corruptGrouping: options.corruptGrouping,
      evidence: `${options.independentMain === 'with-prerequisite' ? `https://github.com/rafaeltab/wallpaperdb/pull/101 ${a}\n` : ''}https://github.com/rafaeltab/wallpaperdb/pull/103 ${d}\nhttps://github.com/rafaeltab/wallpaperdb/pull/104 ${c}`,
      prs: {
        101: { branch: 'A', base: rootBranch },
        102: { branch: 'B', base: 'A' },
        103: {
          branch: 'D',
          base:
            options.independentMain === 'with-prerequisite'
              ? 'A'
              : options.independentMain
                ? 'main'
                : 'B',
        },
        104: { branch: 'C', base: options.independentMain ? 'main' : 'A' },
      },
      members: (options.independentMain === 'with-prerequisite'
        ? [101, 103]
        : options.independentMain
          ? [103]
          : [101, 102, 103]
      ).map((number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`),
    },
  });
  await writeFile(join(host.directory, 'mcp-auth'), 'controlled-protocol');
  const mcp = host.mcp;
  const read = options.inProcess ? host.readGitHub : undefined;
  const issues = githubIssues(
    {
      project: host.repository,
      base: host.base,
      ignoredCiChecks: options.ignoredCiChecks,
      managedRebases: options.managedRebases,
      prerequisites: [
        ...(options.independentMain === 'with-prerequisite'
          ? [{ issue: 1, pr: 101, commit: a }]
          : []),
        { issue: 3, pr: 103, commit: d },
        {
          issue: 4,
          pr: 104,
          commit: c,
          context: options.context,
          owningThreadId: options.owningThreadId,
        },
      ],
      joins: {
        directory: join(host.directory, 'joins'),
        binary: host.binary,
        projectId: 'project-id',
        reconciliationLimit: options.reconciliationLimit,
        readExecution: options.readExecution,
        ...mcp,
      },
    },
    read
  );
  return {
    host,
    git,
    d,
    c,
    looseHeadOrigin: joinLooseHeadOrigin,
    issues,
    readGitHub: read,
    reopen: () =>
      githubIssues(
        {
          project: host.repository,
          base: host.base,
          ignoredCiChecks: options.ignoredCiChecks,
          managedRebases: options.managedRebases,
          prerequisites: [
            { issue: 3, pr: 103, commit: d },
            {
              issue: 4,
              pr: 104,
              commit: c,
              context: options.context,
              owningThreadId: options.owningThreadId,
            },
          ],
          joins: {
            directory: join(host.directory, 'joins'),
            binary: host.binary,
            projectId: 'project-id',
            reconciliationLimit: options.reconciliationLimit,
            readExecution: options.readExecution,
            ...mcp,
          },
        },
        read
      ),
    close: async () => {
      process.env.PATH = previous;
      if (fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = fixture;
      await host.cleanup();
    },
  };
}
