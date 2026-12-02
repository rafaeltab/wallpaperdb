import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { gitPermissionObservations } from '../src/adapters/github/index.js';
import { protocol } from './fixtures/setup.js';

it('opens the configured Git fetch and push transports without publishing a ref or object', async () => {
  const host = await protocol({ origin: true });
  const remote = join(host.directory, 'remote.git');
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: host.repository, encoding: 'utf8' }).trim();
  try {
    git(['clone', '--bare', '.', remote]);
    git(['remote', 'set-url', '--push', 'origin', remote]);
    git([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'local only',
    ]);
    const localHead = git(['rev-parse', 'HEAD']);
    expect(
      await Effect.runPromise(
        gitPermissionObservations({
          project: host.repository,
          base: localHead,
          branch: 'main',
        })
      )
    ).toEqual({ 'git-fetch': 'granted', 'git-push': 'granted' });
    expect(git(['--git-dir=' + remote, 'for-each-ref', '--format=%(objectname) %(refname)'])).toBe(
      host.base + ' refs/heads/main'
    );
    expect(
      git(['--git-dir=' + remote, 'cat-file', '--batch-check', '--batch-all-objects'])
    ).not.toContain(localHead);
  } finally {
    await host.cleanup();
  }
});
