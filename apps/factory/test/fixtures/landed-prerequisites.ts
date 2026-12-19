import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { protocol } from '@wallpaperdb/factory-test-fixtures';

/** A repository whose blocker #573 landed on main through pull request #591. */
export async function landedFixture() {
  const host = await protocol();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = join(host.directory, 'origin.git');
  git('init', '--bare', origin);
  git('-C', host.repository, 'remote', 'add', 'origin', origin);
  git('-C', host.repository, 'push', 'origin', 'HEAD:refs/heads/main');
  git('--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const publisher = join(host.directory, 'publisher');
  git('clone', origin, publisher);
  await writeFile(join(publisher, 'landed-A.txt'), 'required landed A');
  git('-C', publisher, 'add', '.');
  git(
    '-C',
    publisher,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'landed A'
  );
  const landed = git('-C', publisher, 'rev-parse', 'HEAD');
  git('-C', publisher, 'push', 'origin', 'main');
  const observation = {
    lost: false,
    blockers: [{ number: 573, state: 'closed' }],
    issueStates: { 573: 'CLOSED' },
    defaultBranch: { name: 'main', tip: landed },
    landedPrerequisites: { 573: [591] },
    mergedPrerequisites: {
      591: {
        merged: true,
        merge_commit_sha: landed,
        head: { sha: 'a'.repeat(40) },
        base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
        html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
      },
    },
  };
  await host.save(observation);
  return {
    host,
    git,
    landed,
    publisher,
    origin,
    observation,
    close: async () => {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    },
  };
}
