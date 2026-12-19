import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import { command } from '@wallpaperdb/factory-platform';
import { T3AdapterError } from './errors.js';

function hasGitExitCode(cause: unknown, code: number) {
  return cause instanceof Error && 'code' in cause && cause.code === code;
}

/** Reads the commit GitHub has at the tip of `main`, which a local remote cannot vouch for. */
export type ReadMainTip = (signal?: AbortSignal) => Promise<string>;

/** Remote main authenticates advancement. A prepared feature boundary cannot
 * be replaced by main while its required code remains unmerged. */
export async function verifiedComparison(
  worktree: string,
  original: Intent,
  expected: Intent,
  reported: string,
  head: string,
  readMainTip: ReadMainTip,
  signal?: AbortSignal
): Promise<boolean> {
  const git = async (args: string[]) => (await command('git', args, worktree, signal)).trim();
  const common = async (left: string, right: string) => {
    try {
      return await git(['merge-base', left, right]);
    } catch (cause) {
      if (hasGitExitCode(cause, 1)) return '';
      throw cause;
    }
  };
  const unchanged = reported === expected.base;
  const verifyReportedCommit = async () => {
    try {
      await git(['cat-file', '-e', `${reported}^{commit}`]);
    } catch (cause) {
      if (hasGitExitCode(cause, 128)) return false;
      throw cause;
    }
    return (await common(reported, head)) === reported;
  };
  const verifyComparisonHistory = async (main: string) => {
    if ((await common(original.base, reported)) !== original.base) return false;
    if ((await common(expected.base, reported)) !== expected.base) return false;
    if ((await common(reported, main)) !== reported) return false;
    if ((await common(main, head)) !== reported) return false;
    if (await git(['rev-list', '--merges', `${reported}..${head}`])) return false;
    return unchanged || Boolean(await git(['diff', '--name-only', reported, head]));
  };
  if (!/^[a-f0-9]{40}$/.test(reported)) return false;
  if (!(await verifyReportedCommit())) return false;
  if ((original.prBase ?? 'main') !== 'main') return unchanged;
  if (!(await git(['remote'])).split('\n').includes('origin')) return unchanged;
  const localMain = (await git(['ls-remote', '--heads', 'origin', 'refs/heads/main'])).split(
    /\s/
  )[0];
  if (unchanged && !localMain) return true;
  const main = await readMainTip(signal);
  if (!/^[a-f0-9]{40}$/.test(main))
    throw new T3AdapterError({ message: 'GitHub reported no commit for main' });
  await git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', main]);
  return verifyComparisonHistory(main);
}
