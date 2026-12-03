import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it, onTestFinished } from 'vitest';
import { gitRebaseSource } from '../src/adapters/git/managed-rebase.js';
import { command } from '../src/platform/index.js';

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
  return { git, main, boundary, expectedHead, onto, commit, source: gitRebaseSource(project) };
}

it('replays only the topic suffix in an isolated worktree', async () => {
  const { git, main, boundary, expectedHead, onto, source } = await repository();
  const result = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
  expect(result.kind).toBe('replayed');
  if (result.kind !== 'replayed') throw new Error('Replay failed');
  expect(await git(['rev-parse', result.head + '^'])).toBe(onto);
  expect(await git(['diff', '--name-only', main, result.head])).toBe('new-base\ntopic');
  expect(await git(['rev-parse', 'HEAD'])).toBe(onto);
  expect(await git(['rev-parse', 'topic'])).toBe(expectedHead);
  expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
});

it('preserves a concurrent push when the expected head lease is rejected', async () => {
  const { git, boundary, expectedHead, onto, commit, source } = await repository();
  const result = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
  if (result.kind !== 'replayed') throw new Error('Replay failed');
  await git(['switch', 'topic']);
  const otherHead = await commit('another-writer');
  await git(['push', 'origin', 'topic']);
  expect(await Effect.runPromise(source.publish('topic', expectedHead, result.head))).toBe(
    'lease-rejected'
  );
  expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(otherHead);
});

it('aborts and removes a conflicted worktree without publishing the partial replay', async () => {
  const { git, boundary, expectedHead, commit, source } = await repository();
  const onto = await commit('topic', 'different content');
  expect(await Effect.runPromise(source.replay({ boundary, expectedHead, onto }))).toEqual({
    kind: 'conflict',
  });
  expect(await Effect.runPromise(source.remoteHead('topic'))).toBe(expectedHead);
  expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('detached');
});
