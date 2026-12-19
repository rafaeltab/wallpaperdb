import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { type Fixture, instruction, stageFixture, state } from './fixtures/stage-protocol.js';

async function comparisonCheckout({ adapter, intent }: Fixture) {
  const binding = await Effect.runPromise(adapter.observe(intent));
  if (binding.kind !== 'found') throw new Error('Missing owner');
  const { worktree } = binding;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  return { git, worktree };
}

async function checkoutAheadOfMain(fixture: Fixture) {
  const { git, worktree } = await comparisonCheckout(fixture);
  const origin = join(fixture.host.directory, 'origin.git');
  execFileSync('git', ['init', '--bare', origin]);
  git('remote', 'add', 'origin', origin);
  await writeFile(join(worktree, 'main.txt'), 'new main');
  git('add', '.');
  git('commit', '-m', 'main advancement');
  const base = git('rev-parse', 'HEAD');
  git('push', 'origin', 'HEAD:refs/heads/main');
  await writeFile(join(worktree, 'issue.txt'), 'issue only');
  git('add', '.');
  git('commit', '-m', 'issue');
  return { git, base, head: git('rev-parse', 'HEAD') };
}

it(
  'accepts an authenticated newer-main comparison at a freshly checked and reviewed head',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { git, base, head } = await checkoutAheadOfMain(fixture);
      const current = { ...request, stage: 'publication' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: true,
        commit: head,
        base,
      });
      for (const change of [
        { base: intent.base },
        { reviewed: intent.base },
        { base: 'f'.repeat(40) },
      ]) {
        await host.save({
          overrides: { status: 'completed' },
          messages: [
            instruction(intent, current),
            {
              role: 'assistant',
              text: JSON.stringify({ ...state(intent, head), base, ...change }),
            },
          ],
        });
        expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
          accepted: true,
        });
      }
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      await host.save({
        authenticatedMain: intent.base,
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        unexpectedBase: true,
      });
      git('push', 'origin', `${intent.base}:refs/heads/main`, '--force');
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
        accepted: true,
      });
    })
);

it(
  'leaves a newer-main comparison undecided until GitHub tells the tip of main',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { base, head } = await checkoutAheadOfMain(fixture);
      const current = { ...request, stage: 'publication' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      host.github.failNextRequest({ kind: 'unavailable' }, { operation: 'readBranchRef' });
      const inspected = () => Effect.runPromise(adapter.inspectStage(intent, current));

      await expect(inspected()).rejects.toMatchObject({ operation: 'inspect-stage' });
      expect(await inspected()).toMatchObject({ accepted: true, commit: head, base });
    })
);

it(
  'rejects a newer authenticated main comparison when the issue diff disappears',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { git, base, head } = await checkoutAheadOfMain(fixture);
      const current = { ...request, stage: 'publication' as const };
      const inspect = async (commit: string) => {
        await host.save({
          authenticatedMain: base,
          overrides: { status: 'completed' },
          messages: [
            instruction(intent, current),
            { role: 'assistant', text: JSON.stringify({ ...state(intent, commit), base }) },
          ],
        });
        return Effect.runPromise(adapter.inspectStage(intent, current));
      };
      expect(await inspect(head)).toMatchObject({ accepted: true, base, commit: head });

      git('revert', '--no-edit', head);
      const revertedHead = git('rev-parse', 'HEAD');
      expect(git('diff', '--name-only', base, revertedHead)).toBe('');
      expect(await inspect(revertedHead)).toMatchObject({
        accepted: false,
        unexpectedBase: true,
        rejection: { kind: 'comparison-unverified' },
      });
    })
);

it(
  'rejects a reported base with no common ancestor as an unverified comparison',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { git } = await comparisonCheckout(fixture);
      const head = git('rev-parse', 'HEAD');
      const unrelated = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-m', 'unrelated root');
      const current = { ...request, stage: 'publication' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base: unrelated }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        unexpectedBase: true,
        rejection: { kind: 'comparison-unverified' },
      });
    })
);

it(
  'requires manual recovery when rebasing to main omits a prepared unmerged prerequisite',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const binding = await Effect.runPromise(adapter.observe(intent));
      if (binding.kind !== 'found') throw new Error('Missing owner');
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', binding.worktree, ...args], { encoding: 'utf8' }).trim();
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.invalid');
      execFileSync('git', ['init', '--bare', join(host.directory, 'origin.git')]);
      git('remote', 'add', 'origin', join(host.directory, 'origin.git'));
      await writeFile(join(binding.worktree, 'prerequisite.txt'), 'required open code');
      git('add', '.');
      git('commit', '-m', 'prerequisite');
      const prepared = git('rev-parse', 'HEAD');
      await writeFile(join(binding.worktree, 'issue.txt'), 'issue code');
      git('add', '.');
      git('commit', '-m', 'issue');
      git('switch', '--detach', intent.base);
      await writeFile(join(binding.worktree, 'main.txt'), 'main advancement');
      git('add', '.');
      git('commit', '-m', 'main');
      const main = git('rev-parse', 'HEAD');
      git('push', 'origin', 'HEAD:refs/heads/main');
      git('switch', intent.branch);
      git('rebase', '--onto', main, prepared);
      const head = git('rev-parse', 'HEAD');
      const original = { ...intent, base: prepared, prBase: 'prerequisite' };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(original, request),
          { role: 'assistant', text: JSON.stringify({ ...state(original, head), base: main }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(original, request))).toMatchObject({
        accepted: false,
        unexpectedBase: true,
        commit: head,
      });
      expect(git('ls-tree', '--name-only', head)).toBe('issue.txt\nmain.txt');
    })
);
