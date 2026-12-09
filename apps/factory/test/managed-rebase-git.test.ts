import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Deferred, Effect, Fiber } from 'effect';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { gitRebaseSource } from '../src/adapters/git/index.js';
import { assertResolvedComparison, rebaseSourceContract } from '@wallpaperdb/factory-test-fixtures';
import { command, commands } from '@wallpaperdb/factory-platform';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

async function repository() {
  const directory = await mkdtemp(join(tmpdir(), 'factory-rebase-test-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, 'repo');
  const remote = join(directory, 'remote.git');
  const git = (args: string[], cwd = project) =>
    command('git', args, cwd).then((out) => out.trim());
  await git(['init', '--initial-branch=main', project], directory);
  await git(['init', '--bare', remote], directory);
  await git(['remote', 'add', 'origin', remote]);
  await git(['config', 'user.name', 'Factory test']);
  await git(['config', 'user.email', 'factory@example.invalid']);
  const commit = async (file: string, value = file) => {
    await writeFile(join(project, file), value);
    await git(['add', file]);
    await git(['commit', '-m', file]);
    return git(['rev-parse', 'HEAD']);
  };
  const main = await commit('main');
  await git(['switch', '-c', 'old-base']);
  const boundary = await commit('old-base');
  await git(['switch', '-c', 'topic']);
  const expectedHead = await commit('topic');
  await git(['switch', 'main']);
  const onto = await commit('new-base');
  await git(['push', 'origin', 'main', 'old-base', 'topic']);
  return {
    git,
    main,
    boundary,
    expectedHead,
    onto,
    commit,
    project,
    source: gitRebaseSource(project),
  };
}

it(
  'replays only the topic suffix in an isolated worktree',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, main, boundary, expectedHead, onto, source } = await repository();
    const result = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
    expect(result.kind).toBe('replayed');
    if (result.kind !== 'replayed') throw new Error('Replay failed');
    expect(await git(['rev-parse', result.head + '^'])).toBe(onto);
    expect(await git(['diff', '--name-only', main, result.head])).toBe('new-base\ntopic');
    expect(await git(['rev-parse', 'HEAD'])).toBe(onto);
    expect(await git(['rev-parse', 'topic'])).toBe(expectedHead);
    expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
  }
);

it(
  'honors a rejecting pre-rebase hook and cleans up the isolated worktree',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, boundary, expectedHead, onto, project, source } = await repository();
    const hooks = join(project, '.git', 'hooks');
    await git(['config', 'core.hooksPath', hooks]);
    await writeFile(
      join(hooks, 'pre-rebase'),
      '#!/bin/sh\necho "replay denied by checkout policy" >&2\nexit 1\n',
      { mode: 0o700 }
    );

    const failure = await Effect.runPromise(
      Effect.flip(source.replay({ boundary, expectedHead, onto }))
    );
    expect(failure).toMatchObject({
      operation: 'replay-topic',
      cause: { stderr: expect.stringContaining('replay denied by checkout policy') },
    });
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
    expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
  }
);

it('honors configured commit signing during replay', drivenAdapterIntegrationTests, async () => {
  const { git, boundary, expectedHead, onto, project, source } = await repository();
  const signer = join(project, '.git', 'test-signer');
  await writeFile(signer, '#!/bin/sh\nprintf invoked > "$0.invoked"\nexit 1\n', { mode: 0o700 });
  await git(['config', 'gpg.format', 'openpgp']);
  await git(['config', 'gpg.openpgp.program', signer]);
  await git(['config', 'commit.gpgSign', 'true']);

  const failure = await Effect.runPromise(
    Effect.flip(source.replay({ boundary, expectedHead, onto }))
  );
  expect(failure).toMatchObject({
    operation: 'replay-topic',
    cause: { stderr: expect.stringContaining('gpg failed to sign') },
  });
  expect(await readFile(`${signer}.invoked`, 'utf8')).toBe('invoked');
  expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
  expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
});

it(
  'observes a valid remote branch containing a plus sign',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, expectedHead, source } = await repository();
    const branch = 'release/2.0+hotfix';
    await git(['push', 'origin', `${expectedHead}:refs/heads/${branch}`]);
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(expectedHead);
  }
);

it(
  'preserves significant Unicode whitespace in a remote branch name',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, expectedHead, source } = await repository();
    const branch = 'release/non\u00a0breaking';
    await git(['push', 'origin', `${expectedHead}:refs/heads/${branch}`]);
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(expectedHead);
  }
);

it(
  'selects the exact branch when Git also returns a suffix match',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, expectedHead, onto, source } = await repository();
    await git(['push', 'origin', `${onto}:refs/heads/archive/refs/heads/topic`]);
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
    await git(['push', 'origin', ':refs/heads/topic']);
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBeUndefined();
  }
);

it(
  'retains the old fork point when the parent PR has already been rebased',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, main, boundary, expectedHead, onto, source } = await repository();
    const parent = await Effect.runPromise(
      source.replay({ boundary: main, expectedHead: boundary, onto })
    );
    if (parent.kind !== 'replayed') throw new Error('Parent replay failed');
    expect(await Effect.runPromise(source.publish('old-base', boundary, parent.head))).toBe(
      'published'
    );
    const oldForkPoint = await Effect.runPromise(
      source.boundary(expectedHead, [parent.head, boundary])
    );
    expect(oldForkPoint).toBe(boundary);
    if (!oldForkPoint) throw new Error('Fork point unavailable');
    const child = await Effect.runPromise(
      source.replay({
        boundary: oldForkPoint,
        expectedHead,
        onto: parent.head,
      })
    );
    if (child.kind !== 'replayed') throw new Error('Child replay failed');
    expect(await git(['rev-parse', child.head + '^'])).toBe(parent.head);
    expect(await git(['diff', '--name-only', parent.head, child.head])).toBe('topic');
  }
);

it(
  'does not pin a fork point when the possible old bases diverged',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, boundary, onto, source } = await repository();
    await git(['switch', 'topic']);
    await git(['merge', '--no-ff', '--no-edit', onto]);
    const head = await git(['rev-parse', 'HEAD']);

    const result = await Effect.runPromise(source.boundary(head, [boundary, onto]));

    expect(result).toBeUndefined();
  }
);

describe('Git rebase source contract', drivenAdapterIntegrationTests, () => {
  rebaseSourceContract(async () => {
    const { git, boundary, expectedHead, onto, commit, source } = await repository();
    return {
      source,
      branch: 'topic',
      expectedHead,
      oldBase: boundary,
      onto,
      conflictingDestination: () => commit('topic', 'different content'),
      concurrentPush: async () => {
        await git(['switch', 'topic']);
        const otherHead = await commit('another-writer');
        await git(['push', 'origin', 'topic']);
        return otherHead;
      },
    };
  });
});

it.each([false, true])(
  'skips a rejecting pre-push hook and checks the topic lease (stale: %s)',
  drivenAdapterIntegrationTests,
  async (stale) => {
    const { git, boundary, expectedHead, onto, commit, project, source } = await repository();
    const replay = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
    if (replay.kind !== 'replayed') throw new Error('Replay failed');
    let remoteHead = replay.head;
    if (stale) {
      await git(['switch', 'topic']);
      remoteHead = await commit('another-writer');
      await git(['push', 'origin', 'topic']);
    }
    const hooks = join(project, '.git', 'hooks');
    await git(['config', 'core.hooksPath', hooks]);
    await writeFile(join(hooks, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    if (!stale) {
      await expect(git(['push', 'origin', `${replay.head}:refs/heads/ordinary`])).rejects.toThrow();
      expect(await Effect.runPromise(source.remoteHead('ordinary'))).toBeUndefined();
    }
    await git(['tag', '-a', '--no-sign', 'local-only', '-m', 'Local release marker', onto]);
    await git(['config', 'push.followTags', 'true']);
    await git(['config', 'push.recurseSubmodules', 'only']);

    expect(await Effect.runPromise(source.publish('topic', expectedHead, replay.head))).toBe(
      stale ? 'lease-rejected' : 'published'
    );
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(remoteHead);
    expect(await git(['ls-remote', '--tags', '--refs', 'origin'])).toBe('');
  }
);

it(
  'retains the resolved head without retaining a discarded target as topic history',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, main, boundary: olderTarget, commit, source } = await repository();
    await git(['switch', '-c', 'conflict-topic', olderTarget]);
    const boundary = await commit('former-only');
    const expectedHead = await commit('old-base', 'topic edits the file added by the old target');
    await git(['push', 'origin', 'conflict-topic']);
    const comparison = { boundary, expectedHead, onto: main };
    expect(await Effect.runPromise(source.replay(comparison))).toEqual({ kind: 'conflict' });

    await git(['switch', '-c', 'partial', olderTarget]);
    const droppedHistory = await commit('attempted-resolution');
    await git(['switch', '--orphan', 'unrelated']);
    const otherHistory = await commit('unrelated');
    await git(['switch', '-c', 'resolved', main]);
    const resolvedHead = await commit('old-base', 'topic edits the file added by the old target');

    await assertResolvedComparison({
      source,
      comparison,
      droppedHistory,
      otherHistory,
      resolved: resolvedHead,
    });
    await git(['switch', 'main']);
    await git(['branch', '-D', 'resolved']);
    await git(['reflog', 'expire', '--expire=now', '--all']);
    await git(['gc', '--prune=now']);

    expect(
      await Effect.runPromise(
        source.publish('conflict-topic', expectedHead, resolvedHead, 'simple')
      )
    ).toBe('published');
    expect(await Effect.runPromise(source.remoteHead('conflict-topic'))).toBe(resolvedHead);
  }
);

it.each(['simple', 'complex'] as const)(
  'honors a rejecting pre-push hook on %s resolution publication',
  drivenAdapterIntegrationTests,
  async (classification) => {
    const { git, boundary, expectedHead, onto, project, source } = await repository();
    const replay = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
    if (replay.kind !== 'replayed') throw new Error('Replay failed');
    const hooks = join(project, '.git', 'hooks');
    await git(['config', 'core.hooksPath', hooks]);
    await writeFile(join(hooks, 'pre-push'), '#!/bin/sh\necho resolution-hook >&2\nexit 1\n', {
      mode: 0o700,
    });
    expect(
      await Effect.runPromise(
        Effect.flip(source.publish('topic', expectedHead, replay.head, classification))
      )
    ).toMatchObject({ cause: { stderr: expect.stringContaining('resolution-hook') } });
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
  }
);

it(
  'honors required push signing when the receiver lacks certificate support',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, boundary, expectedHead, onto, source } = await repository();
    const replay = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
    if (replay.kind !== 'replayed') throw new Error('Replay failed');
    await git(['config', 'push.gpgSign', 'true']);

    const failure = await Effect.runPromise(
      Effect.flip(source.publish('topic', expectedHead, replay.head))
    );
    expect(failure).toMatchObject({
      operation: 'publish-rebase-head',
      cause: { stderr: expect.stringContaining('does not support --signed push') },
    });
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
  }
);

it(
  'preserves a non-linear topic with merge-only edits for reconciliation',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, boundary, onto, commit, source } = await repository();
    await git(['switch', '-c', 'side', 'topic']);
    await commit('side');
    await git(['switch', 'topic']);
    await git(['merge', '--no-ff', '--no-commit', 'side']);
    const expectedHead = await commit('merge-only');
    await git(['push', 'origin', 'topic']);

    expect(await Effect.runPromise(source.replay({ boundary, expectedHead, onto }))).toEqual({
      kind: 'unsupported-history',
    });
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
    expect(await git(['show', 'topic:merge-only'])).toBe('merge-only');
  }
);

it(
  'preserves the setup failure and removes a temporary directory before worktree registration',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, source, project, boundary, expectedHead, onto } = await repository();
    const checkoutFile = join(project, 'main');
    await writeFile(checkoutFile, 'local operator changes');
    const registered = await git(['worktree', 'list', '--porcelain']);
    const setupError = Object.assign(new Error('Could not register worktree: permission denied'), {
      code: 128,
    });
    let temporaryDirectory: string | undefined;
    const original = commands.run;
    const spy = vi.spyOn(commands, 'run').mockImplementation(async (...args) => {
      const [executable, [command, operation, flag, worktree]] = args;
      if (
        executable === 'git' &&
        command === 'worktree' &&
        operation === 'add' &&
        flag === '--detach'
      ) {
        temporaryDirectory = dirname(worktree);
        throw setupError;
      }
      return original(...args);
    });

    try {
      const failure = await Effect.runPromise(
        Effect.flip(source.replay({ boundary, expectedHead, onto }))
      );
      expect(failure.operation).toBe('replay-topic');
      expect(failure.cause).toBe(setupError);
      if (!temporaryDirectory) throw new Error('Expected replay worktree path');
      await expect(access(temporaryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await git(['worktree', 'list', '--porcelain'])).toBe(registered);
      expect(await git(['branch', '--show-current'])).toBe('main');
      expect(await git(['rev-parse', 'HEAD', 'topic'])).toBe(`${onto}\n${expectedHead}`);
      expect(await readFile(checkoutFile, 'utf8')).toBe('local operator changes');
      expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
    } finally {
      spy.mockRestore();
      if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
);

it(
  'waits for the owned worktree cleanup when replay is interrupted',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, source, boundary, expectedHead, onto } = await repository();
    const entered = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    const original = commands.run;
    const spy = vi.spyOn(commands, 'run').mockImplementation(async (...args) => {
      if (args[1][0] === 'worktree' && args[1][1] === 'remove') {
        await Effect.runPromise(Deferred.succeed(entered, undefined));
        await Effect.runPromise(Deferred.await(release));
      }
      return original(...args);
    });
    const replay = Effect.runFork(source.replay({ boundary, expectedHead, onto }));
    try {
      await Effect.runPromise(Deferred.await(entered));
      const interrupted = Effect.runFork(Fiber.interrupt(replay));
      await Effect.runPromise(Effect.yieldNow);
      expect(interrupted.pollUnsafe()).toBeUndefined();
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await Effect.runPromise(Fiber.join(interrupted));
      expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await Effect.runPromise(Fiber.interrupt(replay));
      spy.mockRestore();
    }
  }
);

it(
  'aborts and removes a conflicted worktree without publishing the partial replay',
  drivenAdapterIntegrationTests,
  async () => {
    const { git, boundary, expectedHead, commit, source } = await repository();
    const onto = await commit('topic', 'different content');
    expect(await Effect.runPromise(source.replay({ boundary, expectedHead, onto }))).toEqual({
      kind: 'conflict',
    });
    expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
    expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
  }
);
