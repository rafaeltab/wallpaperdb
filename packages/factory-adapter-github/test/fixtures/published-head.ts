import { execFileSync } from 'node:child_process';
import type { Host } from './github-reads.js';

/** A real commit on its own branch, so base selection can read it from the repository. */
export function publishedHead(host: Host, branch: string) {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
  git('switch', '-c', branch);
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'published prerequisite'
  );
  const head = git('rev-parse', 'HEAD');
  git('switch', 'main');
  return head;
}
